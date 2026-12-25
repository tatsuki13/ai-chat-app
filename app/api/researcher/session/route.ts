import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { allowLoginAttempt, issueResearcherSession, nonverbalConfigured, permittedOrigin, RESEARCHER_COOKIE, sameSecret, SESSION_SECONDS, validResearcherSession } from "../../../../lib/server/researcher-auth";
export const runtime = "nodejs";
const headers = { "Cache-Control": "no-store" };
export async function GET() {
  const enabled = nonverbalConfigured();
  const authenticated = enabled && validResearcherSession((await cookies()).get(RESEARCHER_COOKIE)?.value, process.env.NONVERBAL_RESEARCHER_KEY!);
  return NextResponse.json({ enabled, authenticated }, { headers, status: enabled ? 200 : 404 });
}
export async function POST(request: Request) {
  if (!nonverbalConfigured()) return NextResponse.json({ error: "機能が無効です。" }, { status: 404, headers });
  if (!permittedOrigin(request)) return NextResponse.json({ error: "このPCのローカルURLから操作してください。" }, { status: 403, headers });
  if (!allowLoginAttempt("local")) return NextResponse.json({ error: "1分ほど待ってから再試行してください。" }, { status: 429, headers });
  if (Number(request.headers.get("content-length")) > 4096) return new Response(null, { status: 413 });
  const text = await request.text();
  if (text.length > 4096) return new Response(null, { status: 413 });
  let body: { key?: unknown };
  try { body = JSON.parse(text); } catch { return new Response(null, { status: 400 }); }
  if (!body || typeof body.key !== "string" || !sameSecret(body.key, process.env.NONVERBAL_RESEARCHER_KEY!)) return NextResponse.json({ error: "研究者キーが一致しません。" }, { status: 401, headers });
  const response = NextResponse.json({ authenticated: true }, { headers });
  response.cookies.set(RESEARCHER_COOKIE, issueResearcherSession(process.env.NONVERBAL_RESEARCHER_KEY!), { httpOnly: true, sameSite: "strict", secure: new URL(request.url).protocol === "https:", path: "/", maxAge: SESSION_SECONDS });
  return response;
}
export async function DELETE(request: Request) {
  if (!permittedOrigin(request)) return new Response(null, { status: 403 });
  const response = NextResponse.json({ authenticated: false }, { headers });
  response.cookies.set(RESEARCHER_COOKIE, "", { httpOnly: true, sameSite: "strict", path: "/", maxAge: 0 });
  return response;
}
