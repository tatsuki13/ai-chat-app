import { NextResponse } from "next/server";
import { prisma } from "../../../../lib/prisma";
import { getAiSpeechState } from "../../../../lib/ai/speech-state";
import { generateReadAloud, ReadAloudError } from "../../../../lib/server/speech/realtime-reader";

export const runtime = "nodejs";

export async function POST(request: Request) {
  try {
    const body = await request.json().catch(() => null);
    if (typeof body?.sessionId !== "string" || typeof body?.playbackId !== "string" || typeof body?.text !== "string" || !body.text.trim() || body.text.length > 1500) {
      return NextResponse.json({ error: "読み上げる文章と対話を確認してください。" }, { status: 400 });
    }
    if (body.language !== undefined && body.language !== "ja" && body.language !== "en") return NextResponse.json({ error: "読み上げの言語を確認してください。", error_code: "unsupported_speech_language" }, { status: 400 });
    const [session, speech] = await Promise.all([
      prisma.session.findUnique({ where: { id: body.sessionId }, select: { endedAt: true } }),
      getAiSpeechState(body.sessionId),
    ]);
    if (!session || session.endedAt || !speech?.active || speech.playbackId !== body.playbackId) {
      return NextResponse.json({ error: "読み上げ対象の対話が変更されたか、中止されました。" }, { status: 409 });
    }
    const result = await generateReadAloud(body.text, request.signal, body.language ?? "ja");
    console.info("[speech synthesis timing]", { playbackId: body.playbackId,
      questionId: typeof body.questionId === "string" ? body.questionId : null, engine: body.language === "en" ? "kokoro" : "voicevox",
      startedAt: result.generationStartedAt, completedAt: result.generationCompletedAt, generationMs: result.generationMs });
    const current = await getAiSpeechState(body.sessionId);
    if (!current?.active || current.playbackId !== body.playbackId) return NextResponse.json({ error: "読み上げは中止されました。" }, { status: 409 });
    return new Response(new Uint8Array(result.audio), { headers: {
      "Content-Type": "audio/wav", "Cache-Control": "no-store",
      "X-Speech-Engine": body.language === "en" ? "kokoro" : "voicevox",
      "X-Audio-Generation-Ms": String(result.generationMs),
    } });
  } catch (error) {
    const known = error instanceof ReadAloudError;
    console.warn("[read-aloud failed]", { code: known ? error.code : "speech_internal_error" });
    return NextResponse.json({ error: known ? error.message : "読み上げ音声を取得できませんでした。", error_code: known ? error.code : "speech_internal_error" }, { status: known ? error.status : 503 });
  }
}
