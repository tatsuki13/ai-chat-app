"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { fetchJsonResponse } from "../../lib/client/fetch-json";
import "./microphone.css";
import { getMicPresentation } from "./mic-presentation";
import { acquireMicStream, assertMicAttemptActive } from "../../lib/remote-mic/connection-readiness";
import { LocalAudioCapture, createMicId, encodePcmWav } from "../../lib/remote-mic/local-audio";
import { LocalTranscriptionQueue, type LocalTranscriptionJob, type LocalTranscriptionResult } from "../../lib/remote-mic/local-transcription-queue";
import type { RemoteMicRealtimeEvent } from "../../lib/remote-mic/control-events";
import { acknowledgeTranscriptDrain, readTranscriptDrain } from "../../lib/remote-mic/wait-for-transcripts";

type RemoteMicRole = "elder" | "caregiver";
type MicState = "idle" | "requesting" | "streaming" | "stopping";
type MicPhase =
  | "disconnected"
  | "connecting"
  | "listening"
  | "suppressing"
  | "suppressed"
  | "resuming"
  | "reconnecting"
  | "error"
  | "stopped";
type RemoteMicCaptureState =
  | "idle"
  | "listening"
  | "suppressed"
  | "reconnecting"
  | "error";
type ReconnectReason = "audio_capture_unavailable" | "local_service_unavailable";
type RemoteMicSession = {
  sessionId: string;
  role: RemoteMicRole;
  participantCode: string | null;
  dialogueStartedAt: string | null;
};
type PendingFinalTranscript = {
  session: RemoteMicSession;
  model: string;
  streamId: string;
  transcriptId: string;
  captureEpoch: number;
  text: string;
  startedAt?: string;
  endedAt?: string;
  finalizedAt?: string;
  firstPartialAt?: string;
  blockedAtCapture: boolean;
  aiPlaybackIdAtCapture?: string | null;
  saveAttempts: number;
};
type AiSpeechStateResponse = {
  state: {
    active?: boolean | null;
    playbackId?: string | null;
    contentType?: "topic" | "question" | null;
    revision?: number | null;
    startedAt?: string | null;
    expectedEndAt?: string | null;
    endedAt?: string | null;
    releaseAfter?: string | null;
  } | null;
};
type FinalTranscriptSaveResponse = {
  ok?: boolean;
  outcome?: "created" | "existing" | "skipped";
  reason?: string;
  sourceUtteranceId?: string;
  utterance?: {
    id: string;
  };
};

const CLIENT_VERSION = "remote-mic-client-2026-12-local-whisper-recovery";
const SESSION_CHECK_TIMEOUT_MS = 8_000;
const LOCAL_CONNECT_TIMEOUT_MS = 20_000;
const HEARTBEAT_MS = 15_000;
const ACTIVE_SESSION_POLL_MS = 3_000;
const AI_SPEECH_STATE_POLL_MS = 1_000;
const FINAL_SAVE_RETRY_MS = 2000;
const FINAL_SAVE_TIMEOUT_MS = 5_000;
const MAX_FINAL_SAVE_RETRY_COUNT = 5;
const RECONNECT_BACKOFF_MS = [500, 1000, 2000, 4000, 8000] as const;

