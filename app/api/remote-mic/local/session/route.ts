import { NextResponse } from "next/server";
import { getFixedRemoteMicActiveSession } from "../../../../../lib/remote-mic/active-session-db";
import { parseRemoteMicRole } from "../../../../../lib/remote-mic/config";
import { checkLocalWhisper, LocalTranscriptionError } from "../../../../../lib/server/transcription/local-whisper";

export const runtime = "nodejs";

export async function POST(request: Request) {
  const body = await request.json().catch(() => null);
  if (!body?.sessionId || !parseRemoteMicRole(body.role)) return NextResponse.json({ error: "sessionId and role are required" }, { status: 400 });
  try {
    const active = await getFixedRemoteMicActiveSession();
    if (!active || active.sessionId !== body.sessionId || active.endedAt) return NextResponse.json({ error: "active session mismatch" }, { status: 409 });
    const { model, provider } = await checkLocalWhisper(request.signal);
    return NextResponse.json({ model, provider });
  } catch (error) {
    return NextResponse.json({ error: error instanceof LocalTranscriptionError ? error.message : "接続を確認できませんでした。" }, { status: error instanceof LocalTranscriptionError ? error.status : 500 });
  }
}
