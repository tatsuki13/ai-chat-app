import { loadEnvConfig } from "@next/env";
import { defineConfig } from "prisma/config";
import { resolveDatabaseConfig } from "./lib/db-config";

loadEnvConfig(process.cwd(), process.env.NODE_ENV !== "production");

const { connectionString, target } = resolveDatabaseConfig("cli");

// Prisma applies explicit connection flags after loading this config.
if (target.localOnly && process.argv.slice(2).some(arg => arg === "--url" || arg.startsWith("--url="))) {
  throw new Error("Prisma --url is disallowed when DB_LOCAL_ONLY is enabled; use LOCAL_DATABASE_URL");
}

console.info("[prisma target]", target);

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
  },
  datasource: {
    url: connectionString,
  },
});
