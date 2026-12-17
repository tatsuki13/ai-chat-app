import { NextResponse } from "next/server";
import { isRemoteMicRole } from "../../../../../lib/remote-mic/control-events";
import {
  acknowledgeTranscriptDrain,
  finishTranscriptDrain,
  getTranscriptDrain,
  renewTranscriptDrain,
  startTranscriptDrain,
} from "../../../../../lib/remote-mic/transcript-drain-db";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const sessionId = new URL(request.url).searchParams.get("sessionId")?.trim();
  if (!sessionId) return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
  return NextResponse.json({ drain: await getTranscriptDrain(sessionId) });
}

export async function POST(request: Request) {
  const { action, sessionId, requestId, role } = (await request.json().catch(() => null)) ?? {};
  if (typeof sessionId !== "string" || !sessionId || typeof requestId !== "string" || !requestId) {
    return NextResponse.json({ error: "sessionId and requestId are required" }, { status: 400 });
  }

  if (action === "start") {
    const status = await startTranscriptDrain(sessionId, requestId);
    return NextResponse.json({ status }, { status: status === "busy" ? 409 : 200 });
  }
  if (action === "ready" && isRemoteMicRole(role)) {
    const acknowledged = await acknowledgeTranscriptDrain(sessionId, requestId, role);
    return NextResponse.json({ acknowledged });
  }
  if (action === "renew") {
    return NextResponse.json({ renewed: await renewTranscriptDrain(sessionId, requestId) });
  }
  if (action === "finish") {
    await finishTranscriptDrain(sessionId, requestId);
    return NextResponse.json({ ok: true });
  }
  return NextResponse.json({ error: "Invalid drain action" }, { status: 400 });
}