export default function RemoteMicClient(props: {
  initialRole?: RemoteMicRole | null;
}) {
  const [remoteMic, setRemoteMic] = useState<RemoteMicSession | null>(null);
  const [fixedRole, setFixedRole] = useState<RemoteMicRole | null>(null);
  const [micState, setMicState] = useState<MicState>("idle");
  const [micPrepared, setMicPrepared] = useState(false);
  const [connectionReady, setConnectionReady] = useState(false);
  const [connectionStage, setConnectionStage] = useState<"idle" | "permission" | "audio" | "pc">("idle");
  const [secureContext, setSecureContext] = useState(false);
  const [mediaSupported, setMediaSupported] = useState(false);
  const [audioSupported, setAudioSupported] = useState(false);
  const [permissionLabel, setPermissionLabel] = useState("未確認");
  const [serverLabel, setServerLabel] = useState("確認中");
  const [connectionLabel, setConnectionLabel] = useState("未接続");
  const [micPhase, setMicPhase] = useState<MicPhase>("disconnected");
  const [aiSpeechLabel, setAiSpeechLabel] = useState("通常受付");
  const [openUrlLabel, setOpenUrlLabel] = useState("確認中");
  const [browserLabel, setBrowserLabel] = useState("確認中");
  const [httpsUrl, setHttpsUrl] = useState("");
  const [helpText, setHelpText] = useState("");
  const [error, setError] = useState("");
  const [level, setLevel] = useState(0);

  const originalMicStreamRef = useRef<MediaStream | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const sourceNodeRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const captureGainNodeRef = useRef<GainNode | null>(null);
  const destinationNodeRef = useRef<MediaStreamAudioDestinationNode | null>(null);
  const outgoingTrackRef = useRef<MediaStreamTrack | null>(null);
  const localCaptureRef = useRef<LocalAudioCapture | null>(null);
  const localQueueRef = useRef<LocalTranscriptionQueue | null>(null);
  const [pendingAudioCount, setPendingAudioCount] = useState(0);
  const [pendingFinalCount, setPendingFinalCount] = useState(0);
  const [captureDraining, setCaptureDraining] = useState(false);
  const levelStopRef = useRef<(() => void) | null>(null);
  const recordingActiveRef = useRef(false);
  const startInFlightRef = useRef(false);
  const connectionAttemptRef = useRef<AbortController | null>(null);
  const connectionReadyRef = useRef(false);
  const sessionLookupRef = useRef(0);
  const sessionLookupInFlightRef = useRef(false);
  const initializedSessionRef = useRef("");
  const micStateWritesRef = useRef<Promise<void>>(Promise.resolve());
  const remoteMicRef = useRef<RemoteMicSession | null>(null);
  const fixedRoleRef = useRef<RemoteMicRole | null>(null);
  const micStateRef = useRef<MicState>("idle");
  const micPreparedRef = useRef(false);
  const streamIdRef = useRef("");
  const captureEpochRef = useRef(0);
  const localModelRef = useRef("");
  const partialTextByTranscriptRef = useRef<Map<string, string>>(new Map());
  const speechStartedAtByTranscriptRef = useRef<Map<string, number>>(new Map());
  const firstDeltaAtByTranscriptRef = useRef<Map<string, number>>(new Map());
  const lastTranscriptActivityAtByTranscriptRef = useRef<Map<string, number>>(
    new Map(),
  );
  const streamIdByTranscriptRef = useRef<Map<string, string>>(new Map());
  const captureEpochByTranscriptRef = useRef<Map<string, number>>(new Map());
  const blockedAtCaptureByTranscriptRef = useRef<Map<string, boolean>>(new Map());
  const aiPlaybackIdAtCaptureByTranscriptRef = useRef<
    Map<string, string | null>
  >(new Map());
  const revisionByTranscriptRef = useRef<Map<string, number>>(new Map());
  const lastBroadcastByTranscriptRef = useRef<
    Map<string, { revision: number; text: string }>
  >(new Map());
  const partialBroadcastTimersRef = useRef<Map<string, number>>(new Map());
  const pendingFinalByTranscriptRef = useRef<Map<string, PendingFinalTranscript>>(
    new Map(),
  );
  const finalSaveInFlightRef = useRef(new Set<string>());
  const captureBlockedRef = useRef(false);
  const transcriptDrainRef = useRef<{ sessionId: string; requestId: string; acknowledged: boolean } | null>(null);
  const drainCheckRef = useRef<{ sessionId: string; promise: Promise<void> } | null>(null);
  const stoppedWithPendingRef = useRef<string | null>(null);
  const stopNotificationTimerRef = useRef<number | null>(null);
  const manuallyStoppedRef = useRef(false);
  const fullyStoppedRef = useRef(false);
  const sessionEndedRef = useRef(false);
  const reconnectInFlightRef = useRef(false);
  const reconnectAttemptRef = useRef(0);
  const reconnectTimerRef = useRef<number | null>(null);
  const connectionGenerationRef = useRef(0);
  const micPhaseRef = useRef<MicPhase>("disconnected");
  const aiSpeechReleaseTimerRef = useRef<number | null>(null);
  const latestAiSpeechRevisionRef = useRef(0);
  const activeAiSpeechPlaybackIdRef = useRef<string | null>(null);

  const roleLabel = useMemo(() => {
    const role = remoteMic?.role ?? fixedRole ?? props.initialRole;
    if (role === "elder") return "本人用マイク";
    if (role === "caregiver") return "介護者用マイク";
    return "スマートフォンマイク";
  }, [remoteMic?.role, fixedRole, props.initialRole]);
  const presentation = getMicPresentation({
    micState,
    micPhase,
    micPrepared,
    transportConnected: connectionReady,
    connectionStage,
    permissionDenied: permissionLabel === "拒否",
    hasError: Boolean(error),
    environmentIssue: openUrlLabel !== "確認中" && (!secureContext || !mediaSupported || !audioSupported || Boolean(helpText)),
    checkingEnvironment: openUrlLabel === "確認中",
    hasSession: Boolean(remoteMic),
    dialogueStarted: Boolean(remoteMic?.dialogueStartedAt),
    captureDraining,
  });

  useEffect(() => {
    remoteMicRef.current = remoteMic;
  }, [remoteMic]);

  useEffect(() => {
    latestAiSpeechRevisionRef.current = 0;
    activeAiSpeechPlaybackIdRef.current = null;
    captureBlockedRef.current = false;
    transcriptDrainRef.current = null;
    setCaptureDraining(false);
    clearAiSpeechReleaseTimer();
  }, [remoteMic?.sessionId]);

  useEffect(() => {
    if (!remoteMic) return;
    // Idle and failed connections must also acknowledge when no speech remains.
    const check = () => { void syncTranscriptDrain(remoteMic).catch(() => undefined); };
    check();
    const timer = window.setInterval(check, AI_SPEECH_STATE_POLL_MS);
    return () => window.clearInterval(timer);
  }, [remoteMic?.sessionId, remoteMic?.role, micState]);

  useEffect(() => {
    fixedRoleRef.current = fixedRole;
  }, [fixedRole]);

  useEffect(() => {
    micStateRef.current = micState;
  }, [micState]);

  useEffect(() => {
    micPreparedRef.current = micPrepared;
  }, [micPrepared]);

  useEffect(() => {
    micPhaseRef.current = micPhase;
  }, [micPhase]);

  useEffect(() => {
    const nextSecureContext = window.isSecureContext;
    const nextMediaSupported = Boolean(navigator.mediaDevices?.getUserMedia);
    const nextAudioSupported = Boolean(getAudioContextClass());

    setSecureContext(nextSecureContext);
    setMediaSupported(nextMediaSupported);
    setAudioSupported(nextAudioSupported);
    setOpenUrlLabel(`${window.location.protocol}//${window.location.host}`);
    setBrowserLabel(getBrowserLabel(navigator.userAgent));
    console.info("[remote-mic client]", { version: CLIENT_VERSION });

    const maybeHttpsUrl = getHttpsUrl(window.location.href);
    setHttpsUrl(maybeHttpsUrl);
    if (!nextSecureContext) {
      setHelpText(getInsecureContextHelp());
      if (maybeHttpsUrl) {
        window.setTimeout(() => window.location.replace(maybeHttpsUrl), 800);
      }
    } else if (!nextMediaSupported || !nextAudioSupported) {
      setHelpText(
        "このブラウザでは音声入力を利用できません。ChromeまたはSafariで固定マイクURLを開いてください。",
      );
    }

    const role = getFixedRemoteMicRole(props.initialRole ?? null);
    setFixedRole(role);
    void loadActiveSession(role);

    return () => {
      void stop(false);
      localQueueRef.current?.dispose();
      localQueueRef.current = null;
    };
  }, [props.initialRole]);

  useEffect(() => {
    if (!fixedRole || micState === "streaming") return;

    const timerId = window.setInterval(() => {
      void loadActiveSession(fixedRole, { quiet: true });
    }, 3000);

    return () => window.clearInterval(timerId);
  }, [fixedRole, micState]);

  useEffect(() => {
    if (!micPrepared || !remoteMic || micState !== "idle") return;
    if (startInFlightRef.current || recordingActiveRef.current) return;
    if (manuallyStoppedRef.current || fullyStoppedRef.current || sessionEndedRef.current || micPhase === "error") return;

    void start(remoteMic);
  }, [micPrepared, remoteMic?.sessionId, remoteMic?.role, micState, micPhase]);

  useEffect(() => {
    if (!remoteMic || micState !== "streaming") return;

    let disposed = false;
    let checking = false;
    let lastReadinessCheckAt = Date.now();
    const timerId = window.setInterval(() => {
      if (!fixedRole || checking) return;
      checking = true;
      void fetchCurrentSession(fixedRole)
        .then(async (data) => {
          if (disposed || micStateRef.current !== "streaming") return;
          if (!data.active || data.active.endedAt) {
            await returnToWaitingForNextSession();
            remoteMicRef.current = null;
            initializedSessionRef.current = "";
            setRemoteMic(null);
            setServerLabel("PC待機中");
            return;
          }

          if (data.active.sessionId !== remoteMic.sessionId) {
            await returnToWaitingForNextSession();
            remoteMicRef.current = null;
            setRemoteMic(null);
            await loadActiveSession(fixedRole);
            setServerLabel("新しいセッションへ接続します");
            return;
          }

          setRemoteMic((current) => current?.sessionId === data.active?.sessionId
            ? { ...current, participantCode: data.active.participantCode, dialogueStartedAt: data.active.dialogueStartedAt }
            : current);
          if (Date.now() - lastReadinessCheckAt >= HEARTBEAT_MS && !reconnectInFlightRef.current && micPhaseRef.current !== "error") {
            lastReadinessCheckAt = Date.now();
            await restoreTransportReadiness();
          }
        })
        .catch(() => {
          if (disposed || micStateRef.current !== "streaming") return;
          setConnectionReadyValue(false);
          setConnectionLabel("PCの接続を確認中");
          setServerLabel("PCとの通信が不安定です");
        }).finally(() => { checking = false; });
    }, ACTIVE_SESSION_POLL_MS);

    return () => {
      disposed = true;
      window.clearInterval(timerId);
    };
  }, [fixedRole, remoteMic?.sessionId, micState]);

  useEffect(() => {
    if (!remoteMic?.sessionId) return;

    const source = new EventSource(
      `/api/ai/speech-state/stream?sessionId=${encodeURIComponent(remoteMic.sessionId)}`,
    );
    source.onmessage = (event) => {
      try {
        handleAiSpeechStateEvent(JSON.parse(event.data) as RemoteMicRealtimeEvent);
      } catch {}
    };
    source.onerror = () => {
      console.warn("[remote-mic ai speech stream disconnected]", {
        sessionId: remoteMic.sessionId,
        role: remoteMic.role,
      });
    };

    return () => {
      source.close();
    };
  }, [remoteMic?.sessionId, remoteMic?.role]);

  useEffect(() => {
    if (!remoteMic?.sessionId || micState !== "streaming") return;

    let stopped = false;
    let polling = false;
    async function pollAiSpeechState() {
      const current = remoteMicRef.current;
      if (!current || stopped || polling || micStateRef.current !== "streaming") return;
      polling = true;

      const data = await fetchAiSpeechState(current.sessionId).catch((error) => {
        console.warn("[remote-mic ai speech poll failed]", {
          sessionId: current.sessionId,
          role: current.role,
          error,
        });
        return null;
      });
      polling = false;
      if (stopped || remoteMicRef.current?.sessionId !== current.sessionId) return;
      const state = data?.state;
      const revision =
        typeof state?.revision === "number" && Number.isFinite(state.revision)
          ? state.revision
          : null;
      if (!state || revision === null || revision <= latestAiSpeechRevisionRef.current) {
        return;
      }

      handleAiSpeechStateEvent({
        type: "ai_speech_snapshot",
        sessionId: current.sessionId,
        active: Boolean(state.active),
        playbackId: state.playbackId ?? null,
        activePlaybackId: state.active ? state.playbackId ?? null : null,
        contentType: state.contentType ?? null,
        revision,
        startedAt: state.startedAt ?? null,
        expectedEndAt: state.expectedEndAt ?? null,
        endedAt: state.endedAt ?? null,
        releaseAfter: state.releaseAfter ?? null,
        speechPhase: state.active
          ? "playing"
          : state.releaseAfter && Date.now() <= new Date(state.releaseAfter).getTime()
            ? "echo-guard"
            : "idle",
        timestamp: new Date().toISOString(),
      });
    }

    void pollAiSpeechState();
    const timerId = window.setInterval(
      () => void pollAiSpeechState(),
      AI_SPEECH_STATE_POLL_MS,
    );

    return () => {
      stopped = true;
      window.clearInterval(timerId);
    };
  }, [remoteMic?.sessionId, micState]);

  function setConnectionReadyValue(ready: boolean) {
    connectionReadyRef.current = ready;
    setConnectionReady(ready);
  }

  function setMicStateValue(nextState: MicState) {
    micStateRef.current = nextState;
    setMicState(nextState);
  }

  function beginConnectionAttempt() {
    clearStopNotificationTimer();
    connectionAttemptRef.current?.abort();
    const controller = new AbortController();
    connectionAttemptRef.current = controller;
    fullyStoppedRef.current = false;
    manuallyStoppedRef.current = false;
    sessionEndedRef.current = false;
    setConnectionReadyValue(false);
    return controller;
  }

  function ownsAttempt(controller: AbortController) {
    return connectionAttemptRef.current === controller;
  }

  function assertCurrentAttempt(controller: AbortController, target?: RemoteMicSession) {
    assertMicAttemptActive(controller.signal);
    if (!ownsAttempt(controller) || (target && (
      remoteMicRef.current?.sessionId !== target.sessionId || remoteMicRef.current.role !== target.role
    ))) throw new DOMException("接続を中止しました。", "AbortError");
  }

  function cancelConnectionAttempt() {
    connectionAttemptRef.current?.abort();
    connectionAttemptRef.current = null;
    startInFlightRef.current = false;
    setConnectionReadyValue(false);
    setConnectionStage("idle");
  }

  function setMicPhaseValue(nextPhase: MicPhase) {
    micPhaseRef.current = nextPhase;
    setMicPhase(nextPhase);
  }

  function clearReconnectTimers() {
    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }

  function clearAiSpeechReleaseTimer() {
    if (aiSpeechReleaseTimerRef.current !== null) {
      window.clearTimeout(aiSpeechReleaseTimerRef.current);
      aiSpeechReleaseTimerRef.current = null;
    }
  }

  function isAiSpeechBlockingCapture() {
    return captureBlockedRef.current;
  }

  function handleAiSpeechStateEvent(event: RemoteMicRealtimeEvent) {
    if (
      event.type !== "ai_speech_snapshot" &&
      event.type !== "ai_speech_started" &&
      event.type !== "ai_speech_ended"
    ) {
      return;
    }

    const current = remoteMicRef.current;
    if (!current || event.sessionId !== current.sessionId || event.sessionEnded) {
      return;
    }
    if (event.revision < latestAiSpeechRevisionRef.current) {
      return;
    }
    latestAiSpeechRevisionRef.current = event.revision;

    if (event.active) {
      void suppressCaptureForAiSpeech(event);
      return;
    }

    releaseCaptureAfterAiSpeech(event);
  }

  async function suppressCaptureForAiSpeech(
    event: Extract<
      RemoteMicRealtimeEvent,
      { type: "ai_speech_snapshot" | "ai_speech_started" | "ai_speech_ended" }
    >,
  ) {
    if (!event.playbackId) return;
    const generation = connectionGenerationRef.current;
    const isCurrentConnection = () =>
      generation === connectionGenerationRef.current &&
      remoteMicRef.current?.sessionId === event.sessionId &&
      latestAiSpeechRevisionRef.current === event.revision &&
      !manuallyStoppedRef.current && !fullyStoppedRef.current && !sessionEndedRef.current;
    const isCurrentSuppression = () => isCurrentConnection() && activeAiSpeechPlaybackIdRef.current === event.playbackId;
    if (!isCurrentConnection()) return;
    clearAiSpeechReleaseTimer();
    activeAiSpeechPlaybackIdRef.current = event.playbackId;
    captureBlockedRef.current = true;
    const gainSuppressed = await setCaptureGain(0, isCurrentSuppression);
    if (!isCurrentSuppression()) return;
    if (!gainSuppressed) {
      console.warn("[remote-mic ai speech suppress failed]", {
        sessionId: event.sessionId,
        role: fixedRoleRef.current,
        playbackId: event.playbackId,
        revision: event.revision,
      });
      const current = remoteMicRef.current;
      if (current) {
        await updateFixedMicState(
          {
            muted: true,
            realtimeConnected: true,
            captureState: "error",
          },
          current,
        ).catch(() => undefined);
      }
      return;
    }
    if (micPhaseRef.current === "error") return;
    setAiSpeechLabel("AI読み上げ中・認識一時停止");
    if (micStateRef.current === "streaming" || micStateRef.current === "requesting") {
      setMicPhaseValue("suppressed");
      setServerLabel("AI音声中のため一時ミュート");
    }
    const current = remoteMicRef.current;
    if (current) {
      await updateFixedMicState(
        {
          muted: true,
          realtimeConnected: true,
          captureState: "suppressed",
        },
        current,
      ).catch((error) => {
        console.warn("[remote-mic fixed mute notification failed]", {
          sessionId: current.sessionId,
          role: current.role,
          muted: true,
          error,
        });
      });
    }
  }

  function releaseCaptureAfterAiSpeech(
    event: Extract<
      RemoteMicRealtimeEvent,
      { type: "ai_speech_snapshot" | "ai_speech_started" | "ai_speech_ended" }
    >,
    retryDelayMs = 0,
  ) {
    const playbackId = event.playbackId ?? activeAiSpeechPlaybackIdRef.current;
    if (!playbackId) return;
    if (
      activeAiSpeechPlaybackIdRef.current &&
      activeAiSpeechPlaybackIdRef.current !== playbackId
    ) {
      return;
    }
    const generation = connectionGenerationRef.current;
    const isCurrentRelease = () =>
      event.revision === latestAiSpeechRevisionRef.current &&
      generation === connectionGenerationRef.current &&
      remoteMicRef.current?.sessionId === event.sessionId &&
      (!activeAiSpeechPlaybackIdRef.current || activeAiSpeechPlaybackIdRef.current === playbackId) &&
      !manuallyStoppedRef.current && !fullyStoppedRef.current && !sessionEndedRef.current;
    if (!isCurrentRelease()) return;
    clearAiSpeechReleaseTimer();
    const releaseAfter = event.releaseAfter ?? null;
    const releaseAt = releaseAfter ? new Date(releaseAfter).getTime() : Date.now();
    const delayMs = Number.isFinite(releaseAt)
      ? Math.max(retryDelayMs, releaseAt - Date.now())
      : retryDelayMs;

    if (delayMs > 0 && micStateRef.current === "streaming") {
      setMicPhaseValue("resuming");
      setAiSpeechLabel("残響待機中");
    }

    aiSpeechReleaseTimerRef.current = window.setTimeout(() => {
      void (async () => {
        aiSpeechReleaseTimerRef.current = null;
        if (!isCurrentRelease()) return;
        const currentState = await fetchAiSpeechState(event.sessionId).catch((error) => {
          console.warn("[remote-mic ai speech state refresh failed]", {
            sessionId: event.sessionId,
            role: fixedRoleRef.current,
            playbackId,
            revision: event.revision,
            error,
          });
          return null;
        });
        // A newer playback, stop, or session switch may arrive while the request is in flight.
        if (!isCurrentRelease()) return;
        if (!currentState?.state) {
          releaseCaptureAfterAiSpeech(event, AI_SPEECH_STATE_POLL_MS);
          return;
        }
        if (
          currentState.state.active ||
          currentState.state.playbackId !== playbackId ||
          (typeof currentState.state.revision === "number" &&
            currentState.state.revision !== event.revision)
        ) {
          return;
        }

        if (micPhaseRef.current === "error") return;
        const gainRestored = await setCaptureGain(1, isCurrentRelease);
        if (!isCurrentRelease()) return;
        if (!gainRestored) {
          console.warn("[remote-mic ai speech resume failed]", {
            sessionId: event.sessionId,
            role: fixedRoleRef.current,
            playbackId,
            revision: event.revision,
          });
          const current = remoteMicRef.current;
          if (current) {
            await updateFixedMicState(
              {
                muted: true,
                realtimeConnected: true,
                captureState: "error",
              },
              current,
            ).catch(() => undefined);
          }
          return;
        }
        captureBlockedRef.current = false;
        activeAiSpeechPlaybackIdRef.current = null;
        setAiSpeechLabel("通常受付");
        if (gainRestored && micStateRef.current === "streaming") {
          setMicPhaseValue("listening");
          setServerLabel("文字起こし中");
        }
        const current = remoteMicRef.current;
        if (current) {
          await updateFixedMicState(
            {
              muted: false,
              realtimeConnected: true,
              captureState: "listening",
            },
            current,
          ).catch((error) => {
            console.warn("[remote-mic fixed mute notification failed]", {
              sessionId: current.sessionId,
              role: current.role,
              muted: false,
              error,
            });
          });
        }
      })();
    }, delayMs);
  }

  async function setCaptureGain(value: 0 | 1, canApply: () => boolean = () => true) {
    const context = audioContextRef.current;
    const gain = captureGainNodeRef.current;
    if (!context || !gain) {
      if (recordingActiveRef.current || startInFlightRef.current) {
        setMicPhaseValue("error");
        setConnectionLabel("音声経路エラー");
        setError("マイクの音声経路を制御できませんでした。マイクを停止して再開してください。");
      }
      return false;
    }
    if (context.state === "closed") {
      return false;
    }
    if (context.state === "suspended") {
      await context.resume().catch(() => undefined);
      const resumedState = audioContextRef.current?.state;
      if (resumedState !== "running") return false;
    }

    // AudioContext.resume() can yield to a newer mute or stop event.
    if (!canApply()) return false;
    const drain = transcriptDrainRef.current;
    const effectiveValue = drain && drain.sessionId === remoteMicRef.current?.sessionId ? 0 : value;
    localCaptureRef.current?.setPaused(effectiveValue === 0);
    gain.gain.setValueAtTime(effectiveValue, context.currentTime);
    return true;
  }

  function hasPendingTranscriptions(sessionId: string) {
    return Boolean(localQueueRef.current?.hasPending(sessionId)) ||
      Array.from(pendingFinalByTranscriptRef.current.values()).some((job) => job.session.sessionId === sessionId);
  }

  function syncTranscriptDrain(target: RemoteMicSession): Promise<void> {
    if (drainCheckRef.current?.sessionId === target.sessionId) return drainCheckRef.current.promise;
    const promise = checkTranscriptDrain(target).finally(() => {
      if (drainCheckRef.current?.promise === promise) drainCheckRef.current = null;
    });
    drainCheckRef.current = { sessionId: target.sessionId, promise };
    return promise;
  }

  async function checkTranscriptDrain(target: RemoteMicSession) {
    const { sessionId, role } = target;
    const drain = await readTranscriptDrain(sessionId);
    if (remoteMicRef.current?.sessionId !== sessionId || remoteMicRef.current.role !== role) return;

    if (drain) {
      let currentDrain = transcriptDrainRef.current;
      if (currentDrain?.requestId !== drain.requestId) {
        currentDrain = { sessionId, requestId: drain.requestId, acknowledged: false };
        transcriptDrainRef.current = currentDrain;
        setCaptureDraining(true);
        // Pausing flushes any speech still buffered by the audio processor into the upload queue.
        localCaptureRef.current?.setPaused(true);
        localQueueRef.current?.resume();
        retryExhaustedFinalTranscripts(sessionId);
      }
      if (!currentDrain.acknowledged && !hasPendingTranscriptions(sessionId)) {
        currentDrain.acknowledged = await acknowledgeTranscriptDrain(sessionId, drain.requestId, role);
      }
    } else if (transcriptDrainRef.current?.sessionId === sessionId) {
      transcriptDrainRef.current = null;
      setCaptureDraining(false);
      if (micStateRef.current === "streaming" && micPhaseRef.current === "listening" && !isAiSpeechBlockingCapture()) {
        await setCaptureGain(1);
      }
    }

    if (stoppedWithPendingRef.current === sessionId && micStateRef.current === "idle" && !hasPendingTranscriptions(sessionId)) {
      await updateFixedMicState({ muted: true, realtimeConnected: false, captureState: "idle" }, target);
      stoppedWithPendingRef.current = null;
    }
  }

  async function reconnectLocalCapture(reason: ReconnectReason) {
    if (!shouldAttemptReconnect()) return;
    if (reconnectInFlightRef.current) return;

    const targetRemoteMic = remoteMicRef.current;
    if (!targetRemoteMic) return;

    setConnectionReadyValue(false);
    reconnectInFlightRef.current = true;
    const attempt = reconnectAttemptRef.current + 1;
    reconnectAttemptRef.current = attempt;
    const previousStreamId = streamIdRef.current;

    if (attempt > RECONNECT_BACKOFF_MS.length) {
      reconnectInFlightRef.current = false;
      recordingActiveRef.current = false;
      connectionGenerationRef.current += 1;
      void closeLocalTransport(false);
      setMicStateValue("idle");
      setConnectionStage("idle");
      setMicPhaseValue("error");
      setConnectionLabel("手動確認が必要です");
      setError("PCとの接続を復旧できませんでした。スマートフォンの通信状態を確認してください。");
      void updateFixedMicState(
        {
          muted: true,
          realtimeConnected: false,
          captureState: "error",
          reconnectAttempt: attempt - 1,
          reconnectReason: reason,
        },
        targetRemoteMic,
      ).catch(() => undefined);
      void publishRemoteMicRealtimeEvent({
        type: "mic.reconnect_failed",
        sessionId: targetRemoteMic.sessionId,
        role: targetRemoteMic.role,
        attempts: attempt - 1,
        reason,
      }).catch(() => undefined);
      return;
    }

    setMicPhaseValue("reconnecting");
    setConnectionLabel(`再接続中 (${attempt}/5)`);
    void updateFixedMicState(
      {
        realtimeConnected: false,
        captureState: "reconnecting",
        reconnectAttempt: attempt,
        reconnectReason: reason,
      },
      targetRemoteMic,
    ).catch(() => undefined);
    void publishRemoteMicRealtimeEvent({
      type: "mic.reconnecting",
      sessionId: targetRemoteMic.sessionId,
      role: targetRemoteMic.role,
      previousStreamId,
      attempt,
      reason,
    }).catch(() => undefined);
    clearTranscriptState();

    const delayMs = getReconnectDelayMs(attempt);
    reconnectTimerRef.current = window.setTimeout(() => {
      reconnectTimerRef.current = null;
      void runReconnect(targetRemoteMic, reason);
    }, delayMs);
  }

  async function runReconnect(targetRemoteMic: RemoteMicSession, reason: ReconnectReason) {
    if (!shouldAttemptReconnect()) return;
    const controller = beginConnectionAttempt();
    try {
      connectionGenerationRef.current += 1;
      await closeLocalTransport(false);
      assertCurrentAttempt(controller);
      await openLocalConnection(targetRemoteMic, { reconnecting: true, reuseLiveStream: true }, controller);
      const phase = await confirmConnectionReady(targetRemoteMic, controller);
      void publishRemoteMicRealtimeEvent({
        type: "mic.reconnected", sessionId: targetRemoteMic.sessionId, role: targetRemoteMic.role,
        streamId: streamIdRef.current, captureState: phase,
      }).catch(() => undefined);
    } catch (error) {
      if (!ownsAttempt(controller)) return;
      setConnectionReadyValue(false);
      connectionGenerationRef.current += 1;
      await closeLocalTransport(false);
      if (!ownsAttempt(controller)) return;
      reconnectInFlightRef.current = false;
      if (isPermissionError(error)) {
        setPermissionLabel("拒否");
        setMicPhaseValue("error");
        setConnectionLabel("権限確認が必要です");
        setError(error instanceof Error ? error.message : "マイク権限を確認してください。");
        void updateFixedMicState({ muted: true, realtimeConnected: false, captureState: "error" }, targetRemoteMic).catch(() => undefined);
        return;
      }
      void reconnectLocalCapture(reason);
      return;
    }
    if (ownsAttempt(controller)) reconnectInFlightRef.current = false;
  }

  function shouldAttemptReconnect() {
    return Boolean(
      remoteMicRef.current &&
        !fullyStoppedRef.current &&
        !manuallyStoppedRef.current &&
        !sessionEndedRef.current &&
        (recordingActiveRef.current || micPhaseRef.current === "reconnecting"),
    );
  }

  function isCurrentConnection(generation: number, streamId: string) {
    return (
      connectionGenerationRef.current === generation &&
      streamIdRef.current === streamId &&
      !fullyStoppedRef.current
    );
  }

  function getReconnectDelayMs(attempt: number) {
    const baseDelay = RECONNECT_BACKOFF_MS[Math.min(attempt - 1, RECONNECT_BACKOFF_MS.length - 1)];
    return Math.round(baseDelay * (0.8 + Math.random() * 0.4));
  }

  async function closeLocalTransport(stopTracks: boolean) {
    localCaptureRef.current?.close();
    localCaptureRef.current = null;
    if (stopTracks) await closeAudioCapture();
  }

  function isLocalTransportReady() {
    return Boolean(localCaptureRef.current?.ready && audioContextRef.current?.state === "running" &&
      outgoingTrackRef.current?.readyState === "live");
  }

  function clearTranscriptState(transcriptId?: string) {
    if (transcriptId) {
      clearPartialBroadcastTimer(transcriptId);
      partialTextByTranscriptRef.current.delete(transcriptId);
      speechStartedAtByTranscriptRef.current.delete(transcriptId);
      firstDeltaAtByTranscriptRef.current.delete(transcriptId);
      lastTranscriptActivityAtByTranscriptRef.current.delete(transcriptId);
      streamIdByTranscriptRef.current.delete(transcriptId);
      captureEpochByTranscriptRef.current.delete(transcriptId);
      blockedAtCaptureByTranscriptRef.current.delete(transcriptId);
      aiPlaybackIdAtCaptureByTranscriptRef.current.delete(transcriptId);
      revisionByTranscriptRef.current.delete(transcriptId);
      lastBroadcastByTranscriptRef.current.delete(transcriptId);
      return;
    }

    for (const timerId of partialBroadcastTimersRef.current.values()) {
      window.clearTimeout(timerId);
    }
    partialBroadcastTimersRef.current.clear();
    partialTextByTranscriptRef.current.clear();
    speechStartedAtByTranscriptRef.current.clear();
    firstDeltaAtByTranscriptRef.current.clear();
    lastTranscriptActivityAtByTranscriptRef.current.clear();
    streamIdByTranscriptRef.current.clear();
    captureEpochByTranscriptRef.current.clear();
    blockedAtCaptureByTranscriptRef.current.clear();
    aiPlaybackIdAtCaptureByTranscriptRef.current.clear();
    revisionByTranscriptRef.current.clear();
    lastBroadcastByTranscriptRef.current.clear();
  }

  async function loadActiveSession(
    role: RemoteMicRole | null,
    options: { quiet?: boolean } = {},
  ): Promise<RemoteMicSession | null> {
    if (!role) {
      setServerLabel("役割未設定");
      setError("/mic/elder または /mic/caregiver で開いてください。");
      return null;
    }

    if (sessionLookupInFlightRef.current) return null;
    sessionLookupInFlightRef.current = true;
    const lookup = ++sessionLookupRef.current;
    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), SESSION_CHECK_TIMEOUT_MS);

    try {
      const data = await fetchCurrentSession(role, controller.signal);
      if (lookup !== sessionLookupRef.current) return null;
      if (!data.active) {
        if (remoteMicRef.current) await returnToWaitingForNextSession();
        remoteMicRef.current = null;
        initializedSessionRef.current = "";
        setRemoteMic(null);
        setServerLabel("PC待機中");
        return null;
      }

      const nextRemoteMic = {
        sessionId: data.active.sessionId,
        participantCode: data.active.participantCode,
        dialogueStartedAt: data.active.dialogueStartedAt,
        role: data.role,
      };
      if (remoteMicRef.current && (remoteMicRef.current.sessionId !== nextRemoteMic.sessionId || remoteMicRef.current.role !== role)) {
        await returnToWaitingForNextSession();
      }
      if (lookup !== sessionLookupRef.current) return null;
      remoteMicRef.current = nextRemoteMic;
      const sessionKey = `${nextRemoteMic.sessionId}:${role}`;
      if (initializedSessionRef.current !== sessionKey) {
        await updateFixedMicState({ muted: true, realtimeConnected: false, captureState: "idle" }, nextRemoteMic);
        if (lookup !== sessionLookupRef.current) return null;
        initializedSessionRef.current = sessionKey;
      }
      setRemoteMic(nextRemoteMic);
      if (!options.quiet && micPhaseRef.current !== "error") setError("");
      setServerLabel(fullyStoppedRef.current || manuallyStoppedRef.current ? "停止中" : "接続準備完了");
      return nextRemoteMic;
    } catch (loadError) {
      if (lookup !== sessionLookupRef.current) return null;
      setServerLabel("未接続");
      if (!options.quiet) {
        setError(
          loadError instanceof DOMException && loadError.name === "AbortError"
            ? "サーバー確認がタイムアウトしました。PC側で /session を開いてください。"
            : loadError instanceof Error
              ? loadError.message
              : "現在の対話セッションを確認できませんでした。",
        );
      }
      return null;
    } finally {
      window.clearTimeout(timeoutId);
      sessionLookupInFlightRef.current = false;
    }
  }

  async function openLocalConnection(
    targetRemoteMic: RemoteMicSession,
    options: { reconnecting: boolean; reuseLiveStream: boolean },
    controller: AbortController,
  ) {
    const stream = await getOrCreateMediaStream(options.reuseLiveStream, controller.signal);
    assertCurrentAttempt(controller, targetRemoteMic);
    const outgoingStream = await getOrCreateOutgoingAudioStream(stream, controller.signal);
    assertCurrentAttempt(controller, targetRemoteMic);
    if (!await setCaptureGain(0)) throw new Error("マイクの音声経路を準備できませんでした。");
    setConnectionStage("audio");
    const timeout = window.setTimeout(() => controller.abort(), LOCAL_CONNECT_TIMEOUT_MS);
    try {
      const local = await createLocalSession(targetRemoteMic, controller.signal);
      assertCurrentAttempt(controller, targetRemoteMic);
      localModelRef.current = local.model;
      const streamId = `${targetRemoteMic.role}:${Date.now()}:${createMicId()}`;
      const generation = ++connectionGenerationRef.current;
      streamIdRef.current = streamId;
      const captureEpoch = ++captureEpochRef.current;
      if (!levelStopRef.current) levelStopRef.current = startLevelMeter(stream, setLevel);

      if (!localQueueRef.current) {
        localQueueRef.current = new LocalTranscriptionQueue({
          onPending: setPendingAudioCount,
          onError: (message) => {
            setError(message);
            setConnectionReadyValue(false);
            localCaptureRef.current?.setPaused(true);
            setMicPhaseValue("error");
            setConnectionLabel("文字起こしを確認してください");
            void updateFixedMicState({ muted: true, realtimeConnected: false, captureState: "error" }).catch(() => undefined);
          },
          onDiscard: (job) => {
            discardLiveTranscript({ ...targetRemoteMic, sessionId: job.sessionId, role: job.role }, { ...job, reason: "local_transcription_rejected" });
            clearTranscriptState(job.transcriptId);
          },
          onResult: acceptLocalTranscript,
        });
      }
      localQueueRef.current.resume();
      localCaptureRef.current = new LocalAudioCapture(audioContextRef.current!, outgoingStream, {
        onStart: (id, startedAt) => {
          if (!isCurrentConnection(generation, streamId)) return;
          ensureTranscriptCaptureMetadata(id, streamId, captureEpoch);
          speechStartedAtByTranscriptRef.current.set(id, startedAt);
          partialTextByTranscriptRef.current.set(id, "…");
          const firstPartialAt = new Date().toISOString();
          firstDeltaAtByTranscriptRef.current.set(id, Date.now());
          broadcastPartialTranscript(targetRemoteMic, id, "…", firstPartialAt);
        },
        onDiscard: (id) => {
          discardLiveTranscript(targetRemoteMic, { streamId, transcriptId: id, reason: "short_noise" });
          clearTranscriptState(id);
        },
        onSegment: (segment) => {
          const audio = new Blob([encodePcmWav(segment.samples, segment.sampleRate)], { type: "audio/wav" });
          localQueueRef.current?.enqueue({ sessionId: targetRemoteMic.sessionId, role: targetRemoteMic.role, streamId,
            transcriptId: segment.transcriptId, captureEpoch, audio,
            startedAt: new Date(segment.startedAt).toISOString(), endedAt: new Date(segment.endedAt).toISOString() });
        },
      });
    } finally { window.clearTimeout(timeout); }
  }

  async function getOrCreateMediaStream(reuseLiveStream: boolean, signal: AbortSignal) {
    assertMicAttemptActive(signal);
    const existing = originalMicStreamRef.current;
    const existingTracks = existing?.getAudioTracks() ?? [];
    if (
      reuseLiveStream &&
      existing &&
      existingTracks.length > 0 &&
      existingTracks.every((track) => track.readyState === "live")
    ) {
      return existing;
    }

    await closeAudioCapture();

    assertMicAttemptActive(signal);
    setConnectionStage("permission");
    const stream = await acquireMicStream(() => navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: false,
    }), signal);
    assertMicAttemptActive(signal);
    originalMicStreamRef.current = stream;
    setPermissionLabel("許可済み");
    return stream;
  }

  async function getOrCreateOutgoingAudioStream(micStream: MediaStream, signal: AbortSignal) {
    assertMicAttemptActive(signal);
    const existingDestination = destinationNodeRef.current;
    const existingTrack = outgoingTrackRef.current;
    const existingContext = audioContextRef.current;
    if (
      existingDestination &&
      existingTrack?.readyState === "live" &&
      existingContext?.state !== "closed"
    ) {
      if (existingContext.state === "suspended") {
        await existingContext.resume().catch(() => undefined);
      }
      assertMicAttemptActive(signal);
      if (existingContext?.state !== "running") throw new Error("音声入力を開始できません。もう一度マイクを接続してください。");
      return existingDestination.stream;
    }

    await closeAudioGraph();
    assertMicAttemptActive(signal);

    const AudioContextClass = getAudioContextClass();
    if (!AudioContextClass) {
      throw new Error("Web Audio API is not available in this browser");
    }

    const audioContext = new AudioContextClass();
    if (audioContext.state === "suspended") {
      await audioContext.resume().catch(() => undefined);
    }

    if (signal.aborted || audioContext.state !== "running") {
      await audioContext.close().catch(() => undefined);
      assertMicAttemptActive(signal);
      throw new Error("音声入力を開始できません。もう一度マイクを接続してください。");
    }
    const sourceNode = audioContext.createMediaStreamSource(micStream);
    const gainNode = audioContext.createGain();
    const destinationNode = audioContext.createMediaStreamDestination();
    gainNode.gain.setValueAtTime(0, audioContext.currentTime);
    sourceNode.connect(gainNode);
    gainNode.connect(destinationNode);

    const outgoingTrack = destinationNode.stream.getAudioTracks()[0] ?? null;
    if (!outgoingTrack) {
      sourceNode.disconnect();
      gainNode.disconnect();
      audioContext.close().catch(() => undefined);
      throw new Error("送信用のマイク音声trackを作成できませんでした。");
    }

    audioContextRef.current = audioContext;
    sourceNodeRef.current = sourceNode;
    captureGainNodeRef.current = gainNode;
    destinationNodeRef.current = destinationNode;
    outgoingTrackRef.current = outgoingTrack;

    return destinationNode.stream;
  }

  async function closeAudioCapture() {
    levelStopRef.current?.();
    levelStopRef.current = null;
    const stream = originalMicStreamRef.current;
    originalMicStreamRef.current = null;
    stream?.getTracks().forEach((track) => {
      track.onended = null;
      track.stop();
    });
    await closeAudioGraph();
  }

  async function closeAudioGraph() {
    outgoingTrackRef.current?.stop();
    outgoingTrackRef.current = null;
    try {
      sourceNodeRef.current?.disconnect();
    } catch {}
    try {
      captureGainNodeRef.current?.disconnect();
    } catch {}
    try {
      destinationNodeRef.current?.disconnect();
    } catch {}
    sourceNodeRef.current = null;
    captureGainNodeRef.current = null;
    destinationNodeRef.current = null;
    const context = audioContextRef.current;
    audioContextRef.current = null;
    await context?.close().catch(() => undefined);
  }

  async function confirmConnectionReady(target: RemoteMicSession, controller: AbortController) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      assertCurrentAttempt(controller, target);
      const stream = originalMicStreamRef.current;
      if (!isLocalTransportReady() ||
          !stream?.getAudioTracks().some((track) => track.readyState === "live")) {
        throw new Error("音声接続が切れました。接続し直してください。");
      }
      const blocked = captureBlockedRef.current;
      const phase = blocked ? "suppressed" : "listening";
      setConnectionStage("pc");
      await updateFixedMicState({
        muted: blocked,
        realtimeConnected: true,
        captureState: phase,
        reconnectAttempt: null,
        reconnectReason: null,
      }, target);
      assertCurrentAttempt(controller, target);
      await drainCheckRef.current?.promise.catch(() => undefined);
      assertCurrentAttempt(controller, target);
      await syncTranscriptDrain(target);
      assertCurrentAttempt(controller, target);
      if (!await setCaptureGain(captureBlockedRef.current ? 0 : 1)) {
        throw new Error("マイクの音声入力を開始できませんでした。");
      }
      assertCurrentAttempt(controller, target);
      if (!isLocalTransportReady() ||
          !stream.getAudioTracks().some((track) => track.readyState === "live") ||
          outgoingTrackRef.current?.readyState !== "live" || audioContextRef.current?.state !== "running") {
        throw new Error("音声接続が切れました。接続し直してください。");
      }
      if (blocked !== captureBlockedRef.current) continue;

      recordingActiveRef.current = true;
      reconnectAttemptRef.current = 0;
      setPermissionLabel("許可済み");
      setConnectionLabel("接続済み");
      setConnectionReadyValue(true);
      setConnectionStage("idle");
      setMicPhaseValue(phase);
      setMicStateValue("streaming");
      setError("");
      setServerLabel(blocked ? "AI音声中のため一時ミュート" : "文字起こし中");
      return phase;
    }
    throw new Error("マイクの一時停止状態を確認できませんでした。接続し直してください。");
  }

  async function restoreTransportReadiness() {
    const current = remoteMicRef.current;
    const controller = connectionAttemptRef.current;
    if (!current || !controller || micPhaseRef.current === "error") return;
    if (!isLocalTransportReady()) { void reconnectLocalCapture("audio_capture_unavailable"); return; }
    try {
      await createLocalSession(current, controller.signal);
      assertCurrentAttempt(controller, current);
      await confirmConnectionReady(current, controller);
    } catch {
      if (ownsAttempt(controller) && !controller.signal.aborted) void reconnectLocalCapture("local_service_unavailable");
    }
  }

  async function start(targetRemoteMic = remoteMicRef.current) {
    if (!targetRemoteMic || startInFlightRef.current || recordingActiveRef.current || micStateRef.current !== "idle") return;
    const controller = beginConnectionAttempt();
    startInFlightRef.current = true;
    setError("");
    setConnectionStage(micPreparedRef.current ? "audio" : "permission");
    setConnectionLabel("接続中");
    setMicStateValue("requesting");
    setMicPhaseValue("connecting");

    try {
      if (!window.isSecureContext) {
        throw new Error("スマホマイクは https:// で始まる接続先から開いてください。");
      }
      if (!navigator.mediaDevices?.getUserMedia || !getAudioContextClass()) {
        throw new Error("このブラウザでは音声接続を利用できません。ChromeまたはSafariで開いてください。");
      }
      await openLocalConnection(targetRemoteMic, {
        reconnecting: false,
        reuseLiveStream: micPreparedRef.current,
      }, controller);
      await confirmConnectionReady(targetRemoteMic, controller);
    } catch (error) {
      if (!ownsAttempt(controller)) return;
      setConnectionReadyValue(false);
      setError(error instanceof Error ? error.message : "マイクを接続できませんでした。");
      if (isPermissionError(error)) setPermissionLabel("拒否");
      await stopLocalConnection();
      if (!ownsAttempt(controller)) return;
      micPreparedRef.current = false;
      setMicPrepared(false);
      setConnectionStage("idle");
      setMicStateValue("idle");
      setMicPhaseValue("error");
      setConnectionLabel("未接続");
      await updateFixedMicState({ muted: true, realtimeConnected: false, captureState: "error" }, targetRemoteMic).catch(() => undefined);
    } finally {
      if (ownsAttempt(controller)) startInFlightRef.current = false;
    }
  }

  function acceptLocalTranscript(job: LocalTranscriptionJob, result: LocalTranscriptionResult) {
    const session: RemoteMicSession = { sessionId: job.sessionId, role: job.role, participantCode: null, dialogueStartedAt: null };
    if (!result.text.trim()) {
      discardLiveTranscript(session, { ...job, reason: "empty_text" });
      clearTranscriptState(job.transcriptId);
      return;
    }
    const finalizedAt = new Date().toISOString();
    const firstPartialAt = getFirstPartialAt(job.transcriptId);
    const key = createPendingFinalKey(job.streamId, job.transcriptId);
    pendingFinalByTranscriptRef.current.set(key, {
      session, model: result.model, streamId: job.streamId, transcriptId: job.transcriptId,
      captureEpoch: job.captureEpoch, text: result.text, startedAt: job.startedAt, endedAt: job.endedAt,
      finalizedAt, firstPartialAt, blockedAtCapture: false, aiPlaybackIdAtCapture: null, saveAttempts: 0,
    });
    setPendingFinalCount(pendingFinalByTranscriptRef.current.size);
    clearTranscriptState(job.transcriptId);
    void saveFinalTranscriptWithRetry(key, { finalizedAt, firstPartialAt });
  }

  function broadcastPartialTranscript(
    session: RemoteMicSession,
    transcriptId: string,
    text: string,
    firstPartialAt: string,
  ) {
    const revision = nextTranscriptRevision(transcriptId);
    const previous = lastBroadcastByTranscriptRef.current.get(transcriptId);
    if (previous?.revision === revision && previous.text === text) return;

    lastBroadcastByTranscriptRef.current.set(transcriptId, { revision, text });
    void publishRemoteMicRealtimeEvent({
      type: "transcript.partial",
      sessionId: session.sessionId,
      role: session.role,
      streamId: streamIdByTranscriptRef.current.get(transcriptId) ?? streamIdRef.current,
      transcriptId,
      revision,
      captureEpoch:
        captureEpochByTranscriptRef.current.get(transcriptId) ?? captureEpochRef.current,
      text,
      startedAt: getTranscriptStartedAt(transcriptId),
      firstPartialAt,
      model: localModelRef.current || undefined,
    }).catch((error) => {
      console.warn("[remote-mic live partial publish failed]", {
        sessionId: session.sessionId,
        role: session.role,
        transcriptId,
        error,
      });
    });
  }

  function broadcastFinalTranscript(
    session: RemoteMicSession,
    transcriptId: string,
    input: {
      streamId: string;
      captureEpoch: number;
      text: string;
      startedAt?: string;
      firstPartialAt?: string;
      finalizedAt: string;
      eventId?: string;
    },
  ) {
    clearPartialBroadcastTimer(transcriptId);
    const current = remoteMicRef.current;
    if (!input.text.trim() || current?.sessionId !== session.sessionId || current.role !== session.role) return;

    // Local segments have one waiting event (revision 1) and one final event.
    // Reconnect/stop may have cleared local counters before inference finishes.
    const revision = 2;
    lastBroadcastByTranscriptRef.current.set(transcriptId, {
      revision,
      text: input.text,
    });
    void publishRemoteMicRealtimeEvent({
      type: "transcript.final",
      sessionId: session.sessionId,
      role: session.role,
      streamId: input.streamId,
      transcriptId,
      revision,
      captureEpoch: input.captureEpoch,
      text: input.text,
      startedAt: input.startedAt,
      firstPartialAt: input.firstPartialAt,
      finalizedAt: input.finalizedAt,
      eventId: input.eventId,
      model: localModelRef.current || undefined,
    }).catch((error) => {
      console.warn("[remote-mic live final publish failed]", {
        sessionId: session.sessionId,
        role: session.role,
        transcriptId,
        error,
      });
    });
  }

  function discardLiveTranscript(
    session: RemoteMicSession,
    input: {
      streamId: string;
      transcriptId: string;
      reason: string;
    },
  ) {
    void publishRemoteMicRealtimeEvent({
      type: "transcript.discarded",
      sessionId: session.sessionId,
      role: session.role,
      streamId: input.streamId,
      transcriptId: input.transcriptId,
      reason: input.reason,
    }).catch((error) => {
      console.warn("[remote-mic live transcript discard publish failed]", {
        sessionId: session.sessionId,
        role: session.role,
        transcriptId: input.transcriptId,
        reason: input.reason,
        error,
      });
    });
  }

  function clearPartialBroadcastTimer(transcriptId: string) {
    const timerId = partialBroadcastTimersRef.current.get(transcriptId);
    if (timerId !== undefined) {
      window.clearTimeout(timerId);
      partialBroadcastTimersRef.current.delete(transcriptId);
    }
  }

  function nextTranscriptRevision(transcriptId: string) {
    const nextRevision = (revisionByTranscriptRef.current.get(transcriptId) ?? 0) + 1;
    revisionByTranscriptRef.current.set(transcriptId, nextRevision);
    return nextRevision;
  }

  function createPendingFinalKey(streamId: string, transcriptId: string) {
    return `${streamId}:${transcriptId}`;
  }

  function ensureTranscriptCaptureMetadata(
    transcriptId: string,
    streamId = streamIdRef.current,
    captureEpoch = captureEpochRef.current,
  ) {
    if (!streamIdByTranscriptRef.current.has(transcriptId)) {
      streamIdByTranscriptRef.current.set(transcriptId, streamId);
    }
    if (!captureEpochByTranscriptRef.current.has(transcriptId)) {
      captureEpochByTranscriptRef.current.set(transcriptId, captureEpoch);
    }
    if (!blockedAtCaptureByTranscriptRef.current.has(transcriptId)) {
      blockedAtCaptureByTranscriptRef.current.set(
        transcriptId,
        isAiSpeechBlockingCapture(),
      );
    }
    if (!aiPlaybackIdAtCaptureByTranscriptRef.current.has(transcriptId)) {
      aiPlaybackIdAtCaptureByTranscriptRef.current.set(
        transcriptId,
        null,
      );
    }
  }

  function isLiveTranscriptBroadcastAllowed(session: RemoteMicSession) {
    return !isAiSpeechBlockingCapture() && isRemoteMicSessionCurrent(session);
  }

  function isRemoteMicSessionCurrent(session: RemoteMicSession) {
    const current = remoteMicRef.current;
    return (
      !manuallyStoppedRef.current &&
      micStateRef.current === "streaming" &&
      current?.sessionId === session.sessionId &&
      current.role === session.role
    );
  }

  function discardLiveTranscripts(reason: string) {
    const current = remoteMicRef.current;
    if (!current || !streamIdRef.current) return;

    for (const transcriptId of partialTextByTranscriptRef.current.keys()) {
      void publishRemoteMicRealtimeEvent({
        type: "transcript.discarded",
        sessionId: current.sessionId,
        role: current.role,
        streamId: streamIdRef.current,
        transcriptId,
        reason,
      }).catch(() => undefined);
    }
  }

  function getTranscriptStartedAt(transcriptId: string) {
    const startedAt = speechStartedAtByTranscriptRef.current.get(transcriptId);
    return startedAt ? new Date(startedAt).toISOString() : undefined;
  }

  function getFirstPartialAt(transcriptId: string) {
    const firstPartialAt = firstDeltaAtByTranscriptRef.current.get(transcriptId);
    return firstPartialAt ? new Date(firstPartialAt).toISOString() : undefined;
  }

  function getTranscriptEndedAt(transcriptId: string) {
    const endedAt = lastTranscriptActivityAtByTranscriptRef.current.get(transcriptId);
    return endedAt ? new Date(endedAt).toISOString() : undefined;
  }

  async function muteMicrophone() {
    await stop();
  }

  async function prepareMicrophone() {
    if (micPreparedRef.current || startInFlightRef.current) return;
    const controller = beginConnectionAttempt();
    startInFlightRef.current = true;
    setError("");
    setPermissionLabel("確認中");
    setConnectionStage("permission");
    setConnectionLabel("待機準備中");
    setMicStateValue("requesting");
    setMicPhaseValue("connecting");
    try {
      if (!window.isSecureContext) {
        throw new Error("スマホマイクは https:// で始まる接続先から開いてください。");
      }
      if (!navigator.mediaDevices?.getUserMedia || !getAudioContextClass()) {
        throw new Error("このブラウザでは音声接続を利用できません。ChromeまたはSafariで開いてください。");
      }
      const stream = await getOrCreateMediaStream(false, controller.signal);
      assertCurrentAttempt(controller);
      await getOrCreateOutgoingAudioStream(stream, controller.signal);
      assertCurrentAttempt(controller);
      if (!await setCaptureGain(0)) throw new Error("マイクの音声経路を準備できませんでした。");
      assertCurrentAttempt(controller);
      levelStopRef.current = startLevelMeter(stream, setLevel);
      micPreparedRef.current = true;
      setMicPrepared(true);
      setPermissionLabel("許可済み");
      setConnectionLabel("待機中");
      setConnectionStage("idle");
      setServerLabel(remoteMicRef.current ? "接続準備完了" : "PC待機中");
      setMicPhaseValue("disconnected");
      setMicStateValue("idle");
    } catch (error) {
      if (!ownsAttempt(controller)) return;
      if (isPermissionError(error)) setPermissionLabel("拒否");
      setError(error instanceof Error ? error.message : "マイクを準備できませんでした。");
      await closeAudioCapture();
      if (!ownsAttempt(controller)) return;
      micPreparedRef.current = false;
      setMicPrepared(false);
      setConnectionStage("idle");
      setMicStateValue("idle");
      setMicPhaseValue("error");
      setConnectionLabel("未接続");
    } finally {
      if (ownsAttempt(controller)) startInFlightRef.current = false;
    }
  }

  async function retryMicrophone() {
    for (const pending of pendingFinalByTranscriptRef.current.values()) pending.saveAttempts = 0;
    localQueueRef.current?.resume();
    await stop();
    if (micStateRef.current === "idle") await prepareMicrophone();
  }

  async function returnToWaitingForNextSession() {
    cancelConnectionAttempt();
    recordingActiveRef.current = false;
    reconnectInFlightRef.current = false;
    sessionEndedRef.current = false;
    fullyStoppedRef.current = false;
    clearAiSpeechReleaseTimer();
    clearReconnectTimers();
    connectionGenerationRef.current += 1;
    discardLiveTranscripts("session_changed");
    flushPendingFinalTranscripts();
    clearTranscriptState();
    await closeLocalTransport(false);
    captureBlockedRef.current = false;
    activeAiSpeechPlaybackIdRef.current = null;
    setLevel(0);
    setMicStateValue("idle");
    setMicPhaseValue(micPreparedRef.current ? "disconnected" : "stopped");
    setConnectionLabel(micPreparedRef.current ? "待機中" : "未接続");
    setAiSpeechLabel("通常受付");
  }

  async function stop(notifyServer = true) {
    clearStopNotificationTimer();
    const target = remoteMicRef.current;
    cancelConnectionAttempt();
    setMicStateValue("stopping");
    manuallyStoppedRef.current = true;
    fullyStoppedRef.current = true;
    clearAiSpeechReleaseTimer();
    captureBlockedRef.current = false;
    await stopLocalConnection();
    setConnectionLabel("未接続");
    setLevel(0);
    setMicStateValue("idle");
    setMicPhaseValue("stopped");
    micPreparedRef.current = false;
    setMicPrepared(false);

    setServerLabel("停止中");
    if (notifyServer && target) {
      stoppedWithPendingRef.current = hasPendingTranscriptions(target.sessionId) ? target.sessionId : null;
      await notifyStoppedCapture(target, connectionGenerationRef.current);
      if (stoppedWithPendingRef.current) void syncTranscriptDrain(target).catch(() => undefined);
    }
  }

  function clearStopNotificationTimer() {
    if (stopNotificationTimerRef.current !== null) {
      window.clearTimeout(stopNotificationTimerRef.current);
      stopNotificationTimerRef.current = null;
    }
  }

  async function notifyStoppedCapture(target: RemoteMicSession, generation: number) {
    const isCurrentStop = () => fullyStoppedRef.current &&
      generation === connectionGenerationRef.current &&
      remoteMicRef.current?.sessionId === target.sessionId && remoteMicRef.current.role === target.role;
    if (!isCurrentStop()) return;
    try {
      await updateFixedMicState({
        muted: true,
        realtimeConnected: false,
        captureState: hasPendingTranscriptions(target.sessionId) ? "error" : "idle",
        reconnectAttempt: null,
        reconnectReason: null,
      }, target);
      if (isCurrentStop()) setServerLabel("停止中");
    } catch (error) {
      if (!isCurrentStop()) return;
      console.warn("[remote-mic stop notification failed]", { sessionId: target.sessionId, role: target.role, error });
      setServerLabel("停止済み・PCへの通知を再試行中");
      clearStopNotificationTimer();
      stopNotificationTimerRef.current = window.setTimeout(() => {
        stopNotificationTimerRef.current = null;
        void notifyStoppedCapture(target, generation);
      }, FINAL_SAVE_RETRY_MS);
    }
  }

  async function stopLocalConnection() {
    recordingActiveRef.current = false;
    reconnectInFlightRef.current = false;
    clearReconnectTimers();
    connectionGenerationRef.current += 1;
    flushPendingFinalTranscripts();
    clearTranscriptState();
    await closeLocalTransport(true);
  }

  async function updateFixedMicState(
    state: {
      muted?: boolean;
      realtimeConnected?: boolean;
      captureState?: RemoteMicCaptureState;
      reconnectAttempt?: number | null;
      reconnectReason?: string | null;
    },
    targetRemoteMic = remoteMicRef.current,
  ) {
    if (!targetRemoteMic) return;

    const generation = connectionGenerationRef.current;
    const write = micStateWritesRef.current.catch(() => undefined).then(async () => {
      if (state.realtimeConnected === true && (
        fullyStoppedRef.current || sessionEndedRef.current || generation !== connectionGenerationRef.current ||
        remoteMicRef.current?.sessionId !== targetRemoteMic.sessionId || remoteMicRef.current.role !== targetRemoteMic.role
      )) return;
      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), SESSION_CHECK_TIMEOUT_MS);
      try {
        const response = await fetch("/api/remote-mic/fixed/mute", {
          method: "POST", headers: { "Content-Type": "application/json" },
          signal: controller.signal,
          body: JSON.stringify({ sessionId: targetRemoteMic.sessionId, role: targetRemoteMic.role, ...state }),
        });
        if (!response.ok) throw new Error(`マイク状態をPCに通知できませんでした。(${response.status})`);
        const data = await response.json() as { dialogueStartedAt: string | null };
        setRemoteMic((current) => current?.sessionId === targetRemoteMic.sessionId && current.role === targetRemoteMic.role
          ? { ...current, dialogueStartedAt: data.dialogueStartedAt } : current);
      } finally {
        window.clearTimeout(timer);
      }
    });
    micStateWritesRef.current = write;
    await write;
  }

  async function publishRemoteMicRealtimeEvent(event: RemoteMicRealtimeEvent) {
    await fetch("/api/ai/speech-state/control", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(event),
    });
  }

  return (
    <main className="mic-page">
      <section className="mic-card" aria-labelledby="mic-page-title">
        <header className="mic-header">
          <p className="mic-eyebrow">対話の音声入力</p>
          <h1 id="mic-page-title">{roleLabel}</h1>
          <p className="mic-participant">参加者ID：{remoteMic?.participantCode || "PCの接続を待っています"}</p>
        </header>

        <section className="mic-status" data-tone={presentation.tone} aria-labelledby="mic-status-title">
          <div className="mic-status-icon" aria-hidden="true">
            <svg viewBox="0 0 48 48" width="48" height="48" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
              <rect x="17" y="5" width="14" height="25" rx="7" />
              <path d="M11 23v1a13 13 0 0 0 26 0v-1M24 37v7M17 44h14" />
            </svg>
          </div>
          <div role="status" aria-live="polite" aria-atomic="true">
            <h2 id="mic-status-title">{presentation.title}</h2>
            <p>{presentation.detail}</p>
          </div>
        </section>

        <button
          type="button"
          className={`mic-primary${presentation.isStopping ? " mic-primary-stop" : ""}`}
          disabled={presentation.actionDisabled}
          aria-busy={micState === "requesting" || micState === "stopping"}
          onClick={() => {
            if (presentation.action === "retry") {
              void retryMicrophone();
              return;
            }
            if (presentation.isStopping) {
              void muteMicrophone();
              return;
            }
            if (!micPrepared) {
              void prepareMicrophone();
              return;
            }
            if (remoteMic) {
              void start(remoteMic);
              return;
            }
            void loadActiveSession(fixedRole);
          }}
        >
          {presentation.actionLabel}
        </button>

        <section className="mic-level" aria-label="音声入力レベル">
          <div className="mic-level-label"><span>声の大きさ</span><span aria-hidden="true">{Math.round(level * 100)}%</span></div>
          <LevelBar value={level} />
          <p>{micPhase === "suppressed" ? "AIの読み上げ中は、音声入力を一時停止します。" : micPrepared || micState === "streaming" ? "メーターは、このスマートフォンが拾っている声の大きさです。" : "マイクを許可すると、声に合わせてメーターが動きます。"}</p>
        </section>

        {helpText ? <div className="mic-help"><h2>接続環境の確認</h2><p>{helpText}</p></div> : null}
        {httpsUrl ? <a href={httpsUrl} className="mic-https-link">スマートフォン用の接続先を開く</a> : null}

        <details className="mic-details">
          <summary><span>接続の詳細</span><span className="mic-details-chevron" aria-hidden="true">⌄</span></summary>
          <div className="mic-details-content">
            <p className="mic-details-description">接続できないときの確認に使います。</p>
            {error ? <p className="mic-error" role="alert">{error}</p> : null}
            <StatusRow label="役割" value={fixedRole ? getRemoteMicRoleLabel(fixedRole) : "未設定"} />
            <StatusRow label="参加者ID" value={remoteMic?.participantCode || "PC待機中"} />
            <StatusRow label="セッション" value={remoteMic?.sessionId || "未接続"} />
            <StatusRow label="接続URL" value={openUrlLabel} />
            <StatusRow label="ブラウザ" value={browserLabel} />
            <StatusRow label="HTTPS" value={openUrlLabel.startsWith("https://") ? "OK" : "NG"} />
            <StatusRow label="マイクAPI" value={mediaSupported ? "利用可能" : "利用不可"} />
            <StatusRow label="音声入力" value={audioSupported ? "利用可能" : "利用不可"} />
            <StatusRow label="文字起こし方式" value="PC内で処理（Whisper）" />
            <StatusRow label="処理待ちの発話" value={`${pendingAudioCount + pendingFinalCount}件`} />
            <StatusRow label="マイク許可" value={permissionLabel} />
            <StatusRow label="接続状態" value={connectionLabel} />
            <StatusRow label="マイク状態" value={getMicPhaseLabel(micPhase)} />
            <StatusRow label="サーバー" value={serverLabel} />
            <StatusRow label="AI音声" value={aiSpeechLabel} />
            <button type="button" className="mic-secondary" onClick={() => void loadActiveSession(fixedRole)}>接続状態を確認し直す</button>
            <button
              type="button"
              className="mic-secondary"
              onClick={() => {
                const url = new URL(window.location.href);
                url.searchParams.set("v", String(Date.now()));
                window.location.replace(url.toString());
              }}
            >画面を更新</button>
          </div>
        </details>
        <p className="mic-privacy">音声は接続先のPC内で文字にします。OpenAIには、質問生成や議事録作成に必要なテキストが送信されます。</p>
      </section>
    </main>
  );

  async function saveFinalTranscriptWithRetry(
    finalQueueKey: string,
    input: {
      eventId?: string;
      firstPartialAt?: string;
      finalizedAt?: string;
    },
  ) {
    const pending = pendingFinalByTranscriptRef.current.get(finalQueueKey);
    if (!pending || finalSaveInFlightRef.current.has(finalQueueKey)) return;
    finalSaveInFlightRef.current.add(finalQueueKey);
    try {
      pending.saveAttempts += 1;
      const current = pending.session;
      const text = pending.text.trim();
      if (!text) {
        pendingFinalByTranscriptRef.current.delete(finalQueueKey);
        setPendingFinalCount(pendingFinalByTranscriptRef.current.size);
        return;
      }
      if (!current) return;

      let response: Response;
      let data: FinalTranscriptSaveResponse | null;
      try {
        const result = await fetchJsonResponse<FinalTranscriptSaveResponse>("/api/remote-mic/realtime/transcript", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            sessionId: current.sessionId,
            role: current.role,
            streamId: pending.streamId,
            transcriptId: pending.transcriptId,
            captureEpoch: pending.captureEpoch,
            text,
            eventId: input.eventId,
            startedAt: pending.startedAt,
            firstPartialAt: pending.firstPartialAt ?? input.firstPartialAt,
            endedAt: pending.endedAt,
            finalizedAt: pending.finalizedAt ?? input.finalizedAt,
            model: pending.model,
            provider: "local-whisper",
            blockedAtCapture: pending.blockedAtCapture,
            aiPlaybackIdAtCapture: pending.aiPlaybackIdAtCapture,
          }),
        }, FINAL_SAVE_TIMEOUT_MS);
        response = result.response;
        data = result.data;
      } catch (error) {
        console.warn("[remote-mic final transcript save failed]", {
          transcriptId: pending.transcriptId,
          status: "network_error",
          attempts: pending.saveAttempts,
          error,
        });
        if (pending.saveAttempts < MAX_FINAL_SAVE_RETRY_COUNT) {
          window.setTimeout(() => {
            void saveFinalTranscriptWithRetry(finalQueueKey, input);
          }, FINAL_SAVE_RETRY_MS);
        } else {
          setError("確定発話を保存できませんでした。通信状態を確認してください。");
        }
        return;
      }

      if (!response.ok) {
        console.warn("[remote-mic final transcript save rejected]", {
          transcriptId: pending.transcriptId,
          status: response.status,
          attempts: pending.saveAttempts,
        });
        if (response.status >= 500 || response.status === 429) {
          if (pending.saveAttempts < MAX_FINAL_SAVE_RETRY_COUNT) {
            window.setTimeout(() => { void saveFinalTranscriptWithRetry(finalQueueKey, input); }, FINAL_SAVE_RETRY_MS);
          } else {
            setError("確定発話を保存できませんでした。通信が戻ったら接続し直してください。画面は閉じずにお待ちください。");
          }
          return;
        }
        discardLiveTranscript(current, { streamId: pending.streamId, transcriptId: pending.transcriptId, reason: "save_rejected" });
        setError("発話を保存できませんでした。セッションと接続状態を確認してください。");
        pendingFinalByTranscriptRef.current.delete(finalQueueKey);
        setPendingFinalCount(pendingFinalByTranscriptRef.current.size);
        return;
      }

      if (data?.outcome === "skipped") {
        console.info("[remote-mic final transcript save skipped]", {
          transcriptId: pending.transcriptId,
          reason: data.reason ?? null,
          sourceUtteranceId: data.sourceUtteranceId ?? null,
        });
        discardLiveTranscript(current, {
          streamId: pending.streamId,
          transcriptId: pending.transcriptId,
          reason: data.reason ?? "final_rejected",
        });
        pendingFinalByTranscriptRef.current.delete(finalQueueKey);
        setPendingFinalCount(pendingFinalByTranscriptRef.current.size);
        return;
      }
      if (
        data?.outcome !== "created" &&
        data?.outcome !== "existing" &&
        data?.outcome !== "skipped"
      ) {
        console.warn("[remote-mic final transcript save invalid response]", {
          transcriptId: pending.transcriptId,
          attempts: pending.saveAttempts,
          data,
        });
        if (pending.saveAttempts < MAX_FINAL_SAVE_RETRY_COUNT) {
          window.setTimeout(() => {
            void saveFinalTranscriptWithRetry(finalQueueKey, input);
          }, FINAL_SAVE_RETRY_MS);
        } else {
          setError("発話の保存を確認できませんでした。画面を閉じずに接続状態を確認し、もう一度お試しください。");
        }
        return;
      }
      broadcastFinalTranscript(current, pending.transcriptId, {
        streamId: pending.streamId,
        captureEpoch: pending.captureEpoch,
        text,
        startedAt: pending.startedAt,
        firstPartialAt: pending.firstPartialAt ?? input.firstPartialAt,
        finalizedAt: pending.finalizedAt ?? input.finalizedAt ?? new Date().toISOString(),
        eventId: input.eventId,
      });
      pendingFinalByTranscriptRef.current.delete(finalQueueKey);
      setPendingFinalCount(pendingFinalByTranscriptRef.current.size);
    } finally {
      finalSaveInFlightRef.current.delete(finalQueueKey);
    }
  }

  function retryExhaustedFinalTranscripts(sessionId: string) {
    for (const [key, pending] of pendingFinalByTranscriptRef.current) {
      if (pending.session.sessionId !== sessionId || pending.saveAttempts < MAX_FINAL_SAVE_RETRY_COUNT || finalSaveInFlightRef.current.has(key)) continue;
      pending.saveAttempts = 0;
      void saveFinalTranscriptWithRetry(key, { firstPartialAt: pending.firstPartialAt, finalizedAt: pending.finalizedAt });
    }
  }

  function flushPendingFinalTranscripts() {
    for (const [finalQueueKey, pending] of pendingFinalByTranscriptRef.current.entries()) {
      if (pending.saveAttempts >= MAX_FINAL_SAVE_RETRY_COUNT) continue;
      void saveFinalTranscriptWithRetry(finalQueueKey, {
        eventId: undefined,
        firstPartialAt: pending.firstPartialAt,
        finalizedAt: pending.finalizedAt,
      });
    }
  }

}

