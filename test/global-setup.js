// The tests TRUNCATE their tables, so they get their own database, not the server's.
const { Client } = require("pg");

module.exports = async () => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? "postgres://postgres@127.0.0.1:55432/txengine_test");
  const name = url.pathname.slice(1);
  if (!/^\w+$/.test(name)) throw new Error("unexpected test database name");
  url.pathname = "/postgres";
  const client = new Client({ connectionString: url.toString(), connectionTimeoutMillis: 10_000 });
  await client.connect();
  try {
    const found = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    if (!found.rowCount) await client.query(`CREATE DATABASE ${name}`);
  } finally {
    await client.end();
  }
};
