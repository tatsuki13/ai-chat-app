import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { testDatabaseConfig, verifyTestDatabase } from "./test-helpers/local-postgres.mjs";

const require = createRequire(import.meta.url);
const config = testDatabaseConfig();
await verifyTestDatabase(config);
console.info("[verified test database]", config.target);

for (const command of ["deploy", "status"]) {
  const result = spawnSync(process.execPath, [require.resolve("prisma/build/index.js"), "migrate", command],
    { stdio: "inherit" });
  if (result.status !== 0) process.exit(result.status ?? 1);
}