async function fetchWithTimeout(url: string, options: RequestInit = {}) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (options.signal?.aborted) controller.abort();
  options.signal?.addEventListener("abort", abort, { once: true });
  const timeout = window.setTimeout(abort, SESSION_CHECK_TIMEOUT_MS);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    // Read the body while the timeout still applies.
    const data = await response.json();
    return { ok: response.ok, status: response.status, json: async () => data };
  } finally {
    window.clearTimeout(timeout);
    options.signal?.removeEventListener("abort", abort);
  }
}

async function fetchCurrentSession(role: RemoteMicRole, signal?: AbortSignal) {
  const response = await fetchWithTimeout(`/api/remote-mic/fixed/current?role=${role}`, {
    cache: "no-store",
    signal,
  });

  if (!response.ok) {
    throw new Error(`現在の対話セッションを確認できませんでした。(${response.status})`);
  }

  return response.json() as Promise<{
    active: {
      sessionId: string;
      participantCode: string | null;
      dialogueStartedAt: string | null;
      endedAt: string | null;
    } | null;
    role: RemoteMicRole;
  }>;
}

async function fetchAiSpeechState(sessionId: string) {
  const response = await fetchWithTimeout(
    `/api/ai/speech-state?sessionId=${encodeURIComponent(sessionId)}`,
    { cache: "no-store" },
  );

  if (!response.ok) {
    throw new Error(`AI speech state failed: ${response.status}`);
  }

  return response.json() as Promise<AiSpeechStateResponse>;
}

