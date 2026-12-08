import { NextResponse } from "next/server";
import { getFixedRemoteMicActiveSession } from "../../../../../lib/remote-mic/active-session-db";
import { parseRemoteMicRole } from "../../../../../lib/remote-mic/config";
import { LocalTranscriptionError, transcribeLocalWav, validateLocalWav } from "../../../../../lib/server/transcription/local-whisper";

export const runtime = "nodejs";

export async function POST(request: Request) {
  try {
    if (Number(request.headers.get("content-length")) > 450_000) return NextResponse.json({ error: "audio is too large" }, { status: 413 });
    const form = await request.formData();
    const sessionId = form.get("sessionId"), role = parseRemoteMicRole(form.get("role"));
    const streamId = form.get("streamId"), transcriptId = form.get("transcriptId"), audio = form.get("audio");
    if (typeof sessionId !== "string" || !sessionId || !role || typeof streamId !== "string" || !streamId ||
        typeof transcriptId !== "string" || !transcriptId || !(audio instanceof File)) return NextResponse.json({ error: "sessionId, role, streamId, transcriptId and audio are required" }, { status: 400 });
    const active = await getFixedRemoteMicActiveSession();
    if (!active || active.sessionId !== sessionId || active.endedAt) return NextResponse.json({ error: "active session mismatch" }, { status: 409 });
    await validateLocalWav(audio);
    const result = await transcribeLocalWav(audio, request.signal);
    const current = await getFixedRemoteMicActiveSession();
    if (!current || current.sessionId !== sessionId || current.endedAt) return NextResponse.json({ error: "active session mismatch" }, { status: 409 });
    return NextResponse.json({ ...result, sessionId, role, streamId, transcriptId });
  } catch (error) {
    return NextResponse.json({ error: error instanceof LocalTranscriptionError ? error.message : "音声を処理できませんでした。" }, { status: error instanceof LocalTranscriptionError ? error.status : 500 });
  }
}
