import { resolveDatabaseConfig } from "../../db-config";
import { isLoopbackHost, nonverbalConfigured, permittedOrigin, RESEARCHER_COOKIE, validResearcherSession } from "../researcher-auth";
import { NonverbalError } from "../../nonverbal/storage-protocol";
export function assertLocalNonverbalDatabase(env = process.env) {
  try { const config = resolveDatabaseConfig("app", env);
    if (config.target.provider !== "local" || !config.target.localOnly || config.target.host !== "127.0.0.1") throw new Error();
    return config;
  } catch { throw new NonverbalError("非言語保存には、このPCのローカルPostgreSQLとDB_LOCAL_ONLY=1が必要です。", 503); }
}
export function guard(request: Request) {
  if (!nonverbalConfigured()) throw new NonverbalError("機能が無効です。", 404);
  let local = false;
  try { local = isLoopbackHost(new URL(request.url).hostname) && isLoopbackHost(new URL(`http://${request.headers.get("host") || new URL(request.url).host}`).hostname); } catch {}
  if (!local || request.method !== "GET" && !permittedOrigin(request)) throw new NonverbalError("このPCのローカルURLから操作してください。", 403);
  const cookie = request.headers.get("cookie")?.split(";").map(v => v.trim()).find(v => v.startsWith(`${RESEARCHER_COOKIE}=`))?.slice(RESEARCHER_COOKIE.length + 1);
  if (!validResearcherSession(cookie, process.env.NONVERBAL_RESEARCHER_KEY!)) throw new NonverbalError("研究者ログインが必要です。", 401);
  assertLocalNonverbalDatabase();
}
export async function body(request: Request, maximum = 160000) {
  if (Number(request.headers.get("content-length")) > maximum) throw new NonverbalError("データが大きすぎます。", 413);
  const reader = request.body?.getReader(); if (!reader) throw new NonverbalError("データがありません。");
  const parts: Uint8Array[] = []; let total = 0;
  try { while (true) { const part = await reader.read(); if (part.done) break; total += part.value.byteLength; if (total > maximum) { await reader.cancel(); throw new NonverbalError("データが大きすぎます。", 413); } parts.push(part.value); } }
  finally { reader.releaseLock(); }
  try { return JSON.parse(Buffer.concat(parts).toString("utf8")); } catch { throw new NonverbalError("JSONが不正です。"); }
}
export async function respond(request: Request, action: () => Promise<unknown>) {
  try { guard(request); const value = await action(); return value instanceof Response ? value : Response.json(value, { headers: { "Cache-Control": "no-store" } }); }
  catch (error) { return Response.json({ error: error instanceof NonverbalError ? error.message : "非言語データを保存・取得できません。ローカルDBとマイグレーションを確認してください。" }, { status: error instanceof NonverbalError ? error.status : 503, headers: { "Cache-Control": "no-store" } }); }
}