async function createLocalSession(remoteMic: RemoteMicSession, signal: AbortSignal) {
  const response = await fetch("/api/remote-mic/local/session", {
    signal, method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sessionId: remoteMic.sessionId, role: remoteMic.role }),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || data?.provider !== "local-whisper") throw new Error(data?.error || "PC内の文字起こしに接続できませんでした。");
  return data as { model: string; provider: "local-whisper" };
}

function StatusRow(props: { label: string; value: string }) {
  return (
    <div className="mic-detail-row">
      <span>{props.label}</span>
      <span>{props.value}</span>
    </div>
  );
}

function LevelBar(props: { value: number }) {
  const normalized = Math.min(1, Math.max(0, props.value));
  return (
    <div className="mic-level-track" role="meter" aria-label="声の大きさ" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(normalized * 100)}>
      <div className="mic-level-fill" style={{ width: `${Math.round(normalized * 100)}%` }} />
    </div>
  );
}

function getHttpsUrl(value: string) {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" || !url.hostname.endsWith(".ts.net")) return "";

    url.protocol = "https:";
    return url.toString();
  } catch {
    return "";
  }
}

function getInsecureContextHelp() {
  return "スマホマイクは https:// で始まる .ts.net のTailscale Serve URLで開いてください。";
}

function getBrowserLabel(userAgent: string) {
  if (/SamsungBrowser/i.test(userAgent)) return "Samsung Internet / Android";
  if (/EdgA|EdgiOS|Edg\//i.test(userAgent)) {
    return /Android/i.test(userAgent) ? "Edge / Android" : "Edge";
  }
  if (/CriOS/i.test(userAgent)) return "Chrome / iOS";
  if (/Chrome|Chromium/i.test(userAgent)) {
    return /Android/i.test(userAgent) ? "Chrome / Android" : "Chrome";
  }
  if (/FxiOS/i.test(userAgent)) return "Firefox / iOS";
  if (/Firefox/i.test(userAgent)) {
    return /Android/i.test(userAgent) ? "Firefox / Android" : "Firefox";
  }
  if (/Safari/i.test(userAgent) && /Mobile/i.test(userAgent)) return "Safari / iOS";
  if (/Safari/i.test(userAgent)) return "Safari";

  return "その他のブラウザ";
}

