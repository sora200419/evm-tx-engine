import { Inject, Injectable, OnApplicationShutdown, OnModuleInit } from "@nestjs/common";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Pool, PoolClient, QueryResultRow } from "pg";

import { describe } from "./common";
import { CONFIG, Config } from "./config";

const MIGRATIONS = join(__dirname, "..", "migrations");

@Injectable()
export class Database implements OnModuleInit, OnApplicationShutdown {
  private readonly pool: Pool;

  constructor(@Inject(CONFIG) config: Config) {
    this.pool = new Pool({
      connectionString: config.databaseUrl,
      max: 20,
      connectionTimeoutMillis: 10_000,
      statement_timeout: 10_000,
    });
    // An idle connection that breaks must not crash the process.
    this.pool.on("error", (err) => console.error("postgres idle connection:", describe(err)));
  }

  async onModuleInit(): Promise<void> {
    await this.transaction(async (client) => {
      // One instance migrates at a time.
      await client.query("SELECT pg_advisory_xact_lock(727274)");
      await client.query("CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY)");
      for (const name of readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) {
        const done = await client.query("SELECT 1 FROM schema_migrations WHERE name = $1", [name]);
        if (done.rowCount) continue;
        await client.query(readFileSync(join(MIGRATIONS, name), "utf8"));
        await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
      }
    });
  }

  async query<T extends QueryResultRow>(text: string, values: unknown[] = []): Promise<T[]> {
    return (await this.pool.query<T>(text, values)).rows;
  }

  async transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let broken = false;
    try {
      await client.query("BEGIN");
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch((rollbackError) => {
        broken = true;
        console.error("postgres rollback:", describe(rollbackError));
      });
      throw err;
    } finally {
      client.release(broken);
    }
  }

  async onApplicationShutdown(): Promise<void> {
    await this.pool.end();
  }
}
