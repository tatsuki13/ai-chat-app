import { loadEnvConfig } from "@next/env";
import { defineConfig } from "prisma/config";
import { resolveDatabaseConfig } from "./lib/db-config";

loadEnvConfig(process.cwd(), process.env.NODE_ENV !== "production");

const { connectionString, target } = resolveDatabaseConfig("cli");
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