function getFixedRemoteMicRole(explicitRole: RemoteMicRole | null): RemoteMicRole | null {
  if (explicitRole) {
    window.localStorage.setItem("fixed-remote-mic-role", explicitRole);
    return explicitRole;
  }

  const path = window.location.pathname.toLowerCase();
  if (path.includes("/mic/elder")) {
    window.localStorage.setItem("fixed-remote-mic-role", "elder");
    return "elder";
  }
  if (path.includes("/mic/caregiver")) {
    window.localStorage.setItem("fixed-remote-mic-role", "caregiver");
    return "caregiver";
  }

  const saved = window.localStorage.getItem("fixed-remote-mic-role");
  return saved === "elder" || saved === "caregiver" ? saved : null;
}

function getRemoteMicRoleLabel(role: RemoteMicRole) {
  return role === "elder" ? "本人用" : "介護者用";
}

function getMicPhaseLabel(phase: MicPhase) {
  switch (phase) {
    case "connecting":
      return "接続中";
    case "listening":
      return "受付中";
    case "suppressing":
      return "ミュート準備中";
    case "suppressed":
      return "AI音声中ミュート";
    case "resuming":
      return "復帰中";
    case "reconnecting":
      return "再接続中";
    case "error":
      return "手動確認が必要";
    case "stopped":
      return "完全停止";
    case "disconnected":
    default:
      return "未接続";
  }
}

