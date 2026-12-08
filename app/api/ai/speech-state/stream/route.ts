import { getAiSpeechState, subscribeAiSpeechEvents } from "../../../../../lib/ai/speech-state";
import { getFixedRemoteMicActiveSession } from "../../../../../lib/remote-mic/active-session-db";
import { getFixedRemoteMicRoleStates } from "../../../../../lib/remote-mic/fixed-role-state-db";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const sessionId = new URL(request.url).searchParams.get("sessionId")?.trim() ?? "";
  if (!sessionId) return new Response(JSON.stringify({ error: "sessionId is required" }), { status: 400, headers: { "Content-Type": "application/json" } });

  const encoder = new TextEncoder();
  let cleanup: (close?: boolean) => void = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let unsubscribe = () => {};
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      const onAbort = () => cleanup(true);
      cleanup = (close = false) => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        unsubscribe();
        request.signal.removeEventListener("abort", onAbort);
        if (close) { try { controller.close(); } catch { /* The consumer may already have cancelled. */ } }
      };
      const send = (text: string) => {
        if (closed) return;
        try { controller.enqueue(encoder.encode(text)); }
        catch { cleanup(); }
      };
      request.signal.addEventListener("abort", onAbort, { once: true });
      if (request.signal.aborted) { cleanup(true); return; }
      // Subscribe before looking up the snapshot so events cannot fall into that gap.
      unsubscribe = subscribeAiSpeechEvents((event) => {
        if (event.sessionId === sessionId) send(`data: ${JSON.stringify(event)}\n\n`);
      });
      heartbeat = setInterval(() => send(": keepalive\n\n"), 20000);
      void (async () => {
        const [state, activeMicState] = await Promise.all([
          getAiSpeechState(sessionId), getFixedRemoteMicActiveSession(),
        ]);
        if (closed) return;
        const roles = activeMicState?.sessionId === sessionId ? await getFixedRemoteMicRoleStates(sessionId) : null;
        if (closed) return;
        send(`data: ${JSON.stringify({
          type: "ai_speech_snapshot", sessionId,
          sessionEnded: !activeMicState || activeMicState.sessionId !== sessionId || Boolean(activeMicState.endedAt),
          active: state?.active ?? false, activePlaybackId: state?.playbackId ?? null, playbackId: state?.playbackId ?? null,
          contentType: state?.contentType ?? null, revision: state?.revision ?? 0,
          startedAt: state?.startedAt?.toISOString() ?? null, releaseAfter: state?.releaseAfter?.toISOString() ?? null,
          speechPhase: state?.active ? "playing" : state?.releaseAfter && Date.now() <= state.releaseAfter.getTime() ? "echo-guard" : "idle",
          roles, timestamp: new Date().toISOString(),
        })}\n\n`);
      })().catch((error) => {
        // A temporary database error must not tear down the event subscription.
        if (!closed) console.warn("[ai speech stream snapshot unavailable]", { sessionId, error });
      });
    },
    cancel() { cleanup(); },
  });

  return new Response(stream, { headers: {
    "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive",
  } });
}
