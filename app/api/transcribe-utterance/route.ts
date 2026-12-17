import { NextResponse } from "next/server";
import { normalizeConversationSpeaker } from "../../../lib/acp-mvp";
import { LocalTranscriptionError, transcribeLocalWav } from "../../../lib/server/transcription/local-whisper";

export const runtime = "nodejs";

// PC push-to-talk can contain a longer turn than the phones' short segments.
const MAX_AUDIO_BYTES = 25_000_000;

export async function POST(request: Request) {
  try {
    if (Number(request.headers.get("content-length")) > MAX_AUDIO_BYTES + 64_000) {
      return NextResponse.json({ error: "録音音声が長すぎます。短く区切って録音してください。" }, { status: 413 });
    }
    const formData = await request.formData();
    const rawSpeaker = requiredString(formData.get("speaker"));
    const speaker = normalizeConversationSpeaker(rawSpeaker);
    const audio = formData.get("audio");
    const profile = requiredString(formData.get("recognitionProfile")) || 'default';
    if (profile !== 'default' && profile !== 'stereo-context') {
      return NextResponse.json({ error: "文字起こし設定が不正です。" }, { status: 400 });
    }
    if (!["elder", "caregiver"].includes(rawSpeaker) || !(audio instanceof File)) {
      return NextResponse.json({ error: "speaker and audio are required" }, { status: 400 });
    }
    if (audio.size > MAX_AUDIO_BYTES) {
      return NextResponse.json({ error: "録音音声が長すぎます。短く区切って録音してください。" }, { status: 413 });
    }
    if (audio.size < 512) return NextResponse.json({ skipped: true, speaker, transcript: "" });

    const result = await transcribeLocalWav(audio, request.signal, MAX_AUDIO_BYTES, profile);
    return NextResponse.json({
      speaker, transcript: result.text, skipped: !result.text,
      provider: result.provider, model: result.model,
    });
  } catch (error) {
    console.warn("[pc local transcription failed]", { message: error instanceof Error ? error.message : "unknown" });
    return NextResponse.json({
      error: error instanceof LocalTranscriptionError ? error.message : "PC内での文字起こしに失敗しました。",
    }, { status: error instanceof LocalTranscriptionError ? error.status : 500 });
  }
}

function requiredString(value: FormDataEntryValue | null) {
  return typeof value === "string" ? value.trim() : "";
}
