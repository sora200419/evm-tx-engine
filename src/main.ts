import "reflect-metadata";
import { NestFactory } from "@nestjs/core";

import { AppModule } from "./app.module";
import { describe } from "./common";
import { loadConfig } from "./config";

async function main() {
  const config = loadConfig();
  const app = await NestFactory.create(AppModule.forConfig(config), { abortOnError: false });
  app.enableShutdownHooks();
  await app.listen(config.port, "127.0.0.1");
  console.log(`listening on http://127.0.0.1:${config.port}`);
}

main().catch((err) => {
  console.error("startup failed:", describe(err));
  process.exit(1);
});
