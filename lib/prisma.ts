import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@prisma/client";
import { resolveDatabaseConfig } from "./db-config";

const globalForPrisma = globalThis as unknown as {
  prisma?: { connectionString: string; client: PrismaClient };
};

const { connectionString } = resolveDatabaseConfig("app");
const cached = globalForPrisma.prisma;

if (cached && cached.connectionString !== connectionString) {
  throw new Error("Database connection settings changed; restart the application");
}

export const prisma =
  cached?.client ??
  new PrismaClient({
    adapter: new PrismaPg({ connectionString }),
    log:
      process.env.PRISMA_LOG_QUERIES === "true"
        ? ["query", "error", "warn"]
        : ["error", "warn"],
  });

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = { connectionString, client: prisma };
}
