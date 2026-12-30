import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { tsLoader } from './load-ts.mjs';
// A fresh in-memory PostgreSQL engine and temporary footage directory. This
// helper never reads .env or connects to an existing application database.
export async function videoEnvironment() {
  const engine = new PGlite();
  await engine.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, started_at TIMESTAMP(3) NOT NULL, ended_at TIMESTAMP(3)); CREATE TABLE utterances (id TEXT PRIMARY KEY);');
  for (const migration of ['20261225010000_add_nonverbal_storage', '20261230010000_add_nonverbal_video']) await engine.exec(await readFile(`prisma/migrations/${migration}/migration.sql`, 'utf8'));
  const socket = new PGLiteSocketServer({ db: engine, host: '127.0.0.1', port: 0 });
  const socketError = new Promise((_, reject) => socket.addEventListener('error', event => reject(event.detail), { once: true }));
  try { await Promise.race([socket.start(), socketError]); }
  catch (error) { await socket.stop().catch(() => {}); await engine.close(); throw error; }
  const directory = await mkdtemp(join(tmpdir(), 'acp-video-test-'));
  const before = { ...process.env };
  process.env.DB_PROVIDER = 'local'; process.env.DB_LOCAL_ONLY = '1';
  process.env.LOCAL_DATABASE_URL = `postgresql://test:test@${socket.getServerConn()}/video_test`;
  process.env.NONVERBAL_VIDEO_DIR = directory;
  process.env.NONVERBAL_ENABLED = '1'; process.env.NONVERBAL_RESEARCHER_KEY = 'synthetic-video-test-key-at-least-32-characters';
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.LOCAL_DATABASE_URL, max: 1 }) });
  const load = tsLoader({ 'lib/server/nonverbal/prisma.ts': { nonverbalPrisma: db } });
  const { issueResearcherSession } = load('lib/server/researcher-auth.ts');
  const cookie = `acp_nonverbal_researcher=${issueResearcherSession(process.env.NONVERBAL_RESEARCHER_KEY)}`;
  async function seed() {
    const sessionId = randomUUID(), runId = randomUUID();
    await engine.query('INSERT INTO sessions (id, started_at) VALUES ($1, $2)', [sessionId, new Date(Date.now() - 10000).toISOString()]);
    await db.nonverbalRun.create({ data: { id: runId, sessionId, modelName: 'synthetic', modelVersion: '1', modelSha256: '0'.repeat(64), sdkVersion: 'test', roleAssignment: {}, requestedCamera: {}, actualCamera: {}, clockSync: {}, detectorParameters: {}, payloadHash: 'synthetic', tStartMs: 0 } });
    return { sessionId, runId };
  }
  async function call(runId, path = '', { method = 'POST', body, headers = {}, authenticated = true, origin = 'http://127.0.0.1:3099' } = {}) {
    const route = load(`app/api/nonverbal/runs/[id]/video${path.startsWith('/chunks') ? '/chunks' : path}/route.ts`);
    const request = new Request(`http://127.0.0.1:3099/api/nonverbal/runs/${runId}/video${path}`, { method, headers: { origin, ...(authenticated ? { cookie } : {}), ...headers }, ...(body === undefined ? {} : { body: typeof body === 'string' || body instanceof Uint8Array ? body : JSON.stringify(body) }) });
    return route[method](request, { params: Promise.resolve({ id: runId }) });
  }
  return { engine, db, load, cookie, directory, seed, call, async close() { await db.$disconnect(); await socket.stop(); await engine.close(); await rm(directory, { recursive: true, force: true }); for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key]; Object.assign(process.env, before); } };
}