function startLevelMeter(stream: MediaStream, onLevel: (level: number) => void) {
  const AudioContextClass = getAudioContextClass();

  if (!AudioContextClass) {
    throw new Error("Web Audio API is not available in this browser");
  }

  const context = new AudioContextClass();
  const source = context.createMediaStreamSource(stream);
  const analyser = context.createAnalyser();
  analyser.fftSize = 1024;
  const buffer = new Float32Array(analyser.fftSize);
  let frameId = 0;
  let stopped = false;

  source.connect(analyser);

  const tick = () => {
    if (stopped) return;

    analyser.getFloatTimeDomainData(buffer);
    onLevel(calculateLevel(buffer));
    frameId = window.requestAnimationFrame(tick);
  };

  frameId = window.requestAnimationFrame(tick);

  return () => {
    stopped = true;
    window.cancelAnimationFrame(frameId);
    try {
      source.disconnect();
    } catch {}
    void context.close().catch(() => {});
  };
}

function getAudioContextClass() {
  return (
    window.AudioContext ??
    (window as Window & { webkitAudioContext?: typeof AudioContext })
      .webkitAudioContext
  );
}

function calculateLevel(samples: Float32Array) {
  let sumSquares = 0;
  let peak = 0;

  for (const sample of samples) {
    const absolute = Math.abs(sample);
    sumSquares += sample * sample;
    if (absolute > peak) peak = absolute;
  }

  const rms = Math.sqrt(sumSquares / samples.length);

  return Math.min(1, Math.max(rms * 8, peak));
}

function isPermissionError(error: unknown) {
  return (
    error instanceof DOMException &&
    (error.name === "NotAllowedError" ||
      error.name === "SecurityError" ||
      error.name === "PermissionDeniedError")
  );
}
