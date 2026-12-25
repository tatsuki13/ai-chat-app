import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { tsLoader } from "./load-ts.mjs";

// Ephemeral PostgreSQL engine, with real SQL constraints and the generated Prisma adapter.
// No environment variables or existing database are used.
export async function sharedDialogueDatabase() {
  const db = new PGlite();
  await db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY);
    CREATE TABLE utterances (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      speaker TEXT NOT NULL, text TEXT NOT NULL, topic_id TEXT, topic_index INTEGER, start_ms INTEGER, end_ms INTEGER,
      created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE slot_states (id TEXT PRIMARY KEY, state TEXT);
    CREATE TABLE slot_sub_states (id TEXT PRIMARY KEY, state TEXT);
  `);
  await db.exec(await readFile("prisma/migrations/20261220140000_add_minute_parts/migration.sql", "utf8"));
  await db.exec(await readFile("prisma/migrations/20261220150000_add_shared_dialogue_memory/migration.sql", "utf8"));
  await db.exec(await readFile("prisma/migrations/20261220160000_add_shared_analysis_jobs/migration.sql", "utf8"));
  const server = new PGLiteSocketServer({ db, host: "127.0.0.1", port: 0, maxConnections: 5 });
  await server.start();
  const prisma = new PrismaClient({ adapter: new PrismaPg({
    connectionString: `postgresql://postgres:postgres@${server.getServerConn()}/postgres`, max: 4,
  }) });
  const load = tsLoader({ "lib/prisma.ts": { prisma } });
  return {
    db, prisma, load,
    store: load("lib/server/shared-dialogue-store.ts"),
    async close() { await prisma.$disconnect(); await server.stop(); await db.close(); },
    async reset() {
      await db.exec(`DELETE FROM sessions; DELETE FROM slot_states; DELETE FROM slot_sub_states;
        INSERT INTO sessions VALUES ('s'), ('other');
        INSERT INTO slot_states VALUES ('question-state', 'declined');
        INSERT INTO slot_sub_states VALUES ('question-sub-state', 'deferred');
        INSERT INTO utterances (id, session_id, speaker, text, topic_id, created_at, updated_at) VALUES
          ('u1', 's', 'caregiver', '何を続けたいですか。', 'current_life_values', '2026-01-01T00:00:01', '2026-01-01T00:00:01'),
          ('u2', 's', 'elder', '庭の手入れです。', 'current_life_values', '2026-01-01T00:00:02', '2026-01-01T00:00:02'),
          ('u3', 's', 'caregiver', 'それが大事なのはなぜですか。', 'future_life_continuity', '2026-01-01T00:00:03', '2026-01-01T00:00:03'),
          ('u4', 's', 'elder', '気持ちが落ち着くからです。', 'future_life_continuity', '2026-01-01T00:00:04', '2026-01-01T00:00:04'),
          ('u5', 's', 'elder', '水やりは手伝ってほしいです。', 'care_support', '2026-01-01T00:00:05', '2026-01-01T00:00:05'),
          ('x1', 'other', 'elder', '別の対話の発話です。', 'selfhood', '2026-01-01T00:00:01', '2026-01-01T00:00:01');
      `);
    },
  };
}
