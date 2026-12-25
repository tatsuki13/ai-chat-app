import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { assertLocalNonverbalDatabase } from "./guard";
const config = assertLocalNonverbalDatabase();
const cache = globalThis as unknown as { nonverbalPrisma?: { url: string; client: PrismaClient } };
if (cache.nonverbalPrisma && cache.nonverbalPrisma.url !== config.connectionString) throw new Error("Restart after changing local database");
export const nonverbalPrisma = cache.nonverbalPrisma?.client ?? new PrismaClient({ adapter: new PrismaPg({ connectionString: config.connectionString, max: 4 }), log: [] });
cache.nonverbalPrisma = { url: config.connectionString, client: nonverbalPrisma };
