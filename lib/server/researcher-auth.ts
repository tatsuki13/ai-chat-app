import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
export const RESEARCHER_COOKIE = "acp_nonverbal_researcher";
export const SESSION_SECONDS = 60 * 60;
export function nonverbalConfigured(env = process.env) {
  return env.NONVERBAL_ENABLED === "1" && (env.NONVERBAL_RESEARCHER_KEY?.length ?? 0) >= 32;
}
function signature(value: string, secret: string) { return createHmac("sha256", secret).update(value).digest("hex"); }
export function sameSecret(a: string, b: string) {
  const x = Buffer.from(signature(a, "acp-researcher-comparison")), y = Buffer.from(signature(b, "acp-researcher-comparison"));
  return timingSafeEqual(x, y);
}
export function issueResearcherSession(secret: string, now = Date.now()) {
  const payload = `${Math.floor(now / 1000) + SESSION_SECONDS}.${randomBytes(16).toString("hex")}`;
  return `${payload}.${signature(payload, secret)}`;
}
export function validResearcherSession(value: string | undefined, secret: string, now = Date.now()) {
  if (!value || value.length > 160 || secret.length < 32) return false;
  const parts = value.split(".");
  if (parts.length !== 3 || !/^\d{10}$/.test(parts[0]) || !/^[a-f0-9]{32}$/.test(parts[1]) || !/^[a-f0-9]{64}$/.test(parts[2])) return false;
  const expiry = Number(parts[0]), seconds = now / 1000;
  return expiry > seconds && expiry <= seconds + SESSION_SECONDS && sameSecret(parts[2], signature(parts.slice(0, 2).join("."), secret));
}
export function isLoopbackHost(host: string) { return ["localhost", "127.0.0.1", "[::1]"].includes(host); }
export function permittedOrigin(request: Request) {
  try { const origin = new URL(request.headers.get("origin") || ""), target = new URL(request.url);
    // Next's internal request URL may use localhost while the browser uses
    // 127.0.0.1. Compare against the validated HTTP Host, never forwarded headers.
    const expected = new URL(`${target.protocol}//${request.headers.get("host") || target.host}`);
    return isLoopbackHost(origin.hostname) && isLoopbackHost(target.hostname) && isLoopbackHost(expected.hostname) && origin.origin === expected.origin;
  } catch { return false; }
}
// Local single-process prototype. Bounded state; never log attempted secrets.
const attempts = new Map<string, { started: number; count: number }>();
export function allowLoginAttempt(key: string, now = Date.now()) {
  for (const [id, value] of attempts) if (now - value.started >= 60000) attempts.delete(id);
  const entry = attempts.get(key) ?? { started: now, count: 0 };
  if (!attempts.has(key) && attempts.size >= 100) return false;
  entry.count++; attempts.set(key, entry); return entry.count <= 5;
}
