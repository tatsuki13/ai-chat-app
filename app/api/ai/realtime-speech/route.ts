import { generateRealtimeSpeech, normalizeReadAloudText } from "../../../../lib/ai/realtime-speech";
import { prisma } from "../../../../lib/prisma";

export const runtime = "nodejs";

export async function POST(request: Request) {
  if (process.env.NEXT_PUBLIC_REALTIME_SPEECH_ENABLED === "false") {
    return Response.json({ error: "realtime_speech_disabled" }, { status: 503 });
  }

  const body = (await request.json().catch(() => null)) as {
    sessionId?: unknown;
    text?: unknown;
  } | null;
  const sessionId = typeof body?.sessionId === "string" ? body.sessionId.trim() : "";
  const text = typeof body?.text === "string" ? body.text.trim() : "";
  if (!sessionId || text.length > 2_000 || !normalizeReadAloudText(text)) {
    return Response.json({ error: "invalid_realtime_speech_request" }, { status: 400 });
  }

  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    return Response.json({ error: "realtime_speech_unconfigured" }, { status: 503 });
  }

  try {
    const session = await prisma.session.findUnique({
      where: { id: sessionId },
      select: { dialogueStartedAt: true, endedAt: true },
    });
    if (!session?.dialogueStartedAt || session.endedAt) {
      return Response.json({ error: "inactive_realtime_speech_session" }, { status: 409 });
    }

    const audio = await generateRealtimeSpeech({ apiKey, text, signal: request.signal });
    return new Response(new Uint8Array(audio), {
      headers: { "Content-Type": "audio/wav", "Cache-Control": "no-store" },
    });
  } catch (error) {
    const code = error instanceof Error && error.message.startsWith("realtime_speech_")
      ? error.message
      : "realtime_speech_failed";
    return Response.json({ error: code }, { status: code === "realtime_speech_timeout" ? 504 : 502 });
  }
}
