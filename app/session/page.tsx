"use client";
import { useLocalizedUi } from "./localized-ui";


import {
  FormEvent,
  KeyboardEvent,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { flushSync } from "react-dom";
import { LanguageProvider, LanguageSwitcher, useLanguage } from "./language-context";
import { languageOrJapanese, type Language } from "../../lib/i18n/language";
import { topicPresentation } from "../../lib/i18n/dictionary";
import { TranscriptDrainError, withTranscriptDrain } from "../../lib/remote-mic/wait-for-transcripts";
import { preparePcAudioForWhisper } from "../../lib/client/pc-transcription";
import { RealtimeSpeechPlayer } from "../../lib/client/realtime-speech";
import { UtteranceEdits } from "../../lib/client/utterance-edits";
import { DialogueTimer } from "../../lib/dialogue-timer";
import { fetchJsonResponse } from "../../lib/client/fetch-json";
import { getSessionTopicIndex, restoreSessionTimer } from "../../lib/session-topic";
import { SessionStereoInput, type SessionStereoSettings, type SessionStereoSegment } from "../../lib/client/stereo-mic/session-input";
import { DEFAULT_CHANNEL_MAPPING } from "../../lib/client/stereo-mic/channel-mapping";
import { DEFAULT_DETECTION_SETTINGS } from "../../lib/client/stereo-mic/segmentation";
import { DEFAULT_ENHANCEMENT_OPTIONS } from "../../lib/client/stereo-mic/enhancement";
import { speakerMeterLevels } from "../../lib/client/stereo-mic/diagnostics";
import type { CaptureInfo } from "../../lib/client/stereo-mic/capture";
import { StereoMicrophonePanel } from "./stereo-microphone-panel";
import { ParticipantIdInput } from "./participant-id-input";
import { ResearcherWindow } from "./researcher-window";
import { cameraStatusLabel, type NonverbalOperationalState } from "../../lib/client/nonverbal/session-status";
import { NonverbalSessionPanel } from "./nonverbal-session-panel";
import { publishNonverbalSignal, stopSessionNonverbal } from "../../lib/client/nonverbal/session-signals";
import { ScreenPresentationRecorder } from "../../lib/client/nonverbal/screen-presentations";
import { displayTiming, registerStereoDisplayTiming, recordDisplayedUtterance } from "../../lib/client/nonverbal/display-timing";
import {
  buildSlotControlDebugState,
  DISCUSSION_TOPIC,
  DISCUSSION_TOPICS,
  type SlotControlDebugState,
  type QuestionPolicyMetadata,
} from "../../lib/acp-mvp";
import {
  createSingleMicInputService,
  loadAudioInputs,
  type SingleMicAudioChunk,
  type SingleMicInputLevel,
  type SingleMicInputService,
  type StereoSpeaker,
} from "./audio-input-service";
import {
  createLiveTranscriptKey,
  trackLiveTranscriptEvent,
  type LiveTranscriptEvent,
  type RemoteMicRealtimeEvent,
} from "../../lib/remote-mic/control-events";
import {
  SpeechCredit,
  ActionButton as SharedActionButton,
  PromptPanel as SharedPromptPanel,
  RemoteMicConversationBubble as SharedRemoteMicConversationBubble,
  createConversationEntries as createSharedConversationEntries,
  type PromptPanelState,
} from "./session-ui";

type MicrophoneMode = "smartphone" | "pc" | "stereo";
type Speaker = "caregiver" | "elder";
type SpeakerRole = Speaker;
type SpeakerWithUnknown = Speaker | "unknown";
type ButtonType = "next_question" | "switch_topic" | "check_end" | "update_slots";
type PromptTone = "question" | "switch" | "end" | "status" | "error";
type TopicTimerStartSource = "text" | "local_voice" | "remote_voice";
type SpeechPhase =
  | "idle"
  | "preparing-mute"
  | "ready-to-play"
  | "playing"
  | "echo-guard"
  | "resuming"
  | "error";
type PlaybackStatus =
  | "completed"
  | "failed"
  | "cancelled"
  | "text_only"
  | "not_started";

type ActivePlaybackControl = {
  playbackId: string;
  contentType: "topic" | "question";
  phase: SpeechPhase;
  revision: number | null;
};
type SpokenContentRequest = {
  language?: Language;
  questionId?: string;
  contentType: "topic" | "question";
  topicId: string | null;
  text: string;
  preparedAudioUsed: boolean;
};
type RemoteMicControlIssueReason =
  | "heartbeat_stale"
  | "realtime_disconnected"
  | "capture_suppress_failed"
  | "capture_resume_failed"
  | "capture_suppress_pending"
  | "capture_resume_pending"
  | "state_update_failed"
  | "session_mismatch";
type RemoteMicControlNotice = {
  title: string;
  roles: SpeakerRole[];
  reason: RemoteMicControlIssueReason;
} | null;
type LiveTranscript = {
  key: string;
  sessionId: string;
  role: SpeakerRole;
  streamId: string;
  transcriptId: string;
  revision: number;
  text: string;
  status: "partial" | "final";
  startedAt?: string;
  firstPartialAt?: string;
  finalizedAt?: string;
};
type RemoteMicConversationEntry =
  | {
      kind: "final";
      key: string;
      createdAt: string;
      utterance: Utterance;
    }
  | {
      kind: "live";
      key: string;
      createdAt: string;
      transcript: LiveTranscript;
    };
type ConversationAction =
  | { type: "generate_question"; reason: string }
  | { type: "switch_topic"; reason: string }
  | { type: "continue_same_question"; reason: string }
  | { type: "complete_session"; reason: string };

type RemoteMicConnectionStatus =
  | "connected"
  | "disconnected";
type RemoteMicRoleStatus = {
  status: RemoteMicConnectionStatus;
  ready: boolean;
  readyReason?: string | null;
  lastHeartbeatAt?: string | null;
  muted?: boolean;
  realtimeConnected?: boolean;
  captureState?: "idle" | "listening" | "suppressed" | "reconnecting" | "error";
  reconnectAttempt?: number;
  reconnectReason?: string | null;
};
type FixedRemoteMicActiveResponse = {
  active: FixedRemoteMicActiveState | null;
};
type AiSpeechStateResponse = {
  state: {
    revision?: number | null;
  } | null;
};
type FixedRemoteMicActiveState = {
  sessionId: string;
  participantCode: string | null;
  endedAt: string | null;
  dialogueStartedAt: string | null;
  roles: Record<
    SpeakerRole,
    {
      connectedAt: string | null;
      lastSeenAt: string | null;
      muted: boolean;
      realtimeConnected: boolean;
      captureState: "idle" | "listening" | "suppressed" | "reconnecting" | "error";
      reconnectAttempt: number | null;
      reconnectReason: string | null;
      updatedAt: string | null;
    }
  >;
};
type SessionInfo = {
  id: string;
  ai_compatibility?: { compatible: boolean; message: string | null };
  participant_code: string | null;
  condition: string | null;
  started_at: string;
  dialogue_started_at: string | null;
  ended_at: string | null;
  current_topic_id?: string | null;
  current_topic_index?: number | null;
};

type Utterance = {
  id: string;
  session_id?: string;
  speaker: Speaker | string;
  text: string;
  start_ms?: number | null;
  end_ms?: number | null;
  source?: string | null;
  topic_id?: string | null;
  topic_index?: number | null;
  source_group_id?: string | null;
  asr_provider?: string | null;
  asr_model?: string | null;
  remote_stream_id?: string | null;
  remote_transcript_id?: string | null;
  capture_epoch?: number | null;
  captured_during_ai_speech?: boolean | null;
  ai_playback_id_at_capture?: string | null;
  first_partial_at?: string | null;
  finalized_at?: string | null;
  analysis_version?: string | null;
  captured_started_at?: string;
  captured_ended_at?: string;
  created_at: string;
  updated_at?: string;
  persisted?: boolean;
};

type SlotState = {
  slot_name: string;
  status:
    | "unanswered"
    | "partial"
    | "answered"
    | "no_preference"
    | "not_considered"
    | "cannot_verbalize"
    | "prefer_not_to_answer"
    | "not_asked"
    | "empty"
    | "filled";
  summary: string;
  evidence_utterance: string;
  updated_at?: string;
};

type ProposalReason =
  | "base_time_elapsed"
  | "ready_to_end";

type TopicTransitionProposal = {
  reason: ProposalReason;
  suggestedAt: number;
  topicIndex: number;
};

type SessionCompletionState =
  | "active"
  | "completing"
  | "generating_minutes"
  | "completed"
  | "failed";

type TranscribeUtteranceResponse = {
  transcript?: string;
  skipped?: boolean;
  speaker?: Speaker;
};

type FinalMinutesResponse = {
  requestId?: string;
  request_status?: "processing" | "completed" | "failed";
  idempotent_replay?: boolean;
  in_progress?: boolean;
  failed?: boolean;
  error?: string;
  session: SessionInfo;
  slot_states: SlotState[];
  final_minutes: StoredFinalMinutes;
};

type StoredFinalMinutes = {
  id: string;
  markdown: string;
  json: unknown;
  created_at: string;
};

type UpdateSlotsResponse = {
  outcome?: "updated" | "already_current" | "no_utterances" | "in_progress" | "deferred";
  slot_update_outcome?: "updated" | "already_current" | "no_utterances" | "in_progress" | "deferred";
  slot_states: SlotState[];
  sub_slot_states: DeveloperSubSlotState[];
  slot_control?: SlotControlDebugState;
  slot_classification_debug?: SlotClassificationDebugDetails;
  processed_through_utterance_id?: string | null;
  processed_utterance_ids?: string[];
};

type DeveloperSubSlotState = {
  mainSlotId?: string;
  subSlotId?: string;
  completion?: string;
  responseState?: string;
  reasonCode?: string | null;
  depth?: string;
  evidenceUtteranceIds?: string[];
};

type SlotClassificationCandidateDebug = {
  mainSlotId?: string;
  subSlotId?: string;
  evidenceUtteranceIds?: unknown;
};

type SlotClassificationRejectedDebug = {
  candidate?: SlotClassificationCandidateDebug;
  reason?: string;
  rejectionReason?: string;
  utteranceIds?: unknown;
};

type SlotClassificationDebugDetails = {
  candidates?: SlotClassificationCandidateDebug[];
  accepted?: SlotClassificationCandidateDebug[];
  rejected?: SlotClassificationRejectedDebug[];
};

type ReplaySessionResponse = {
  reused: boolean;
  session: SessionInfo;
  source_session: {
    participant_code: string | null;
    started_at: string;
    ended_at: string | null;
    utterance_count: number;
  };
  utterance_count: number;
  utterances: Utterance[];
  slot_states: SlotState[];
};

type AiQuestionResponse = {
  language?: Language;
  requestId?: string;
  request_status?: "processing" | "completed" | "failed";
  question_policy?: QuestionPolicyMetadata;
  decision_reason?: string;
  opening_question?: { introduction: string; question: string };
  idempotent_replay?: boolean;
  failed?: boolean;
  error?: string;
  processing: {
    processingStatus: string;
    lastProcessedUtteranceId: string | null;
    lastProcessedAt: string | null;
    slotRevision: number;
    processingStartedAt: string | null;
    processingFinishedAt: string | null;
    lastError: string | null;
    retryCount: number;
  } | null;
  topic_processing?: {
    processingStatus: string;
    lastProcessedUtteranceId: string | null;
    lastProcessedAt: string | null;
    slotRevision: number;
    processingStartedAt: string | null;
    processingFinishedAt: string | null;
    lastError: string | null;
    retryCount: number;
  } | null;
  suggestion: NextQuestionResponse["suggestion"] | null;
  transition_proposal?: {
    type: "advance_topic";
    action: "advance_topic";
    sessionId?: string;
    session_id?: string;
    topicId?: string;
    topic_id?: string;
    recommendationId?: string;
    recommendation_id?: string;
    reason: string;
    slotRevision: number;
    generated_at: string;
  } | null;
  no_relevant_followup?: boolean;
  reason?: string;
  error_code?: string;
  in_progress?: boolean;
  slot_update_outcome?: "updated" | "already_current" | "no_utterances" | "in_progress" | "deferred";
  slot_states?: SlotState[];
  sub_slot_states?: DeveloperSubSlotState[];
  slot_control?: SlotControlDebugState | null;
  slot_classification_debug?: SlotClassificationDebugDetails | null;
};

class ApiRequestError extends Error {
  constructor(
    message: string,
    public readonly errorCode: string | null,
    public readonly status: number,
  ) {
    super(message);
    this.name = "ApiRequestError";
  }
}

const MICROPHONE_MODE_STORAGE_KEY = "acp-microphone-mode-v1";
const STORAGE_KEY = "acp-hitl-pending-auto-session-id";
const PARTICIPANT_ID_DRAFT_STORAGE_KEY = "acp-hitl-participant-id-draft";
const PARTICIPANT_ID_DRAFT_QUERY_PARAM = "participantId";
const MAX_RENDERED_UTTERANCES = 30;
const TOTAL_DIALOGUE_DURATION_MS = 30 * 60 * 1000;
const TIMER_STORAGE_PREFIX = "acp-dialogue-timer-v1:";
const DECISION_RATIO = 0.6;
const PROPOSAL_COOLDOWN_MS = 100 * 1000;
const TIMER_TICK_MS = 1000;
const PROMPT_STATUS_RESTORE_DELAY_MS = 2000;
const PROMPT_ERROR_RESTORE_DELAY_MS = 3000;
const REMOTE_MIC_CONTROL_STATE_TIMEOUT_MS = 8_000;
const REMOTE_MIC_CONTROL_STATE_POLL_MS = 250;
const REMOTE_MIC_START_READY_TIMEOUT_MS = 45_000;
const REMOTE_MIC_START_READY_POLL_MS = 1_000;
const REMOTE_MIC_SESSION_SYNC_MS = 3_000;
const AUDIO_TRANSCRIPTION_ENABLED =
  process.env.NEXT_PUBLIC_AUDIO_TRANSCRIPTION !== "false";

let autoSessionStartPromise: Promise<SessionInfo> | null = null;

function createOpeningPrompt(
  topic: (typeof DISCUSSION_TOPICS)[number] = DISCUSSION_TOPICS[0],
  contentLanguage?: Language,
): PromptPanelState {
  return {
    title: "最初の話題提供",
    topicIntroduction: contentLanguage ? topicPresentation(topic, contentLanguage).introduction : topic.introduction,
    body: contentLanguage ? topicPresentation(topic, contentLanguage).question : topic.openingQuestion,
    ...(contentLanguage ? { contentLanguage } : {}),
    tone: "switch",
  };
}

function createTopicTransitionPrompt(
  topic: (typeof DISCUSSION_TOPICS)[number],
  contentLanguage?: Language,
): PromptPanelState {
  return {
    title: "次の話題へ",
    topicIntroduction: contentLanguage ? topicPresentation(topic, contentLanguage).introduction : topic.introduction,
    body: contentLanguage ? topicPresentation(topic, contentLanguage).question : topic.openingQuestion,
    ...(contentLanguage ? { contentLanguage } : {}),
    tone: "switch",
  };
}

export default function SessionPage() {
  return (
    <LanguageProvider><LanguageSwitcher /><Suspense fallback={<SessionPageLoading />}>
      <SessionPageClient />
    </Suspense></LanguageProvider>
  );
}

function SessionPageClient() {
  const ui = useLocalizedUi();
  const { language, t, getLanguage } = useLanguage();
  const router = useRouter();
  const searchParams = useSearchParams();
  const requestedSessionId = searchParams.get("sessionId")?.trim() ?? "";
  const participantIdDraftFromUrl =
    searchParams.get(PARTICIPANT_ID_DRAFT_QUERY_PARAM)?.trim() ?? "";
  const searchParamString = searchParams.toString();
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [utterances, setUtterances] = useState<Utterance[]>([]);
  const [utteranceTotal, setUtteranceTotal] = useState(0);
  const [microphoneMode, setMicrophoneMode] = useState<MicrophoneMode>("smartphone");
  const microphoneModeRef = useRef<MicrophoneMode>("smartphone");
  const stereoInputRef = useRef<{ service: SessionStereoInput; sessionId: string | null } | null>(null);
  const stereoConnectingRef = useRef(false);
  const stereoMountedRef = useRef(false);
  const [stereoSettings, setStereoSettings] = useState<SessionStereoSettings>({ mapping: DEFAULT_CHANNEL_MAPPING, detection: DEFAULT_DETECTION_SETTINGS, enhancement: DEFAULT_ENHANCEMENT_OPTIONS });
  const [stereoDeviceId, setStereoDeviceId] = useState("");
  const [stereoInfo, setStereoInfo] = useState<CaptureInfo | null>(null);
  const [stereoConnecting, setStereoConnecting] = useState(false);
  const [stereoListening, setStereoListening] = useState(false);
  const [stereoPaused, setStereoPaused] = useState(false);
  const [stereoBusy, setStereoBusy] = useState(false);
  const [stereoPending, setStereoPending] = useState(0);
  const [stereoError, setStereoError] = useState("");
  const [stereoMeter, setStereoMeter] = useState({ left: 0, right: 0 });
  const [stereoProcessedMeter, setStereoProcessedMeter] = useState({ left: 0, right: 0 });
  const stereoRoleLevels = speakerMeterLevels(stereoProcessedMeter, stereoSettings.mapping);
  const stereoContextRef = useRef<{ sessionId: string; topicId: string; topicIndex: number } | null>(null);
  const pendingVoiceChunksRef = useRef(new Set<Promise<void>>());
  const [speaker, setSpeaker] = useState<Speaker>("elder");
  const [draft, setDraft] = useState("");
  const [busyAction, setBusyActionState] = useState<
    ButtonType | "start" | "id" | "dialogue_start" | null
  >("start");
  const [promptPanel, setPromptPanel] = useState<PromptPanelState | null>(
    createOpeningPrompt(),
  );
  const dialogueTimerRef = useRef<DialogueTimer | null>(null);
  if (dialogueTimerRef.current === null) {
    dialogueTimerRef.current = new DialogueTimer(
      TOTAL_DIALOGUE_DURATION_MS, DISCUSSION_TOPICS.length,
    );
  }
  const [timerGeneration, setTimerGeneration] = useState(0);
  const [timerState, setTimerState] = useState(() => dialogueTimerRef.current!.snapshot());
  const currentTopicIndex = timerState.topicIndex;
  const topicTimerStarted = timerState.started;
  const topicElapsedMs = timerState.topicElapsedMs;
  const topicTargetMs = timerState.topicTargetMs;
  const [statusText, setStatusText] = useState("準備中");
  const [isEditingId, setIsEditingId] = useState(false);
  const [idDraft, setIdDraft] = useState("");
  const [idError, setIdError] = useState("");
  const [topicTimerSource, setTopicTimerSource] =
    useState<TopicTimerStartSource | null>(null);
  const [decisionPromptShownByTopic, setDecisionPromptShownByTopic] = useState<
    boolean[]
  >(() => DISCUSSION_TOPICS.map(() => false));
  const [maxTimePromptShownByTopic, setMaxTimePromptShownByTopic] = useState<
    boolean[]
  >(() => DISCUSSION_TOPICS.map(() => false));
  const [overallEndPromptShown, setOverallEndPromptShown] = useState(false);
  const [transitionProposal, setTransitionProposalState] =
    useState<TopicTransitionProposal | null>(null);
  const [proposalCooldownUntil, setProposalCooldownUntil] = useState(0);
  const [completionState, setCompletionStateValue] =
    useState<SessionCompletionState>("active");
  const [finalMinutes, setFinalMinutes] = useState<StoredFinalMinutes | null>(null);
  const [completionError, setCompletionError] = useState("");
  const [sttEnabled] = useState(AUDIO_TRANSCRIPTION_ENABLED);
  const [audioInputRunning, setAudioInputRunning] = useState(false);
  const [cameraState, setCameraState] = useState<NonverbalOperationalState | null>(null);
  const onCameraState = useCallback((next: NonverbalOperationalState) => {
    if (next.sessionId !== sessionRef.current?.id) return;
    setCameraState(current => ({ ...(current?.sessionId === next.sessionId ? current : {}), ...next }));
  }, []);
  const [audioInputError, setAudioInputError] = useState("");
  const [audioInputLevels, setAudioInputLevels] = useState({ A: 0, B: 0 });
  const [audioInputDevices, setAudioInputDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedAudioDeviceId, setSelectedAudioDeviceId] = useState("");
  const [audioInputLoading, setAudioInputLoading] = useState(false);
  const [pushToTalkActive, setPushToTalkActive] = useState(false);
  const [remoteMicStatuses, setRemoteMicStatuses] = useState<
    Record<SpeakerRole, RemoteMicRoleStatus>
  >({
    caregiver: { status: "disconnected", ready: false, readyReason: "heartbeat_stale" },
    elder: { status: "disconnected", ready: false, readyReason: "heartbeat_stale" },
  });
  const [remoteMicConnecting, setRemoteMicConnecting] = useState(false);
  const [remoteMicSessionMatches, setRemoteMicSessionMatches] = useState<boolean | null>(null);
  const [developerSlotStates, setDeveloperSlotStates] = useState<SlotState[]>([]);
  const [developerSlotControl, setDeveloperSlotControl] =
    useState<SlotControlDebugState | null>(null);
  const [developerSlotClassificationDebug, setDeveloperSlotClassificationDebug] =
    useState<SlotClassificationDebugDetails | null>(null);
  const [developerSlotLoading, setDeveloperSlotLoading] = useState(false);
  const [developerSlotError, setDeveloperSlotError] = useState("");
  const [aiProcessingStatus, setAiProcessingStatus] = useState("idle");
  const [activePlaybackControl, setActivePlaybackControl] =
    useState<ActivePlaybackControl | null>(null);
  const [questionReadAloud, setQuestionReadAloud] = useState(true);
  const [speechNotice, setSpeechNotice] = useState("");
  const questionGenerationRef = useRef(0);
  const questionRequestContextRef = useRef<{ sessionId: string; topicId: string; requestId: string; controller: AbortController } | null>(null);
  const questionPresentationRef = useRef<{ sessionId: string; topicId: string; questionId: string; prompt: PromptPanelState } | null>(null);
  const [retryableSpokenContent, setRetryableSpokenContent] =
    useState<SpokenContentRequest | null>(null);
  const [retryingSpeech, setRetryingSpeech] = useState(false);
  const [liveTranscripts, setLiveTranscripts] = useState<Record<string, LiveTranscript>>({});
  const [remoteMicControlNotice, setRemoteMicControlNotice] =
    useState<RemoteMicControlNotice>(null);
  const logScrollRef = useRef<HTMLDivElement | null>(null);
  const logEndRef = useRef<HTMLDivElement | null>(null);
  const idInputRef = useRef<HTMLInputElement | null>(null);
  const promptPanelRef = useRef<PromptPanelState | null>(null);
  const restorablePromptPanelRef = useRef<PromptPanelState | null>(
    createOpeningPrompt(),
  );
  const promptRestoreTimeoutRef = useRef<number | null>(null);
  const sessionRef = useRef<SessionInfo | null>(null);
  const utterancesRef = useRef<Utterance[]>([]);
  const settledLiveTranscriptsRef = useRef(new Set<string>());
  const remoteMicStatusesRef = useRef<Record<SpeakerRole, RemoteMicRoleStatus>>({
    elder: { status: "disconnected", ready: false, readyReason: "heartbeat_stale" },
    caregiver: { status: "disconnected", ready: false, readyReason: "heartbeat_stale" },
  });
  const sessionSyncInFlightRef = useRef(false);
  const pendingCommitPromiseRef = useRef<Promise<void> | null>(null);
  const utteranceEditsRef = useRef(new UtteranceEdits());
  const speakerRef = useRef<Speaker>("elder");
  const pushToTalkPressedRef = useRef(false);
  const pushToTalkStartingRef = useRef(false);
  const pushToTalkActiveRef = useRef(false);
  const pcRecordingRef = useRef<{ key: string; sessionId: string; role: SpeakerRole } | null>(null);
  const sttEnabledRef = useRef(AUDIO_TRANSCRIPTION_ENABLED);
  const voiceInputServiceRef = useRef<SingleMicInputService | null>(null);
  const latestProcessingSlotRevisionRef = useRef<number | null>(null);
  const aiSpeechPlaybackRef = useRef<{
    sessionId: string;
    playbackId: string;
    contentType: "topic" | "question";
    topicId: string | null;
  } | null>(null);
  const activePlaybackControlRef = useRef<ActivePlaybackControl | null>(null);
  const pendingSpokenContentRef = useRef<SpokenContentRequest | null>(null);
  const speechPlayerRef = useRef<RealtimeSpeechPlayer | null>(null);
  const nextQuestionInFlightRef = useRef<Promise<void> | null>(null);
  const topicTransitionInFlightRef = useRef<string | null>(null);
  const departedTopicSlotUpdateInFlightRef = useRef<Set<string>>(new Set());
  const participantCode = session?.participant_code || "未設定";
  const hasParticipantCode = Boolean(session?.participant_code?.trim());
  const dialogueStarted = Boolean(session?.dialogue_started_at);
  const currentTopic = DISCUSSION_TOPICS[currentTopicIndex] ?? DISCUSSION_TOPICS[0];
  stereoContextRef.current = session?.dialogue_started_at && !session.ended_at ? { sessionId: session.id, topicId: currentTopic.id, topicIndex: currentTopicIndex } : null;
  const nextTopic = DISCUSSION_TOPICS[currentTopicIndex + 1] ?? null;
  const visibleUtterances = limitUtteranceState(utterances);
  const visibleConversationEntries = createSharedConversationEntries(
    visibleUtterances,
    Object.values(liveTranscripts),
  );
  const latestVisibleConversationKey = visibleConversationEntries.at(-1)?.key ?? "";
  const pendingUtteranceCount = utterances.filter(isUnpersistedUtterance).length;
  const displayedUtteranceTotal =
    utteranceTotal +
    pendingUtteranceCount +
    Object.values(liveTranscripts).filter(
      (transcript) => transcript.status === "partial",
    ).length;
  const hiddenUtteranceCount = Math.max(
    0,
    displayedUtteranceTotal - visibleUtterances.length,
  );
  const currentTopicRef = useRef(currentTopic.id);
  currentTopicRef.current = currentTopic.id;
  const visiblePromptPanel = promptPanel?.questionId && (promptPanel.sessionId !== session?.id || promptPanel.topicId !== currentTopic.id) ? null : promptPanel;
  const isLastTopic = currentTopicIndex >= DISCUSSION_TOPICS.length - 1;
  const speechPhase = activePlaybackControl?.phase ?? "idle";
  const aiSpeechActive = speechPhase !== "idle";
  const blocksConversationTimer = isConversationBlockingBusyAction(busyAction) || (microphoneMode === "stereo" && (stereoPaused || stereoBusy || Boolean(stereoError) || !stereoInfo));
  const screenPresentations = useRef<ScreenPresentationRecorder | null>(null);
  if (!screenPresentations.current) screenPresentations.current = new ScreenPresentationRecorder(publishNonverbalSignal, callback => { const request = requestAnimationFrame(callback); return () => cancelAnimationFrame(request); }, () => performance.now());
  useLayoutEffect(() => {
    if (promptPanel?.questionId && promptPanel.tone === "question") {
      console.info("[question timing]", { questionId: promptPanel.questionId, stage: "screen_commit", at: new Date().toISOString(), monotonicMs: performance.now() });
    }
  }, [promptPanel?.questionId, promptPanel?.tone, promptPanel?.body]);
  useLayoutEffect(() => {
    const owners = [questionRequestContextRef.current, questionPresentationRef.current, aiSpeechPlaybackRef.current];
    if (owners.some(owner => owner && (owner.sessionId !== session?.id || owner.topicId !== currentTopic.id))) {
      void cancelActiveAiSpeechPlayback();
    }
  }, [session?.id, currentTopic.id]);
  useEffect(() => screenPresentations.current!.update({ sessionId: session?.id ?? null, active: dialogueStarted && !session?.ended_at, topicId: currentTopic.id, topicIndex: currentTopicIndex, openingQuestion: topicPresentation(currentTopic, visiblePromptPanel?.contentLanguage ?? "ja").question, prompt: visiblePromptPanel }), [session?.id, dialogueStarted, session?.ended_at, currentTopic.id, currentTopicIndex, currentTopic.openingQuestion, promptPanel?.tone, promptPanel?.body, promptPanel?.questionId]);
  useEffect(() => {
    if (!session?.id || !dialogueStarted || session.ended_at) return;
    // PC push-to-talk and phone capture cannot be inferred from UI connection
    // state; keep them unknown. Stereo acquisition has an explicit state here.
    const observed = microphoneMode === "stereo" && stereoListening && !stereoPaused && !stereoBusy && !stereoError && !aiSpeechActive && !busyAction && completionState === "active";
    for (const role of ["elder", "caregiver"] as const) publishNonverbalSignal({ sessionId: session.id, capturedAt: performance.now(), event: { eventType: observed ? "mic_unavailable_end" : "mic_unavailable_start", role, tEndMs: null, timeMethod: "capture_state", status: microphoneMode === "stereo" ? "observed" : "unknown", topicId: currentTopic.id, topicIndex: currentTopicIndex, playbackId: null, promptEventId: null, utteranceId: null } });
  }, [session?.id, dialogueStarted, session?.ended_at, microphoneMode, stereoListening, stereoPaused, stereoBusy, stereoError, aiSpeechActive, busyAction, completionState]);

  const totalElapsedWithCurrentMs = Math.min(
    TOTAL_DIALOGUE_DURATION_MS,
    timerState.completedElapsedMs + topicElapsedMs,
  );
  const totalRemainingMs = Math.max(
    0,
    TOTAL_DIALOGUE_DURATION_MS - totalElapsedWithCurrentMs,
  );
  const topicRemainingMs = Math.max(0, topicTargetMs - topicElapsedMs);
  const totalRemainingSeconds = Math.ceil(totalRemainingMs / 1000);
  const topicRemainingSeconds = Math.ceil(topicRemainingMs / 1000);
  const decisionAtMs = calculateTopicDecisionAtMs(topicTargetMs);
  const decisionTimeElapsed = topicElapsedMs >= decisionAtMs;
  const maxTimeElapsed = topicElapsedMs >= topicTargetMs;
  const totalTimeElapsed = totalRemainingMs <= 0;
  const topicProgress =
    topicTargetMs > 0
      ? Math.min(1, topicElapsedMs / topicTargetMs)
      : 1;
  const isConversationTimerRunning =
    Boolean(session) &&
    !session?.ended_at &&
    topicTimerStarted &&
    completionState === "active" &&
    !blocksConversationTimer &&
    !transitionProposal &&
    !aiSpeechActive;
  const timerPausedReason = getTimerPausedReason({
    session,
    topicTimerStarted,
    completionState,
    busyAction,
    transitionProposal,
    aiSpeechActive,
  });
  const remoteMicrophoneConnected =
    remoteMicStatuses.elder.status === "connected" ||
    remoteMicStatuses.caregiver.status === "connected";
  const remoteMicrophonesConnected =
    remoteMicStatuses.elder.status === "connected" &&
    remoteMicStatuses.caregiver.status === "connected";
  const remoteMicrophonesReady =
    remoteMicStatuses.elder.ready === true &&
    remoteMicStatuses.caregiver.ready === true;

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(MICROPHONE_MODE_STORAGE_KEY);
      if (saved === "pc" || saved === "smartphone" || saved === "stereo") {
        microphoneModeRef.current = saved;
        setMicrophoneMode(saved);
      }
    } catch { /* Use smartphone mode when storage is unavailable. */ }
  }, []);

  useEffect(() => {
    if (!session?.dialogue_started_at) return;
    let restoredMode: MicrophoneMode = "smartphone";
    try {
      const saved = window.localStorage.getItem(`${MICROPHONE_MODE_STORAGE_KEY}:${session.id}`);
      if (saved === "pc" || saved === "stereo") restoredMode = saved;
    } catch {}
    microphoneModeRef.current = restoredMode;
    setMicrophoneMode(restoredMode);
  }, [session?.id, session?.dialogue_started_at]);

  useEffect(() => {
    if (!participantIdDraftFromUrl) return;

    const savedParticipantCode = sessionRef.current?.participant_code?.trim() ?? "";
    if (!dialogueStarted && !savedParticipantCode) {
      window.localStorage.setItem(
        PARTICIPANT_ID_DRAFT_STORAGE_KEY,
        participantIdDraftFromUrl,
      );
      setIdDraft(participantIdDraftFromUrl);
    }

    const nextParams = new URLSearchParams(searchParamString);
    nextParams.delete(PARTICIPANT_ID_DRAFT_QUERY_PARAM);
    const nextQuery = nextParams.toString();
    router.replace(nextQuery ? `/session?${nextQuery}` : "/session");
  }, [dialogueStarted, participantIdDraftFromUrl, router, searchParamString]);

  useEffect(() => {
    let ignore = false;

    async function boot() {
      // Updating the URL after creating a session must not reinitialize an in-flight start.
      if (sessionRef.current && (!requestedSessionId || sessionRef.current.id === requestedSessionId)) return;
      try {
        const pendingAutoSessionId = window.localStorage.getItem(STORAGE_KEY);

        if (requestedSessionId) {
          try {
            const restored = await fetchSessionDetail(requestedSessionId);
            if (pendingAutoSessionId !== requestedSessionId) {
              await discardUnusedSession(pendingAutoSessionId);
            }
            if (!ignore) {
              window.localStorage.removeItem(STORAGE_KEY);
              sessionRef.current = restored.session;
              setSession(restored.session);
              setUtterances(restored.utterances);
              setUtteranceTotal(restored.utterance_count);
              restoreTopicTiming(restored.session);
              setStatusText("保存済み");
              setBusyAction(null);
            }

            return;
          } catch (restoreError) {
            if (isSessionNotFoundError(restoreError)) {
              if (pendingAutoSessionId === requestedSessionId) {
                window.localStorage.removeItem(STORAGE_KEY);
              }
              setStatusText("セッションが見つかりません");
              showTemporaryErrorPrompt({
                title: "指定したセッションが見つかりません",
                body: "URLのsessionIdが既に存在しないか、別の環境のセッションを参照しています。/session を開き直して新しいセッションを開始してください。",
                tone: "error",
              });
              setBusyAction(null);
              return;
            } else {
              throw new Error("Failed to restore session");
            }
          }
        }

        if (pendingAutoSessionId) {
          const restored = await restorePendingAutoSession(pendingAutoSessionId);

          if (restored) {
            if (!ignore) {
              sessionRef.current = restored.session;
              setSession(restored.session);
              setUtterances(restored.utterances);
              setUtteranceTotal(restored.utterance_count);
              restoreTopicTiming(restored.session);
              setStatusText("保存済み");
              setBusyAction(null);
            }

            return;
          }
        }

        const created = await startAutoSessionOnce();

        if (!ignore) {
          window.localStorage.setItem(STORAGE_KEY, created.id);
          sessionRef.current = created;
          setSession(created);
          setUtterances([]);
          setUtteranceTotal(0);
          resetTopicTiming();
          if (await handleConnectRemoteMics(created)) setStatusText("保存済み");
          setBusyAction(null);
        }
      } catch {
        if (!ignore) {
          setBusyAction(null);
          setStatusText("接続エラー");
          showTemporaryErrorPrompt({
            title: "セッションを開始できません",
            body: "データベース接続または開発サーバーの状態を確認してください。",
            tone: "error",
          });
        }
      }
    }

    boot();

    return () => {
      ignore = true;
    };
  }, [requestedSessionId, router]);

  useEffect(() => {
    sessionRef.current = session;
  }, [session]);

  useEffect(() => {
    if (isEditingId) return;
    if (participantIdDraftFromUrl) {
      setIdDraft(participantIdDraftFromUrl);
      return;
    }

    const savedParticipantCode = session?.participant_code?.trim() ?? "";
    if (savedParticipantCode) {
      window.localStorage.removeItem(PARTICIPANT_ID_DRAFT_STORAGE_KEY);
      setIdDraft(savedParticipantCode);
      return;
    }

    setIdDraft(window.localStorage.getItem(PARTICIPANT_ID_DRAFT_STORAGE_KEY) ?? "");
  }, [isEditingId, participantIdDraftFromUrl, session?.participant_code]);

  useEffect(() => {
    if (!session?.id) return;

    const source = new EventSource(
      `/api/ai/speech-state/stream?sessionId=${encodeURIComponent(session.id)}`,
    );
    source.onmessage = (event) => {
      try {
        handleRemoteMicRealtimeEvent(JSON.parse(event.data) as RemoteMicRealtimeEvent);
      } catch {}
    };
    source.onerror = () => {
      console.warn("[remote-mic control stream disconnected]", {
        sessionId: session.id,
      });
      setStatusText("制御通信再接続中");
    };

    return () => {
      source.close();
    };
  }, [session?.id]);

  useEffect(() => {
    utterancesRef.current = utterances;
  }, [utterances]);

  useEffect(() => {
    settledLiveTranscriptsRef.current.clear();
  }, [session?.id]);

  useEffect(() => {
    if (!session?.id || session.ended_at) return;
    const sessionId = session.id;
    let disposed = false;
    let checking = false;
    const refresh = async () => {
      if (checking) return;
      checking = true;
      try {
        const status = await fetchFixedRemoteMicStatus(sessionId);
        if (disposed || sessionRef.current?.id !== sessionId) return;
        setRemoteMicSessionMatches(status.sessionMatches);
        setRemoteMicStatuses(status.roles);
      } catch {
        if (!disposed && sessionRef.current?.id === sessionId) setRemoteMicSessionMatches(null);
      } finally {
        checking = false;
      }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), REMOTE_MIC_SESSION_SYNC_MS);
    return () => { disposed = true; window.clearInterval(timer); };
  }, [session?.id, session?.ended_at]);

  useEffect(() => {
    remoteMicStatusesRef.current = remoteMicStatuses;
  }, [remoteMicStatuses]);

  useEffect(() => {
    if (!session?.id || session.ended_at) return;

    const timerId = window.setInterval(() => {
      if (sessionSyncInFlightRef.current) return;

      sessionSyncInFlightRef.current = true;
      void fetchSessionDetail(session.id)
        .then((detail) => {
          if (sessionRef.current?.id !== session.id || topicTransitionInFlightRef.current) return;
          const savedTopicIndex = getSessionTopicIndex(detail.session);
          // A poll started before our PATCH may finish after it. Do not restore its old snapshot.
          if (savedTopicIndex < getSessionTopicIndex(sessionRef.current)) return;
          if (completionState === "active" && savedTopicIndex !== dialogueTimerRef.current!.snapshot().topicIndex) {
            restoreTopicTiming(detail.session);
          }
          sessionRef.current = detail.session;
          const persistedUtterances = markPersistedUtterances(detail.utterances);
          removePersistedLiveTranscripts(persistedUtterances);

          setSession(detail.session);
          setUtterances((current) =>
            limitUtteranceState(
              mergeUtterances(current, persistedUtterances),
            ),
          );
          setUtteranceTotal(detail.utterance_count);
        })
        .catch((error) => {
          if (sessionRef.current?.id !== session.id) return;
          if (!isSessionNotFoundError(error)) return;

          if (requestedSessionId === session.id) {
            setSession(null);
            sessionRef.current = null;
            setStatusText("セッションが見つかりません");
            showTemporaryErrorPrompt({
              title: "指定したセッションが見つかりません",
              body: "URLのsessionIdが既に存在しないか、別の環境のセッションを参照しています。/session を開き直して新しいセッションを開始してください。",
              tone: "error",
            });
            return;
          }

          if (window.localStorage.getItem(STORAGE_KEY) === session.id) {
            window.localStorage.removeItem(STORAGE_KEY);
          }
          sessionRef.current = null;
          setSession(null);
          setUtterances([]);
          setUtteranceTotal(0);
          void startAutoSessionOnce().then((created) => {
            window.localStorage.setItem(STORAGE_KEY, created.id);
            sessionRef.current = created;
            setSession(created);
            resetTopicTiming();
            setStatusText("保存済み");
          });
        })
        .finally(() => {
          sessionSyncInFlightRef.current = false;
        });
    }, REMOTE_MIC_SESSION_SYNC_MS);

    return () => {
      window.clearInterval(timerId);
      sessionSyncInFlightRef.current = false;
    };
  }, [requestedSessionId, session?.id, session?.ended_at, completionState]);

  useEffect(() => {
    promptPanelRef.current = promptPanel;

    if (isRestorablePrompt(promptPanel)) {
      restorablePromptPanelRef.current = promptPanel;
    }
  }, [promptPanel]);

  useEffect(() => {
    return () => {
      clearPromptRestoreTimeout();
      void cancelActiveAiSpeechPlayback();
      void speechPlayerRef.current?.close();
    };
  }, []);

  useEffect(() => {
    if (!session?.id) {
      setDeveloperSlotStates([]);
      setDeveloperSlotControl(null);
      setDeveloperSlotClassificationDebug(null);
      return;
    }

    void refreshDeveloperSlotStates(session.id);
  }, [session?.id, currentTopic.slot_name]);

  async function syncSessionCurrentTopic(
    sessionId: string,
    topic: (typeof DISCUSSION_TOPICS)[number],
    topicIndex: number,
  ) {
    try {
      const data = await patchJson<{ session: SessionInfo }>(
        `/api/session/${encodeURIComponent(sessionId)}`,
        {
          update_current_topic: true,
          current_topic_id: topic.id,
          current_topic_index: topicIndex,
        },
      );
      if (sessionRef.current?.id !== sessionId) throw new Error("Session changed during topic transition");
      setSession(data.session);
      sessionRef.current = data.session;
    } catch (error) {
      console.warn("[session topic sync failed]", {
        sessionId,
        topicId: topic.id,
        topicIndex,
        error,
      });
      throw error;
    }
  }

  useEffect(() => {
    speakerRef.current = normalizeSpeaker(speaker);
    setAudioInputLevels({ A: 0, B: 0 });
  }, [speaker]);

  useEffect(() => {
    sttEnabledRef.current = sttEnabled;
  }, [sttEnabled]);

  useEffect(() => {
    void refreshAudioInputDevices();
  }, []);

  useEffect(() => {
    setRemoteMicStatuses(emptyFixedRemoteMicStatus().roles);
  }, [session?.id, session?.ended_at]);

  useEffect(() => {
    if (microphoneMode !== "smartphone" || !remoteMicrophoneConnected) return;

    stopVoiceAudioInput();
    setAudioInputError("");
  }, [remoteMicrophoneConnected, microphoneMode]);

  useEffect(() => {
    const service = createSingleMicInputService();
    const unsubscribeChunk = service.onChunk((chunk) => {
      const pending = handleVoiceAudioChunk(chunk, "local_voice");
      pendingVoiceChunksRef.current.add(pending);
      void pending.finally(() => pendingVoiceChunksRef.current.delete(pending));
    });
    const unsubscribeLevel = service.onLevel((level) => {
      updateVoiceInputLevel(level);
    });

    voiceInputServiceRef.current = service;

    return () => {
      unsubscribeChunk();
      unsubscribeLevel();
      service.stopVoiceInput();
      voiceInputServiceRef.current = null;
    };
  }, []);

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      const container = logScrollRef.current;

      if (container) {
        container.scrollTo({
          top: container.scrollHeight,
          behavior: "smooth",
        });
      }

      logEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
    });

    return () => window.cancelAnimationFrame(frame);
  }, [latestVisibleConversationKey]);

  const conversationTimerRunningRef = useRef(false);
  useLayoutEffect(() => {
    conversationTimerRunningRef.current = isConversationTimerRunning;
    dialogueTimerRef.current!.setRunning(isConversationTimerRunning);
    publishTimerSnapshot();
  }, [isConversationTimerRunning, session?.id, timerGeneration]);

  useEffect(() => {
    if (!session?.id) return;
    const sessionId = session.id;
    const save = () => {
      if (sessionRef.current?.id === sessionId) publishTimerSnapshot(sessionId);
    };
    const pauseAndSave = () => {
      if (sessionRef.current?.id !== sessionId) return;
      dialogueTimerRef.current!.setRunning(false);
      save();
    };
    const resume = () => {
      dialogueTimerRef.current!.setRunning(conversationTimerRunningRef.current);
      save();
    };
    const timerId = window.setInterval(save, TIMER_TICK_MS);
    window.addEventListener("pagehide", pauseAndSave);
    window.addEventListener("pageshow", resume);
    const saveWhenHidden = () => {
      if (document.visibilityState === "hidden") save();
    };
    document.addEventListener("visibilitychange", saveWhenHidden);
    return () => {
      window.clearInterval(timerId);
      window.removeEventListener("pagehide", pauseAndSave);
      window.removeEventListener("pageshow", resume);
      document.removeEventListener("visibilitychange", saveWhenHidden);
      pauseAndSave();
    };
  }, [session?.id]);

  useEffect(() => {
    if (!session || !topicTimerStarted) return;
    if (completionState !== "active") return;
    if (!isConversationTimerRunning) return;
    if (blocksConversationTimer || transitionProposal) return;
    if (overallEndPromptShown) return;
    if (!totalTimeElapsed) return;

    setOverallEndPromptShown(true);
    showEndConfirmation("Total active dialogue time has reached 30 minutes.");
  }, [
    isConversationTimerRunning,
    blocksConversationTimer,
    completionState,
    overallEndPromptShown,
    session,
    topicTimerStarted,
    totalTimeElapsed,
    transitionProposal,
  ]);

  useEffect(() => {
    if (!session || !topicTimerStarted) return;
    if (completionState !== "active") return;
    if (!isConversationTimerRunning) return;
    if (blocksConversationTimer || transitionProposal) return;
    if (totalTimeElapsed) return;
    if (!maxTimeElapsed) return;
    if (maxTimePromptShownByTopic[currentTopicIndex]) return;

    setMaxTimePromptShownByTopic((current) =>
      current.map((shown, index) =>
        index === currentTopicIndex ? true : shown,
      ),
    );

    if (isLastTopic) {
      showEndConfirmation("The final topic target time has elapsed.");
      return;
    }

    setTransitionProposal({
      reason: "base_time_elapsed",
      suggestedAt: Date.now(),
      topicIndex: currentTopicIndex,
    });
  }, [
    isConversationTimerRunning,
    blocksConversationTimer,
    completionState,
    currentTopicIndex,
    isLastTopic,
    maxTimeElapsed,
    maxTimePromptShownByTopic,
    session,
    topicTimerStarted,
    totalTimeElapsed,
    transitionProposal,
  ]);

  useEffect(() => {
    if (!session || !topicTimerStarted) return;
    if (completionState !== "active") return;
    if (!isConversationTimerRunning) return;
    if (blocksConversationTimer || pushToTalkActive || transitionProposal) return;
    if (maxTimeElapsed) return;
    if (performance.now() < proposalCooldownUntil) return;
    if (decisionPromptShownByTopic[currentTopicIndex]) return;

    if (!decisionTimeElapsed) return;

    setTransitionProposal({
      reason: "base_time_elapsed",
      suggestedAt: Date.now(),
      topicIndex: currentTopicIndex,
    });
    setDecisionPromptShownByTopic((current) =>
      current.map((shown, index) =>
        index === currentTopicIndex ? true : shown,
      ),
    );
  }, [
    isConversationTimerRunning,
    blocksConversationTimer,
    completionState,
    currentTopicIndex,
    decisionPromptShownByTopic,
    decisionTimeElapsed,
    maxTimeElapsed,
    proposalCooldownUntil,
    pushToTalkActive,
    session,
    topicTimerStarted,
    transitionProposal,
  ]);

  useEffect(() => {
    if (isEditingId) {
      window.setTimeout(() => {
        idInputRef.current?.focus();
        idInputRef.current?.select();
      }, 0);
    }
  }, [isEditingId]);

  useEffect(() => {
    function handleKeyDown(event: globalThis.KeyboardEvent) {
      if (event.code !== "Space" || event.repeat) return;
      if (shouldIgnorePushToTalkShortcut(event.target)) return;

      event.preventDefault();
      pushToTalkPressedRef.current = true;
      void beginPushToTalk();
    }

    function handleKeyUp(event: globalThis.KeyboardEvent) {
      if (event.code !== "Space") return;
      if (
        !pushToTalkPressedRef.current &&
        shouldIgnorePushToTalkShortcut(event.target)
      ) {
        return;
      }

      event.preventDefault();
      endPushToTalk();
    }

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("keyup", handleKeyUp);
    const release = () => endPushToTalk();
    const onVisibility = () => { if (document.hidden) release(); };
    window.addEventListener("blur", release);
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keyup", handleKeyUp);
      window.removeEventListener("blur", release);
      document.removeEventListener("visibilitychange", onVisibility);
      release();
    };
  }, [session?.id, busyAction, selectedAudioDeviceId, microphoneMode]);

  useEffect(() => {
    const connection = stereoInputRef.current;
    if (connection && (microphoneMode !== "stereo" || connection.sessionId !== (session?.id ?? null))) {
      connection.service.dispose(); stereoInputRef.current = null;
      setStereoInfo(null); setStereoListening(false); setStereoPending(0); setStereoError(""); setStereoMeter({ left: 0, right: 0 });
    }
  }, [session?.id, microphoneMode]);

  useEffect(() => {
    stereoMountedRef.current = true;
    return () => { stereoMountedRef.current = false; stereoInputRef.current?.service.dispose(); stereoInputRef.current = null; };
  }, []);

  useEffect(() => {
    const connection = stereoInputRef.current;
    if (!connection || microphoneMode !== "stereo") return;
    const allowed = dialogueStarted && !session?.ended_at && completionState === "active" && !busyAction && !aiSpeechActive && !stereoPaused && !stereoBusy && !stereoError;
    const preview = !session?.ended_at && !busyAction && !aiSpeechActive && !stereoBusy && !stereoError && Boolean(stereoInfo) && (!dialogueStarted || stereoPaused);
    let cancelled = false;
    void (async () => {
      setStereoListening(false);
      await connection.service.pause();
      if (cancelled || stereoInputRef.current !== connection) return;
      if (allowed) await connection.service.resume(stereoSettings);
      else if (preview) await connection.service.monitor(stereoSettings.enhancement);
      if (!cancelled && stereoInputRef.current === connection) setStereoListening(connection.service.isListening);
    })().catch(error => { if (!cancelled && stereoInputRef.current === connection) { setStereoError(error.message); setStereoListening(false); } });
    return () => { cancelled = true; void connection.service.pause().catch(() => {}); };
  }, [dialogueStarted, session?.ended_at, completionState, busyAction, aiSpeechActive, stereoPaused, stereoBusy, stereoInfo, stereoSettings, stereoError, microphoneMode]);

  async function prepareSessionStereoInput(forDialogue = false) {
    if (stereoConnectingRef.current) return false;
    const id = sessionRef.current?.id ?? null;
    const requireRecognition = forDialogue || Boolean(sessionRef.current?.dialogue_started_at);
    if (requireRecognition && !id) return false;
    stereoConnectingRef.current = true; setStereoConnecting(true);
    setStereoBusy(true); setStereoListening(false); setStereoError(""); setStereoInfo(null); setStereoMeter({ left: 0, right: 0 });
    try {
      const previous = stereoInputRef.current;
      if (previous) {
        try { await previous.service.pause(); } catch (error) { if (previous.service.pendingCount) throw error; }
        previous.service.dispose(); stereoInputRef.current = null;
      }
      if (requireRecognition) await deactivateFixedRemoteMics();
      if (!stereoMountedRef.current || (sessionRef.current?.id ?? null) !== id || microphoneModeRef.current !== "stereo") return false;
      const service = new SessionStereoInput({
        getContext: () => stereoContextRef.current?.sessionId === id ? stereoContextRef.current : null,
        save: saveStereoUtterance,
        onError: error => { if (stereoInputRef.current?.service === service) { setStereoError(error.message); setStereoListening(false); if (!service.info) setStereoInfo(null); } },
        onPending: count => { if (stereoInputRef.current?.service === service) setStereoPending(count); },
        onMeasurement: measurement => { if (stereoInputRef.current?.service === service) console.info("[stereo timing]", measurement); },
        onTranscriptPending: (id, item) => { if (stereoInputRef.current?.service === service) updateStereoPendingTranscript(id, item); },
        onProcessedMeter: meter => { if (stereoInputRef.current?.service === service) setStereoProcessedMeter(meter); },
        onMeter: meter => { if (stereoInputRef.current?.service === service) setStereoMeter(meter); },
      });
      const connection = { service, sessionId: id }; stereoInputRef.current = connection;
      const info = await service.prepare(stereoDeviceId, { checkRecognition: requireRecognition });
      if (stereoInputRef.current !== connection || (sessionRef.current?.id ?? null) !== id || microphoneModeRef.current !== "stereo") { service.dispose(); return false; }
      setStereoInfo(info); setStereoError(""); return true;
    } catch (error) {
      setStereoError(error instanceof Error ? error.message : "ステレオマイクを確認してください。");
      return false;
    } finally { stereoConnectingRef.current = false; setStereoConnecting(false); setStereoBusy(false); }
  }

  function updateStereoPendingTranscript(id: string, item: SessionStereoSegment | null) {
    const key = `stereo:${id}`;
    if (!item) { removeVoicePendingTranscript(key); return; }
    if (sessionRef.current?.id !== item.context.sessionId) return;
    setLiveTranscripts(current => current[key] ? current : ({
      ...current,
      [key]: { key, sessionId: item.context.sessionId, role: item.segment.speaker,
        streamId: "stereo", transcriptId: id, revision: 0, text: "…", status: "partial", startedAt: item.startedAt },
    }));
  }

  async function saveStereoUtterance(item: SessionStereoSegment) {
    if (sessionRef.current?.id !== item.context.sessionId || microphoneModeRef.current !== "stereo") throw new Error("保存先の対話が切り替わりました。");
    const utterance = await addUtterance(item.context.sessionId, item.segment.speaker, item.text!, {
      startedAt: item.startedAt, endedAt: item.endedAt, source: "local_voice",
      topicId: item.context.topicId, topicIndex: item.context.topicIndex, clientUtteranceId: item.segment.id,
    });
    if (sessionRef.current?.id !== item.context.sessionId) return;
    registerStereoDisplayTiming(item, utterance.id);
    setUtterances(current => syncUtterancesRef(limitUtteranceState([...current.filter(row => row.id !== utterance.id), { ...utterance, persisted: true }].sort(compareUtterancesByTime))));
    markSessionUsed(item.context.sessionId);
    // Refresh the authoritative count too: a lost save response may be retried with the same ID.
    const detail = await fetchSessionDetail(item.context.sessionId);
    if (sessionRef.current?.id === item.context.sessionId) setUtteranceTotal(detail.utterance_count);
  }

  async function retryStereoInput() {
    setStereoBusy(true);
    try { await stereoInputRef.current?.service.retry(); setStereoError(""); }
    catch (error) { setStereoError(error instanceof Error ? error.message : "再試行に失敗しました。"); }
    finally { setStereoBusy(false); }
  }

  async function pauseStereoInput() {
    pauseDialogueTimer();
    setStereoPaused(true); setStereoListening(false); setStereoBusy(true);
    try { await stereoInputRef.current?.service.pause(); }
    catch (error) { setStereoError(error instanceof Error ? error.message : "音声を確定できませんでした。"); }
    finally { setStereoBusy(false); }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (!session || !draft.trim() || completionState !== "active" || session.ended_at) return;

    const text = draft.trim();
    setDraft("");
    setStatusText("保存中");

    setDeveloperSlotClassificationDebug(null);

    try {
      const utterance = await addUtterance(session.id, speaker, text, {
        topicId: currentTopic.id,
        topicIndex: currentTopicIndex,
      });
      if (sessionRef.current?.id !== session.id) return;
      setUtterances((current) =>
        [...current, utterance].slice(-MAX_RENDERED_UTTERANCES),
      );
      setUtteranceTotal((current) => current + 1);
      markSessionUsed(session.id);
      setStatusText("保存済み");
      setSpeaker(speaker === "elder" ? "caregiver" : "elder");
    } catch {
      if (sessionRef.current?.id !== session.id) return;
      setDraft(text);
      setStatusText("保存エラー");
      showTemporaryErrorPrompt({
        title: "発話を保存できません",
        body: "通信状態またはデータベース接続を確認してください。",
        tone: "error",
      });
    }
  }

  async function refreshAudioInputDevices() {
    setAudioInputLoading(true);

    try {
      const devices = await loadAudioInputs({ requestPermission: false });

      setAudioInputDevices(devices);
      setSelectedAudioDeviceId((current) => current || devices[0]?.deviceId || "");
    } catch (error) {
      console.warn("Failed to load audio inputs", error);
      // Listing devices is optional; report errors only when the user starts PC recording.
      setAudioInputDevices([]);
    } finally {
      setAudioInputLoading(false);
    }
  }

  async function handleAudioDeviceChange(deviceId: string) {
    setSelectedAudioDeviceId(deviceId);

    if (!audioInputRunning) return;

    stopVoiceAudioInput();
    await startVoiceAudioInput(deviceId);
  }

  function isSmartphoneMicConnected() {
    return microphoneModeRef.current === "smartphone" && Object.values(remoteMicStatusesRef.current).some((status) => status.status === "connected");
  }

  async function startVoiceAudioInput(deviceId = selectedAudioDeviceId) {
    const service = voiceInputServiceRef.current;
    if (!service || microphoneModeRef.current !== "pc") return false;

    setAudioInputError("");

    try {
      await service.startVoiceInput({ deviceId });
      // A permission prompt can outlive the selected mode or input service.
      if (microphoneModeRef.current !== "pc" || voiceInputServiceRef.current !== service) {
        service.stopVoiceInput();
        return false;
      }
      setAudioInputRunning(true);
      void refreshAudioInputDevices();
      return true;
    } catch (error) {
      console.warn("Voice audio input failed", error);
      setAudioInputRunning(false);
      if (microphoneModeRef.current === "pc") {
        setAudioInputError("PCのマイクを使用できません。ブラウザのマイク使用許可と入力デバイスを確認してください。");
      }
      return false;
    }
  }

  async function beginPushToTalk() {
    const currentSession = sessionRef.current;
    if (!currentSession?.dialogue_started_at || currentSession.ended_at || busyAction) return;
    if (microphoneModeRef.current !== "pc" || aiSpeechPlaybackRef.current || activePlaybackControlRef.current) return;
    if (!voiceInputServiceRef.current || pushToTalkStartingRef.current) return;
    if (pushToTalkActiveRef.current) return;

    pushToTalkStartingRef.current = true;

    try {
      if (!voiceInputServiceRef.current.isRunning()) {
        await startVoiceAudioInput();
      }

      if (!voiceInputServiceRef.current.isRunning()) return;
      if (!pushToTalkPressedRef.current || microphoneModeRef.current !== "pc" ||
          sessionRef.current?.id !== currentSession.id || sessionRef.current.ended_at ||
          aiSpeechPlaybackRef.current || activePlaybackControlRef.current) return;

      const activeSpeaker = toAudioSpeaker(speakerRef.current);
      voiceInputServiceRef.current.startCapture(activeSpeaker);
      if (!voiceInputServiceRef.current.isCapturing()) return;
      const key = `pc:${currentSession.id}:${crypto.randomUUID()}`;
      pcRecordingRef.current = { key, sessionId: currentSession.id, role: normalizeSpeaker(activeSpeaker) };
      publishNonverbalSignal({ sessionId: currentSession.id, capturedAt: performance.now(), event: { eventType: "mic_unavailable_end", role: normalizeSpeaker(activeSpeaker), tEndMs: null, timeMethod: "capture_state", status: "observed", topicId: null, topicIndex: null, playbackId: null, promptEventId: null, utteranceId: null } });
      setLiveTranscripts((current) => ({
        ...current,
        [key]: {
          key, sessionId: currentSession.id, role: normalizeSpeaker(activeSpeaker),
          streamId: "pc", transcriptId: key, revision: 0, text: "…", status: "partial",
          startedAt: new Date().toISOString(),
        },
      }));
      pushToTalkActiveRef.current = true;
      setPushToTalkActive(true);
    } catch {
      endPushToTalk();
      setAudioInputError("PCマイクの録音を開始できませんでした。入力デバイスを確認してください。");
    } finally {
      pushToTalkStartingRef.current = false;
    }
  }

  function endPushToTalk() {
    pushToTalkPressedRef.current = false;
    const recording = pcRecordingRef.current;
    if (recording && pushToTalkActiveRef.current) publishNonverbalSignal({ sessionId: recording.sessionId, capturedAt: performance.now(), event: { eventType: "mic_unavailable_start", role: recording.role, tEndMs: null, timeMethod: "capture_state", status: "observed", topicId: null, topicIndex: null, playbackId: null, promptEventId: null, utteranceId: null } });
    const stopped = voiceInputServiceRef.current?.stopCapture();
    void Promise.resolve(stopped).then(() => {
      // A valid audio chunk takes ownership of the bubble during recognition.
      // Very short recordings produce no chunk and must remove it here.
      if (recording && pcRecordingRef.current?.key === recording.key) {
        pcRecordingRef.current = null;
        removeVoicePendingTranscript(recording.key);
      }
    });
    pushToTalkActiveRef.current = false;
    setPushToTalkActive(false);
    setAudioInputLevels({ A: 0, B: 0 });
  }

  function stopVoiceAudioInput() {
    endPushToTalk();
    voiceInputServiceRef.current?.stopVoiceInput();
    setAudioInputRunning(false);
    setAudioInputLevels({ A: 0, B: 0 });
  }

  function updateVoiceInputLevel(level: SingleMicInputLevel) {
    const normalizedLevel = Math.min(1, Math.max(level.rms * 8, level.peak));
    const activeSpeaker = toAudioSpeaker(speakerRef.current);

    setAudioInputLevels({
      A: activeSpeaker === "A" ? normalizedLevel : 0,
      B: activeSpeaker === "B" ? normalizedLevel : 0,
    });
  }

  function removeVoicePendingTranscript(key: string) {
    setLiveTranscripts((current) => {
      if (!current[key]) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  }

  async function handleVoiceAudioChunk(
    chunk: SingleMicAudioChunk,
    source: Extract<TopicTimerStartSource, "local_voice" | "remote_voice">,
  ) {
    const currentSession = sessionRef.current;
    const recording = source === "local_voice" ? pcRecordingRef.current : null;
    if (recording) pcRecordingRef.current = null;
    const pendingKey = source === "local_voice"
      ? recording?.key ?? `pc:${currentSession?.id}:${chunk.startedAt}:${chunk.sequence}`
      : null;
    if (recording && recording.sessionId !== currentSession?.id) {
      removeVoicePendingTranscript(recording.key);
      return;
    }
    console.info("[pc-stt] eligibility", {
      hasSession: Boolean(currentSession),
      blobSize: chunk.blob.size,
      sttEnabled: sttEnabledRef.current,
      speaker: chunk.speaker,
    });

    if (!currentSession || chunk.blob.size < 512 || !sttEnabledRef.current) {
      console.warn("[pc-stt] chunk skipped before stt", {
        hasSession: Boolean(currentSession),
        blobSize: chunk.blob.size,
        sttEnabled: sttEnabledRef.current,
        speaker: chunk.speaker,
      });
      if (pendingKey) removeVoicePendingTranscript(pendingKey);
      return;
    }

    // The microphone listener is registered once. Snapshot the saved topic before recognition.
    const topicIndex = getSessionTopicIndex(currentSession);
    const topicId = DISCUSSION_TOPICS[topicIndex].id;

    try {
      if (pendingKey) {
        setLiveTranscripts((current) => current[pendingKey] ? current : ({
          ...current,
          [pendingKey]: {
            key: pendingKey,
            sessionId: currentSession.id,
            role: normalizeSpeaker(chunk.speaker),
            streamId: "pc",
            transcriptId: pendingKey,
            revision: 0,
            text: "…",
            status: "partial",
            startedAt: new Date(chunk.startedAt).toISOString(),
          },
        }));
      }
      setStatusText("PC音声を文字起こし中");
      console.info("[pc-stt] transcription request", {
        speaker: chunk.speaker,
        blobSize: chunk.blob.size,
        mimeType: chunk.blob.type || chunk.mimeType,
        sequence: chunk.sequence,
      });
      const data = await sendAudioChunkToStt(
        chunk.speaker,
        chunk.blob,
        chunk.mimeType,
        chunk.sequence,
      );

      console.info("[pc-stt] transcription result", {
        speaker: chunk.speaker,
        skipped: Boolean(data.skipped),
        transcriptLength: data.transcript?.length ?? 0,
      });

      const transcript = data.transcript?.trim();
      if (!transcript) {
        if (sessionRef.current?.id !== currentSession.id) return;
        setStatusText(data.skipped ? "音声区間をスキップ" : "発話なし");
        return;
      }

      const utterance = await addUtterance(
        currentSession.id,
        data.speaker ?? normalizeSpeaker(chunk.speaker),
        transcript,
        {
          startedAt: new Date(chunk.startedAt).toISOString(),
          endedAt: new Date(chunk.endedAt).toISOString(),
          source,
          topicId,
          topicIndex,
        },
      );
      if (sessionRef.current?.id !== currentSession.id) return;
      setUtterances((current) =>
        syncUtterancesRef(limitUtteranceState(
          [...current, { ...utterance, persisted: true }].sort(compareUtterancesByTime),
        )),
      );
      setUtteranceTotal((current) => current + 1);
      markSessionUsed(currentSession.id);
      setStatusText("保存済み");
      if (source === "local_voice") {
        setSpeaker(normalizeSpeaker(utterance.speaker) === "elder" ? "caregiver" : "elder");
      }
    } catch (error) {
      console.warn("Voice audio transcription failed", error);
      if (sessionRef.current?.id === currentSession.id && !isSmartphoneMicConnected()) {
        setAudioInputError(error instanceof Error ? error.message : "PCの音声入力を確認してください。");
      }
    } finally {
      if (pendingKey) {
        removeVoicePendingTranscript(pendingKey);
      }
    }
  }

  function getAudioAwareSavedStatus() {
    return "保存済み";
  }

  function syncUtterancesRef(utterances: Utterance[]) {
    utterancesRef.current = utterances;

    return utterances;
  }

  function removePersistedLiveTranscripts(persistedUtterances: Utterance[]) {
    const persistedRemoteKeys = new Set(
      persistedUtterances
        .filter(
          (utterance) =>
            utterance.remote_stream_id &&
            utterance.remote_transcript_id &&
            isSpeaker(utterance.speaker),
        )
        .map((utterance) =>
          createLiveTranscriptKey({
            sessionId: utterance.session_id ?? sessionRef.current?.id ?? "",
            role: normalizeSpeaker(utterance.speaker),
            streamId: utterance.remote_stream_id ?? "",
            transcriptId: utterance.remote_transcript_id ?? "",
          }),
        ),
    );
    const persistedSourceGroupIds = new Set(
      persistedUtterances
        .filter((utterance) => !utterance.remote_stream_id)
        .map((utterance) => utterance.source_group_id?.trim())
        .filter((sourceGroupId): sourceGroupId is string => Boolean(sourceGroupId)),
    );
    if (persistedRemoteKeys.size === 0 && persistedSourceGroupIds.size === 0) return;
    for (const key of persistedRemoteKeys) settledLiveTranscriptsRef.current.add(key);

    setLiveTranscripts((current) => {
      let changed = false;
      const next = { ...current };

      for (const [key, transcript] of Object.entries(current)) {
        if (
          persistedRemoteKeys.has(key) ||
          persistedSourceGroupIds.has(transcript.transcriptId)
        ) {
          delete next[key];
          changed = true;
        }
      }

      return changed ? next : current;
    });
  }

  async function commitLocalPendingUtterances() {
    if (pendingCommitPromiseRef.current) {
      return pendingCommitPromiseRef.current;
    }

    const run = async () => {
      const currentSession = sessionRef.current;
      if (!currentSession) return;

      const pending = utterancesRef.current
        .filter(isUnpersistedUtterance)
        .sort(compareUtterancesByTime);

      for (const localUtterance of pending) {
        if (!isUnpersistedUtterance(localUtterance)) continue;

        const saved = await addUtterance(
          currentSession.id,
          normalizeSpeaker(String(localUtterance.speaker)),
          localUtterance.text,
          {
            startedAt: localUtterance.captured_started_at ?? localUtterance.created_at,
            endedAt: localUtterance.captured_ended_at ?? localUtterance.created_at,
            source: "local_voice",
            topicId: localUtterance.topic_id ?? currentTopic.id,
            topicIndex: localUtterance.topic_index ?? currentTopicIndex,
          },
        );

        if (sessionRef.current?.id !== currentSession.id) return;
        setUtterances((current) => {
          const next = current.map((utterance) =>
            utterance.id === localUtterance.id
              ? { ...saved, persisted: true }
              : utterance,
          );
          utterancesRef.current = next;

          return next;
        });
        setUtteranceTotal((current) => current + 1);
      }
    };

    pendingCommitPromiseRef.current = run().finally(() => {
      pendingCommitPromiseRef.current = null;
    });

    return pendingCommitPromiseRef.current;
  }

  async function handleUpdateUtterance(
    utteranceId: string,
    nextText: string,
  ) {
    if (!sessionRef.current || completionState !== "active" || sessionRef.current.ended_at) throw new Error("議事録生成中・終了後は会話ログを編集できません。");
    const actionSessionId = sessionRef.current?.id;
    const text = nextText.trim();
    if (!text) throw new Error("本文を入力してください。");

    setStatusText("保存中");

    return utteranceEditsRef.current.save(actionSessionId, utteranceId, async () => {
      try {
        if (isUnpersistedUtteranceId(utteranceId)) {
          setUtterances((current) =>
            syncUtterancesRef(current.map((utterance) =>
              utterance.id === utteranceId
                ? { ...utterance, text }
                : utterance,
            )),
          );
          setStatusText("表示済み（未保存）");
          return;
        }

        const updated = await updateUtterance(utteranceId, text);
        if (sessionRef.current?.id !== actionSessionId) return;
        setUtterances((current) =>
          syncUtterancesRef(current.map((utterance) =>
            utterance.id === utteranceId
              ? { ...utterance, text: updated.text, updated_at: updated.updated_at }
              : utterance,
          )),
        );
        setStatusText(getAudioAwareSavedStatus());
      } catch (error) {
        if (sessionRef.current?.id === actionSessionId) setStatusText("保存エラー");
        throw error;
      }
    });
  }

  function handleCancelUtteranceEdit(utteranceId: string) {
    const sessionId = sessionRef.current?.id;
    if (sessionId) utteranceEditsRef.current.cancel(sessionId, utteranceId);
  }

  async function handleDeleteUtterance(utteranceId: string) {
    if (completionState !== "active" || sessionRef.current?.ended_at) throw new Error("議事録生成中・終了後は会話ログを編集できません。");
    const actionSessionId = sessionRef.current?.id;
    const confirmed = window.confirm(t("この発話を削除しますか？"));
    if (!confirmed) return;

    setStatusText("保存中");

    try {
      if (isUnpersistedUtteranceId(utteranceId)) {
        setUtterances((current) =>
          syncUtterancesRef(
            current.filter((utterance) => utterance.id !== utteranceId),
          ),
        );
        setStatusText(getAudioAwareSavedStatus());
        return;
      }

      await deleteUtterance(utteranceId);
      if (sessionRef.current?.id !== actionSessionId) return;
      setUtterances((current) =>
        current.filter((utterance) => utterance.id !== utteranceId),
      );
      setUtteranceTotal((current) => Math.max(0, current - 1));
      setStatusText(getAudioAwareSavedStatus());
    } catch (error) {
      if (sessionRef.current?.id !== actionSessionId) return;
      setStatusText("保存エラー");
      throw error;
    }
  }

  function clearPromptRestoreTimeout() {
    if (promptRestoreTimeoutRef.current === null) return;

    window.clearTimeout(promptRestoreTimeoutRef.current);
    promptRestoreTimeoutRef.current = null;
  }

  function schedulePromptRestore(
    visiblePrompt: PromptPanelState,
    restorePrompt: PromptPanelState | null,
    delayMs = PROMPT_STATUS_RESTORE_DELAY_MS,
  ) {
    clearPromptRestoreTimeout();
    if (!restorePrompt) return;

    promptRestoreTimeoutRef.current = window.setTimeout(() => {
      promptRestoreTimeoutRef.current = null;

      if (promptPanelRef.current !== visiblePrompt) return;

      setPromptPanel(restorePrompt);
    }, delayMs);
  }

  function showTemporaryErrorPrompt(
    errorPrompt: PromptPanelState,
    restorePrompt: PromptPanelState | null = restorablePromptPanelRef.current,
  ) {
    setPromptPanel(errorPrompt);
    schedulePromptRestore(
      errorPrompt,
      restorePrompt,
      PROMPT_ERROR_RESTORE_DELAY_MS,
    );
  }

  function applyAiQuestionProcessingState(data: AiQuestionResponse) {
    const latestSlotRevision =
      typeof data.topic_processing?.slotRevision === "number"
        ? data.topic_processing.slotRevision
        : data.processing?.slotRevision;
    latestProcessingSlotRevisionRef.current =
      typeof latestSlotRevision === "number"
        ? latestSlotRevision
        : latestProcessingSlotRevisionRef.current;

    if (data.processing?.processingStatus) {
      setAiProcessingStatus(data.processing.processingStatus);
    }
  }
  function setPlaybackControlValue(next: ActivePlaybackControl | null) {
    if (next && next.phase !== "idle") pauseDialogueTimer();
    activePlaybackControlRef.current = next;
    setActivePlaybackControl(next);
  }

  function updatePlaybackControlValue(
    updater: (
      current: ActivePlaybackControl | null,
    ) => ActivePlaybackControl | null,
  ) {
    const next = updater(activePlaybackControlRef.current);
    setPlaybackControlValue(next);
  }

  function handleRemoteMicRealtimeEvent(event: RemoteMicRealtimeEvent) {
    if (
      event.type === "transcript.partial" ||
      event.type === "transcript.final"
    ) {
      applyLiveTranscriptEvent(event);
      return;
    }

    if (event.type === "transcript.discarded") {
      discardLiveTranscriptEvent(event);
      return;
    }

    if (
      event.type === "mic.reconnecting" ||
      event.type === "mic.reconnected" ||
      event.type === "mic.reconnect_failed"
    ) {
      applyRemoteMicConnectionEvent(event);
      return;
    }

    return;
  }

  function applyLiveTranscriptEvent(event: LiveTranscriptEvent) {
    if (event.sessionId !== sessionRef.current?.id) return;
    if (!event.streamId || !event.transcriptId || !event.text.trim()) return;

    const key = trackLiveTranscriptEvent(settledLiveTranscriptsRef.current, event);
    if (!key) return;
    setLiveTranscripts((current) => {
      const existing = current[key];
      if (existing?.status === "final" && event.type === "transcript.partial") {
        return current;
      }
      if (existing && event.revision <= existing.revision) return current;

      return {
        ...current,
        [key]: {
          key,
          sessionId: event.sessionId,
          role: event.role,
          streamId: event.streamId,
          transcriptId: event.transcriptId,
          revision: event.revision,
          text: event.text,
          status: event.type === "transcript.final" ? "final" : "partial",
          startedAt: event.startedAt,
          firstPartialAt: event.firstPartialAt,
          finalizedAt: event.finalizedAt,
        },
      };
    });
  }

  function discardLiveTranscriptEvent(
    event: Extract<RemoteMicRealtimeEvent, { type: "transcript.discarded" }>,
  ) {
    if (event.sessionId !== sessionRef.current?.id) return;
    const key = trackLiveTranscriptEvent(settledLiveTranscriptsRef.current, event);
    if (!key) return;

    setLiveTranscripts((current) => {
      if (!current[key] || current[key].status === "final") return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  }

  function applyRemoteMicConnectionEvent(
    event: Extract<
      RemoteMicRealtimeEvent,
      { type: "mic.reconnecting" | "mic.reconnected" | "mic.reconnect_failed" }
    >,
  ) {
    if (event.sessionId !== sessionRef.current?.id) return;

    setRemoteMicStatuses((current) => ({
        ...current,
        [event.role]: {
          ...current[event.role],
          status: event.type === "mic.reconnect_failed" ? "disconnected" : "connected",
          ready: event.type === "mic.reconnected",
          readyReason:
            event.type === "mic.reconnected"
              ? null
              : event.type === "mic.reconnecting"
                ? "capture_not_listening"
                : "realtime_not_connected",
          realtimeConnected: event.type === "mic.reconnected",
          captureState:
            event.type === "mic.reconnecting"
              ? "reconnecting"
            : event.type === "mic.reconnected"
              ? event.captureState
              : "error",
        reconnectAttempt:
          event.type === "mic.reconnecting" ? event.attempt : undefined,
        reconnectReason:
          event.type === "mic.reconnecting" || event.type === "mic.reconnect_failed"
            ? event.reason
            : null,
      },
    }));
  }
  function setPlaybackPhase(
    playbackId: string,
    phase: SpeechPhase,
    revision?: number,
  ) {
    updatePlaybackControlValue((current) =>
      current?.playbackId === playbackId
        ? {
            ...current,
            phase,
            revision: revision ?? current.revision,
          }
        : current,
    );
  }
  function getConnectedRemoteMicRoles(): SpeakerRole[] {
    if (microphoneModeRef.current !== "smartphone") return [];
    return (["elder", "caregiver"] as const).filter(
      (role) => remoteMicStatusesRef.current[role]?.status === "connected",
    );
  }

  async function waitForRemoteMicCaptureState(input: {
    sessionId: string;
    captureState: "suppressed" | "listening";
    targetRoles: SpeakerRole[];
  }): Promise<{ ok: true } | { ok: false; roles: SpeakerRole[]; reason: RemoteMicControlIssueReason }> {
    if (input.targetRoles.length === 0) return { ok: true };

    const deadline = Date.now() + REMOTE_MIC_CONTROL_STATE_TIMEOUT_MS;
    let latestStatuses = remoteMicStatusesRef.current;

    while (Date.now() <= deadline) {
      try {
        const status = await fetchFixedRemoteMicStatus(input.sessionId);
        latestStatuses = status.roles;
        setRemoteMicStatuses(status.roles);
      } catch (error) {
        console.warn("[remote-mic shared state refresh failed]", {
          sessionId: input.sessionId,
          captureState: input.captureState,
          error,
        });
        return {
          ok: false,
          roles: input.targetRoles,
          reason: "state_update_failed",
        };
      }

      const issue = getRemoteMicControlIssue(latestStatuses, input);
      if (!issue) return { ok: true };
      if (isTerminalRemoteMicControlIssue(issue.reason)) return issue;

      await sleep(REMOTE_MIC_CONTROL_STATE_POLL_MS);
    }

    return getRemoteMicControlIssue(latestStatuses, input) ?? { ok: true };
  }

  async function refreshPersistedConversation(sessionId: string) {
    const detail = await fetchSessionDetail(sessionId);
    if (sessionRef.current?.id !== sessionId) {
      return { ...detail, utterances: markPersistedUtterances(detail.utterances) };
    }

    const persistedUtterances = markPersistedUtterances(detail.utterances);
    removePersistedLiveTranscripts(persistedUtterances);
    setSession(detail.session);
    sessionRef.current = detail.session;
    setUtterances(syncUtterancesRef(limitUtteranceState(persistedUtterances)));
    setUtteranceTotal(detail.utterance_count);

    return { ...detail, utterances: persistedUtterances };
  }
  async function withPersistedConversation<T>(sessionId: string, run: () => Promise<T>) {
    await stereoInputRef.current?.service.pause();
    await voiceInputServiceRef.current?.stopCapture();
    await Promise.all([...pendingVoiceChunksRef.current]);
    await waitForUtteranceEdits(sessionId);
    await commitLocalPendingUtterances();
    return withTranscriptDrain({
      sessionId,
      isCurrent: () => sessionRef.current?.id === sessionId,
      onPending: () => setStatusText("文字起こしの確定を待っています"),
      run: async () => {
        await waitForUtteranceEdits(sessionId);
        await refreshPersistedConversation(sessionId);
        if (sessionRef.current?.id !== sessionId) throw new TranscriptDrainError("対話セッションが切り替わりました。");
        return run();
      },
    });
  }

  async function waitForUtteranceEdits(sessionId: string) {
    try {
      await utteranceEditsRef.current.wait(sessionId);
    } catch {
      throw new TranscriptDrainError("発話の訂正を保存できていません。会話ログで保存を再試行してから操作してください。");
    }
    if (sessionRef.current?.id !== sessionId) throw new TranscriptDrainError("対話セッションが切り替わりました。");
  }

  function showRemoteMicControlError(
    title: string,
    roles: SpeakerRole[],
    reason: RemoteMicControlIssueReason,
  ) {
    setStatusText("マイク制御エラー");
    setRemoteMicControlNotice({
      title,
      roles,
      reason,
    });
  }

  function revealQuestion(questionId: string | undefined, failure?: string) {
    const presentation = questionPresentationRef.current;
    if (!questionId || presentation?.questionId !== questionId || presentation.sessionId !== sessionRef.current?.id || presentation.topicId !== currentTopicRef.current) return;
    clearPromptRestoreTimeout();
    flushSync(() => {
      setPromptPanel(presentation.prompt);
      setSpeechNotice(failure ?? "");
    });
    setStatusText(failure ? "質問を表示しました（音声を再生できませんでした）" : "AI質問に沿ってお話しください");
  }

  function presentGeneratedQuestion(questionId: string, text: string, topicId: string, title: string, questionLanguage: Language = "ja") {
    const sessionId = sessionRef.current?.id;
    if (!sessionId) return;
    if (!text.trim()) throw new Error("next_question_unavailable");
    // This immutable final text is shared by display, first playback and retries.
    const prompt: PromptPanelState = { title, body: text.trim(), tone: "question", questionId, sessionId, topicId, contentLanguage: questionLanguage };
    questionPresentationRef.current = { sessionId, topicId, questionId, prompt };
    console.info("[question timing]", { questionId, stage: "generation_complete", at: new Date().toISOString(), monotonicMs: performance.now() });
    setSpeechNotice("");
    if (!questionReadAloud) { revealQuestion(questionId); return; }
    setPromptPanel({ title: "AI質問", body: "", tone: "status" });
    setStatusText("");
    void playSpokenContent({ contentType: "question", topicId, questionId, language: questionLanguage, text: prompt.body, preparedAudioUsed: false });
  }

  async function playSpokenContent(input: SpokenContentRequest) {
    const currentSession = sessionRef.current;
    const text = input.text.trim();
    if (input.questionId && (questionPresentationRef.current?.questionId !== input.questionId || questionPresentationRef.current.sessionId !== currentSession?.id)) return;
    if (!currentSession || !text) {
      return;
    }
    if (aiSpeechPlaybackRef.current || activePlaybackControlRef.current) {
      pendingSpokenContentRef.current = input;
      return;
    }

    const playbackId = crypto.randomUUID();
    const requestedAt = new Date().toISOString();
    let mutePreparedAt: string | null = null;
    let playbackStartedAt: string | null = null;
    let playbackEndedAt: string | null = null;
    let micsResumedAt: string | null = null;
    let playbackStatus: PlaybackStatus = "failed";
    let playbackErrorCode: string | null = null;
    let releaseRevision: number | null = null;
    let speechStateStarted = false;
    let ackTargetRoles: SpeakerRole[] = [];
    endPushToTalk();
    aiSpeechPlaybackRef.current = {
      sessionId: currentSession.id,
      playbackId,
      contentType: input.contentType,
      topicId: input.topicId,
    };
    setRetryableSpokenContent(null);
    setPlaybackControlValue({
      playbackId,
      contentType: input.contentType,
      phase: "preparing-mute",
      revision: null,
    });

    try {
      const { prepareRevision, suppressed } = await withPersistedConversation(currentSession.id, async () => {
        if (aiSpeechPlaybackRef.current?.playbackId !== playbackId || sessionRef.current?.id !== currentSession.id) {
          throw new Error("読み上げは中止されました。");
        }
        setRemoteMicControlNotice(null);
        // Even a lost response may have started the server-side pause.
        speechStateStarted = true;
        const startResponse = await updateAiSpeechState({
          sessionId: currentSession.id,
          action: "start",
          playbackId,
          contentType: input.contentType,
          expectedEndAt: new Date(Date.now() + 105000).toISOString(),
        });
        if (aiSpeechPlaybackRef.current?.playbackId !== playbackId || sessionRef.current?.id !== currentSession.id) throw new Error("読み上げは中止されました。");
        const prepareRevision = getAiSpeechStateRevision(startResponse);
        if (prepareRevision === null) throw new Error("remote_mic_prepare_revision_missing");
        setPlaybackPhase(playbackId, "preparing-mute", prepareRevision);
        ackTargetRoles = getConnectedRemoteMicRoles();
        const suppressed = await waitForRemoteMicCaptureState({
          sessionId: currentSession.id,
          captureState: "suppressed",
          targetRoles: ackTargetRoles,
        });
        return { prepareRevision, suppressed };
      });
      if (aiSpeechPlaybackRef.current?.playbackId !== playbackId || sessionRef.current?.id !== currentSession.id) return;
      if (suppressed.ok === false) {
        playbackStatus = "not_started";
        playbackErrorCode = suppressed.reason;
        showRemoteMicControlError(
          "スマートフォンマイクの一時停止を確認できませんでした",
          suppressed.roles,
          suppressed.reason,
        );
        if (input.questionId) revealQuestion(input.questionId, "マイクの一時停止を確認できず、音声を再生できませんでした。マイクの状態を確認して再試行してください。");
        setPlaybackPhase(playbackId, "error");
        return;
      }
      mutePreparedAt = new Date().toISOString();
      setPlaybackPhase(playbackId, "ready-to-play", prepareRevision);
      if (aiSpeechPlaybackRef.current?.playbackId !== playbackId || sessionRef.current?.id !== currentSession.id) {
        playbackStatus = "cancelled";
        return;
      }
      const speechResult = await getSpeechPlayer().play({
        sessionId: currentSession.id, playbackId, questionId: input.questionId, language: input.language, text,
        onTiming: (stage, at) => console.info("[question timing]", { questionId: input.questionId ?? null, playbackId, stage, at, monotonicMs: performance.now() }),
        onStart: (startedAt) => {
          if (aiSpeechPlaybackRef.current?.playbackId !== playbackId || sessionRef.current?.id !== currentSession.id) return;
          if (input.questionId && (questionPresentationRef.current?.questionId !== input.questionId || currentTopicRef.current !== input.topicId)) return;
          const audioStartedAt = performance.now();
          if (input.questionId) revealQuestion(input.questionId);
          playbackStartedAt = startedAt; setPlaybackPhase(playbackId, "playing", prepareRevision);
          publishNonverbalSignal({ sessionId: currentSession.id, capturedAt: audioStartedAt, event: { eventType: "ai_audio_start", presentationKind: input.contentType === "topic" ? "theme" : "question", role: null, tEndMs: null, timeMethod: "audio_start_proxy", status: "observed", topicId: input.topicId || null, topicIndex: null, playbackId, promptEventId: null, questionId: input.questionId, utteranceId: null } });
        },
      });
      if (aiSpeechPlaybackRef.current?.playbackId !== playbackId || sessionRef.current?.id !== currentSession.id) return;
      publishNonverbalSignal({ sessionId: currentSession.id, capturedAt: performance.now(), event: { eventType: "ai_audio_end", presentationKind: input.contentType === "topic" ? "theme" : "question", role: null, tEndMs: null, timeMethod: "audio_ended_proxy", status: speechResult.status, topicId: input.topicId || null, topicIndex: null, playbackId, promptEventId: null, questionId: input.questionId, utteranceId: null } });
      playbackStartedAt = speechResult.startedAt;
      playbackEndedAt = speechResult.endedAt;
      playbackStatus = speechResult.status;
      playbackErrorCode = speechResult.errorCode;
      if (speechResult.status === "failed") {
        if (input.questionId) revealQuestion(input.questionId, speechResult.errorMessage || "音声を再生できませんでした。再生ボタンで再試行できます。");
        else showTemporaryErrorPrompt({ title: "読み上げに失敗しました", body: speechResult.errorMessage || "もう一度読み上げてください。", tone: "error" });
      }
    } catch (error) {
      if (aiSpeechPlaybackRef.current?.playbackId !== playbackId || sessionRef.current?.id !== currentSession.id) return;
      playbackStatus = "failed";
      if (input.questionId) revealQuestion(input.questionId, "音声を再生できませんでした。再生ボタンで再試行できます。");
      if (!input.questionId && error instanceof TranscriptDrainError) {
        showTemporaryErrorPrompt({ title: "読み上げを開始できません", body: error.message, tone: "error" });
      }
      playbackErrorCode =
        error instanceof Error ? error.name || error.message : "playback_failed";
      console.warn("[ai speech playback failed]", {
        sessionId: currentSession.id,
        contentType: input.contentType,
        topicId: input.topicId,
        playbackId,
        playbackErrorCode,
      });
      setPlaybackPhase(playbackId, "error");
    } finally {
      if (aiSpeechPlaybackRef.current?.playbackId !== playbackId || sessionRef.current?.id !== currentSession.id) {
        // Cancellation can arrive before the start request finishes. Release
        // that late start too; the server ignores releases for newer playback.
        if (speechStateStarted) {
          await updateAiSpeechState({
            sessionId: currentSession.id, action: "cancel", playbackId,
            contentType: input.contentType,
          }).catch(() => undefined);
        }
        return;
      }
      if (input.questionId && playbackStatus !== "completed" && playbackStatus !== "cancelled") {
        // Also covers failures before the player was reached (microphone preparation).
        setRetryableSpokenContent(input);
      }
      playbackEndedAt = playbackEndedAt ?? new Date().toISOString();
      if (microphoneModeRef.current === "stereo" && playbackStartedAt) {
        await new Promise(resolve => window.setTimeout(resolve, 800));
        if (aiSpeechPlaybackRef.current?.playbackId !== playbackId || sessionRef.current?.id !== currentSession.id) return;
      }

      if (speechStateStarted) {
        setPlaybackPhase(
          playbackId,
          playbackStatus === "completed" ? "echo-guard" : "resuming",
        );
        const releaseResponse = await updateAiSpeechState({
          sessionId: currentSession.id,
          action: playbackStatus === "completed" ? "end" : "cancel",
          playbackId,
          contentType: input.contentType,
        }).catch((error) => {
          console.warn("[ai speech-state release failed]", error);
          return null;
        });
        if (aiSpeechPlaybackRef.current?.playbackId !== playbackId || sessionRef.current?.id !== currentSession.id) return;
        releaseRevision = getAiSpeechStateRevision(releaseResponse);
        if (releaseRevision === null) {
          playbackErrorCode = playbackErrorCode ?? "speech_state_release_failed";
          setPlaybackPhase(playbackId, "error");
          showRemoteMicControlError(
            "スマートフォンマイクの復帰指示に失敗しました",
            ["elder", "caregiver"],
            "state_update_failed",
          );
          await logAiSpeechPlayback({
            sessionId: currentSession.id,
            playbackId,
            contentType: input.contentType,
            text,
            topicId: input.topicId,
            requestedAt,
            mutePreparedAt,
            playbackStartedAt,
            playbackEndedAt,
            micsResumedAt,
            playbackStatus,
            playbackErrorCode,
            preparedAudioUsed: input.preparedAudioUsed,
            speechEngine: input.language === "en" ? "kokoro" : "voicevox",
          });
          if (aiSpeechPlaybackRef.current?.playbackId !== playbackId || sessionRef.current?.id !== currentSession.id) return;
          setPlaybackControlValue(null);
          aiSpeechPlaybackRef.current = null;
          schedulePendingSpokenContent(currentSession.id);
          return;
        }
        const resumed = await waitForRemoteMicCaptureState({
          sessionId: currentSession.id,
          captureState: "listening",
          targetRoles: ackTargetRoles,
        });
        if (aiSpeechPlaybackRef.current?.playbackId !== playbackId || sessionRef.current?.id !== currentSession.id) return;
        if (resumed.ok === false) {
          playbackErrorCode = playbackErrorCode ?? resumed.reason;
          showRemoteMicControlError(
            "スマートフォンマイクの復帰を確認できませんでした",
            resumed.roles,
            resumed.reason,
          );
        } else {
          micsResumedAt = new Date().toISOString();
          setRemoteMicControlNotice(null);
        }

        await logAiSpeechPlayback({
          sessionId: currentSession.id,
          playbackId,
          contentType: input.contentType,
          text,
          topicId: input.topicId,
          requestedAt,
          mutePreparedAt,
          playbackStartedAt,
          playbackEndedAt,
          micsResumedAt,
          playbackStatus,
          playbackErrorCode,
          preparedAudioUsed: input.preparedAudioUsed,
          speechEngine: input.language === "en" ? "kokoro" : "voicevox",
        });
        if (aiSpeechPlaybackRef.current?.playbackId !== playbackId || sessionRef.current?.id !== currentSession.id) return;
        setPlaybackControlValue(null);
      } else {
        setPlaybackControlValue(null);
      }

      aiSpeechPlaybackRef.current = null;
      setRetryableSpokenContent(
        playbackStatus === "completed" ? null : input,
      );
      schedulePendingSpokenContent(currentSession.id);
    }
  }

  function getSpeechPlayer() {
    if (!speechPlayerRef.current) speechPlayerRef.current = new RealtimeSpeechPlayer();
    return speechPlayerRef.current;
  }

  function primeRealtimeSpeech(contentLanguage: Language = getLanguage()) { getSpeechPlayer().prime(contentLanguage); }

  async function handleRetrySpokenContent() {
    const retryInput = retryableSpokenContent;
    if (!retryInput || retryingSpeech || aiSpeechActive) return;

    primeRealtimeSpeech(retryInput.language ?? "ja");
    setRetryingSpeech(true);
    setRemoteMicControlNotice(null);
    try {
      await playSpokenContent(retryInput);
    } finally {
      setRetryingSpeech(false);
    }
  }

  function schedulePendingSpokenContent(sessionId: string) {
    const pending = pendingSpokenContentRef.current;
    pendingSpokenContentRef.current = null;
    if (pending && sessionRef.current?.id === sessionId) {
      const generation = questionGenerationRef.current;
      window.setTimeout(() => { if (sessionRef.current?.id === sessionId && questionGenerationRef.current === generation) void playSpokenContent(pending); }, 0);
    }
  }

  async function cancelActiveAiSpeechPlayback(preserveQuestionAction = false) {
    questionGenerationRef.current++;
    questionRequestContextRef.current?.controller.abort();
    questionRequestContextRef.current = null;
    nextQuestionInFlightRef.current = null;
    if (!preserveQuestionAction) setBusyActionState(current => current === "next_question" ? null : current);
    questionPresentationRef.current = null;
    clearPromptRestoreTimeout();
    setSpeechNotice("");
    setRetryableSpokenContent(null);
    const activePlayback = aiSpeechPlaybackRef.current;
    speechPlayerRef.current?.cancel();
    aiSpeechPlaybackRef.current = null;
    pendingSpokenContentRef.current = null;
    setPlaybackControlValue(null);

    if (!activePlayback) return;

    await updateAiSpeechState({
      sessionId: activePlayback.sessionId,
      action: "cancel",
      playbackId: activePlayback.playbackId,
      contentType: activePlayback.contentType,
      playbackStatus: "cancelled",
      playbackErrorCode: "client_unmount",
    }).catch(() => undefined);
  }

  async function logAiSpeechPlayback(input: {
    sessionId: string;
    playbackId: string;
    contentType: "topic" | "question";
    text: string;
    topicId: string | null;
    requestedAt: string;
    mutePreparedAt: string | null;
    playbackStartedAt: string | null;
    playbackEndedAt: string | null;
    micsResumedAt: string | null;
    playbackStatus: PlaybackStatus;
    playbackErrorCode: string | null;
    preparedAudioUsed: boolean;
    speechEngine?: "voicevox" | "kokoro";
  }) {
    await updateAiSpeechState({
      sessionId: input.sessionId,
      action: "log",
      playbackId: input.playbackId,
      contentType: input.contentType,
      text: input.text,
      topicId: input.topicId,
      requestedAt: input.requestedAt,
      mutePreparedAt: input.mutePreparedAt,
      playbackStartedAt: input.playbackStartedAt,
      playbackEndedAt: input.playbackEndedAt,
      micsResumedAt: input.micsResumedAt,
      playbackStatus: input.playbackStatus,
      speechEngine: input.speechEngine ?? "voicevox",
      preparedAudioUsed: input.preparedAudioUsed,
      audioGenerationDurationMs: null,
      playbackErrorCode: input.playbackErrorCode,
    }).catch((error) => {
      console.warn("[ai speech playback log failed]", error);
    });
  }

  function playTopicPrompt(topic: (typeof DISCUSSION_TOPICS)[number], contentLanguage: Language = getLanguage()) {
    const fixed = topicPresentation(topic, contentLanguage);
    return playSpokenContent({
      language: contentLanguage,
      contentType: "topic",
      topicId: topic.id,
      text: `${fixed.introduction}\n\n${fixed.question}`,
      preparedAudioUsed: false,
    });
  }

  async function handleNextQuestionAction() {
    if (!session || busyAction || session.ai_compatibility?.compatible === false) return;
    if (nextQuestionInFlightRef.current) {
      await nextQuestionInFlightRef.current;
      return;
    }
    if (questionReadAloud) primeRealtimeSpeech();

    const run = runNextQuestionAction();
    const tracked = run.finally(() => {
      if (nextQuestionInFlightRef.current === tracked) nextQuestionInFlightRef.current = null;
    });
    nextQuestionInFlightRef.current = tracked;
    await tracked;
  }

  async function runNextQuestionAction() {
    if (!sessionRef.current) return;
    const requestId = crypto.randomUUID();
    const actionSessionId = sessionRef.current.id;
    const actionTopicId = currentTopic.id;
    const actionTopicSlotName = currentTopic.slot_name;
    const requestedLanguage = getLanguage();

    clearPromptRestoreTimeout();
    setBusyAction("next_question");
    setPromptPanel(getPendingPrompt("next_question"));
    setStatusText("質問を作成しています");
    setAiProcessingStatus("updating_slots");
    setDeveloperSlotClassificationDebug(null);

    const cancellation = cancelActiveAiSpeechPlayback(true);
    const generation = questionGenerationRef.current;
    await cancellation;
    if (generation !== questionGenerationRef.current || sessionRef.current?.id !== actionSessionId || currentTopicRef.current !== actionTopicId) return;
    const controller = new AbortController();
    questionRequestContextRef.current = { sessionId: actionSessionId, topicId: actionTopicId, requestId, controller };
    try {
      if (
        sessionRef.current?.id !== actionSessionId ||
        currentTopicRef.current !== actionTopicId ||
        currentTopic.slot_name !== actionTopicSlotName
      ) {
        return;
      }

      const data = await withPersistedConversation(actionSessionId, () => {
        if (generation !== questionGenerationRef.current || sessionRef.current?.id !== actionSessionId || currentTopicRef.current !== actionTopicId) throw new TranscriptDrainError("質問の作成を取り消しました。");
        setPromptPanel(getPendingPrompt("next_question"));
        setStatusText("質問を作成しています");
        console.info("[ai question generation started]", {
          requestId,
          sessionId: actionSessionId,
          topicId: actionTopicId,
          conversationRevision: getLatestPersistedUtteranceId(utterancesRef.current),
          questionGenerationStartedAt: new Date().toISOString(),
        });
        return generateNextQuestionNow({
          requestId,
          sessionId: actionSessionId,
          currentTopicId: actionTopicId,
          currentTopic: actionTopicSlotName,
          currentTopicTitle: currentTopic.title,
          signal: controller.signal,
          language: requestedLanguage,
        });
      });
      if (generation !== questionGenerationRef.current || sessionRef.current?.id !== actionSessionId || currentTopicRef.current !== actionTopicId) return;
      applyAiQuestionProcessingState(data);
      if (data.slot_states) {
        setDeveloperSlotStates(data.slot_states);
      }
      if (data.slot_control) {
        setDeveloperSlotControl(data.slot_control);
      }
      setDeveloperSlotClassificationDebug(
        data.slot_classification_debug ?? null,
      );

      if (
        sessionRef.current?.id !== actionSessionId ||
        currentTopicRef.current !== actionTopicId ||
        currentTopic.slot_name !== actionTopicSlotName
      ) {
        console.info("[ai question result ignored after topic/session change]", {
          requestId,
          actionSessionId,
          actionTopicId,
          currentSessionId: sessionRef.current?.id ?? null,
          currentTopicId: currentTopic.id,
        });
        return;
      }

      if (data.in_progress || data.error_code === "processing_conflict") {
        setStatusText("準備中");
        setPromptPanel({
          title: "質問準備中",
          body: "発話内容を整理しています。少し待ってからもう一度「質問生成」を押してください。",
          tone: "status",
        });
        return;
      }

      if (data.failed) {
        throw new Error(data.error ?? "ai_question_request_failed");
      }

      if (data.question_policy?.decision === "opening_question") {
        setTransitionProposal(null);
        presentGeneratedQuestion(data.requestId ?? requestId, data.opening_question?.question ?? topicPresentation(currentTopic, requestedLanguage).question, actionTopicId, "AI質問", languageOrJapanese(data.language ?? requestedLanguage));
        return;
      }

      if (data.suggestion?.question) {
        presentGeneratedQuestion(data.requestId ?? requestId, buildQuestionText(data.suggestion), actionTopicId, "AIからの質問", languageOrJapanese(data.language ?? requestedLanguage));
        return;
      }

      if (data.no_relevant_followup) {
        setPromptPanel(
          createQuestionPromptPanel(
            {
              question: null,
              transition_phrase: "",
              no_relevant_followup: true,
            },
            "追加質問なし",
            additionalQuestionNotice(data.decision_reason, isLastTopic),
          ),
        );
        setStatusText("保存済み");
        return;
      }

      throw new Error("next_question_unavailable");
    } catch (error) {
      if (generation !== questionGenerationRef.current || sessionRef.current?.id !== actionSessionId || currentTopicRef.current !== actionTopicId) return;
      setStatusText("保存エラー");
      setAiProcessingStatus("failed");
      showTemporaryErrorPrompt({
        title: "AI支援を実行できません",
        body: error instanceof TranscriptDrainError ? error.message : getAiQuestionErrorMessage(error),
        tone: "error",
      });
      console.warn("[ai question generation failed]", error);
    } finally {
      if (questionRequestContextRef.current?.requestId === requestId) {
        questionRequestContextRef.current = null;
        setBusyAction(null);
      }
    }
  }

  function startDepartedTopicSlotUpdate(input: {
    sessionId: string;
    fromTopicId: string;
    fromTopicSlotName: string;
    fromTopicTitle: string;
    toTopicId: string | null;
    reason: "manual" | "max_time";
  }) {
    const key = `${input.sessionId}:${input.fromTopicId}`;
    if (departedTopicSlotUpdateInFlightRef.current.has(key)) {
      console.info("[topic transition slot update skipped duplicate]", {
        sessionId: input.sessionId,
        fromTopicId: input.fromTopicId,
        toTopicId: input.toTopicId,
        reason: input.reason,
      });
      return;
    }

    departedTopicSlotUpdateInFlightRef.current.add(key);
    console.info("[topic transition slot update started]", {
      sessionId: input.sessionId,
      fromTopicId: input.fromTopicId,
      toTopicId: input.toTopicId,
      reason: input.reason,
      startedAt: new Date().toISOString(),
    });

    void postJson<UpdateSlotsResponse>("/api/ai/update-slots", {
      session_id: input.sessionId,
      current_topic_id: input.fromTopicId,
      current_topic: input.fromTopicSlotName,
      current_topic_title: input.fromTopicTitle,
    })
      .then((updateResult) => {
        if (sessionRef.current?.id !== input.sessionId) return;
        setDeveloperSlotStates(updateResult.slot_states);
        console.info("[topic transition slot update completed]", {
          sessionId: input.sessionId,
          fromTopicId: input.fromTopicId,
          toTopicId: input.toTopicId,
          reason: input.reason,
          outcome: updateResult.slot_update_outcome ?? updateResult.outcome,
          processedThroughUtteranceId:
            updateResult.processed_through_utterance_id ?? null,
          processedUtteranceCount:
            updateResult.processed_utterance_ids?.length ?? 0,
          completedAt: new Date().toISOString(),
        });
      })
      .catch((error) => {
        console.warn("[topic transition slot update failed]", {
          sessionId: input.sessionId,
          fromTopicId: input.fromTopicId,
          toTopicId: input.toTopicId,
          reason: input.reason,
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        departedTopicSlotUpdateInFlightRef.current.delete(key);
      });
  }

  async function advanceToNextTopicNow(input: {
    sessionId: string;
    fromTopic: (typeof DISCUSSION_TOPICS)[number];
    fromTopicIndex: number;
    toTopic: (typeof DISCUSSION_TOPICS)[number];
    reason: "manual" | "max_time" | "ai_proposal";
    updateDepartedTopicSlots: boolean;
  }) {
    const transitionLanguage = getLanguage();
    const transitionKey = `${input.sessionId}:${input.fromTopic.id}:${input.toTopic.id}`;
    if (topicTransitionInFlightRef.current === transitionKey) return;
    topicTransitionInFlightRef.current = transitionKey;
    await cancelActiveAiSpeechPlayback();

    console.info("[topic transition started]", {
      sessionId: input.sessionId,
      fromTopicId: input.fromTopic.id,
      toTopicId: input.toTopic.id,
      reason: input.reason,
      updateDepartedTopicSlots: input.updateDepartedTopicSlots,
      startedAt: new Date().toISOString(),
    });

    try {
      await withPersistedConversation(input.sessionId, async () => {
        if (input.updateDepartedTopicSlots) {
          startDepartedTopicSlotUpdate({
            sessionId: input.sessionId,
            fromTopicId: input.fromTopic.id,
            fromTopicSlotName: input.fromTopic.slot_name,
            fromTopicTitle: input.fromTopic.title,
            toTopicId: input.toTopic.id,
            reason: input.reason === "max_time" ? "max_time" : "manual",
          });
        }
        await syncSessionCurrentTopic(input.sessionId, input.toTopic, input.fromTopicIndex + 1);
      });
      if (sessionRef.current?.id !== input.sessionId) return;
      advanceTopic();
      setPromptPanel(createTopicTransitionPrompt(input.toTopic, transitionLanguage));
      playTopicPrompt(input.toTopic, transitionLanguage);
      setStatusText("保存済み");

      if (!input.updateDepartedTopicSlots) {
        console.info("[topic transition slot update skipped]", {
          sessionId: input.sessionId,
          fromTopicId: input.fromTopic.id,
          toTopicId: input.toTopic.id,
          reason: input.reason,
        });
      }
    } finally {
      topicTransitionInFlightRef.current = null;
    }
  }
  async function handleSwitchTopicAction() {
    if (!session || busyAction) return;
    primeRealtimeSpeech();

    clearPromptRestoreTimeout();
    const previousTopic = currentTopic;
    const previousTopicTitle = currentTopic.title;
    const previousSessionId = session.id;

    setBusyAction("switch_topic");
    setStatusText("保存中");
    setDeveloperSlotClassificationDebug(null);

    try {
      if (nextTopic) {
        await advanceToNextTopicNow({
          sessionId: previousSessionId,
          fromTopic: previousTopic,
          fromTopicIndex: currentTopicIndex,
          toTopic: nextTopic,
          reason: "manual",
          updateDepartedTopicSlots: true,
        });
        return;
      }

      showEndConfirmation("最後のテーマまで提示済みです。終了してよいか確認してください。");
    } catch (error) {
      if (error instanceof ApiRequestError && error.errorCode === "topic_conflict") {
        try {
          const refreshed = await refreshPersistedConversation(previousSessionId);
          if (sessionRef.current?.id !== previousSessionId) return;
          restoreTopicTiming(refreshed.session);
          setStatusText("現在のテーマに更新しました");
          return;
        } catch (refreshError) {
          console.warn("[session topic refresh failed]", refreshError);
        }
      }
      setStatusText("保存エラー");
      showTemporaryErrorPrompt({
        title: "話題転換を実行できません",
        body: error instanceof TranscriptDrainError || (error instanceof ApiRequestError && error.status === 409)
          ? error.message
          : "通信状態またはデータベース接続を確認してください。",
        tone: "error",
      });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleAction(buttonType: ButtonType) {
    if (!session || busyAction) return;

    if (buttonType === "next_question") {
      await handleNextQuestionAction();
      return;
    }

    if (buttonType === "switch_topic") {
      await handleSwitchTopicAction();
      return;
    }

    clearPromptRestoreTimeout();
    const promptToRestore =
      isRestorablePrompt(promptPanel)
        ? promptPanel
        : restorablePromptPanelRef.current;

    setBusyAction(buttonType);
    setStatusText("保存中");
    setPromptPanel(getPendingPrompt(buttonType));
    setDeveloperSlotClassificationDebug(null);

    try {
      // Invalidate delayed question callbacks before showing end checks or minutes.
      await cancelActiveAiSpeechPlayback();
      await waitForUtteranceEdits(session.id);
      const updateResult = await postJson<UpdateSlotsResponse>("/api/ai/update-slots", {
        session_id: session.id,
        current_topic_id: currentTopic.id,
        current_topic: currentTopic.slot_name,
        current_topic_title: currentTopic.title,
      });
      setDeveloperSlotStates(updateResult.slot_states);
      setDeveloperSlotClassificationDebug(
        updateResult.slot_classification_debug ?? null,
      );
      if (updateResult.slot_control) {
        setDeveloperSlotControl(updateResult.slot_control);
      }

      if (buttonType === "check_end") {
        const action = decideConversationAction({
          intent: "check_end",
          currentTopicIndex,
          slotControl: updateResult.slot_control ?? developerSlotControl,
        });

        if (action.type === "complete_session") {
          showEndConfirmation(action.reason);
          return;
        }

        setPromptPanel({
          title: "全体終了確認",
          body: action.reason,
          tone: "end",
        });
        return;
      }

      if (buttonType === "update_slots") {
        const action = decideConversationAction({
          intent: "minutes",
          currentTopicIndex,
          slotControl: updateResult.slot_control ?? developerSlotControl,
        });

        if (action.type === "complete_session") {
          showEndConfirmation(action.reason);
          return;
        }

        const data = await postJson<FinalMinutesResponse>("/api/ai/final-minutes", {
          request_id: crypto.randomUUID(),
          session_id: session.id,
          current_topic_id: currentTopic.id,
          current_topic: currentTopic.slot_name,
          current_topic_title: currentTopic.title,
          finalize: false,
        });
        setSession(data.session);
        setFinalMinutes(data.final_minutes);

        const updatedPrompt = {
          title: "議事録生成",
          body: "現時点の議事録を生成して保存しました。",
          tone: "status",
        } satisfies PromptPanelState;

        setPromptPanel(updatedPrompt);
        schedulePromptRestore(updatedPrompt, promptToRestore);
      }

      if (!updateResult.slot_control) {
        await refreshDeveloperSlotStates(session.id);
      }
      setStatusText("保存済み");
    } catch (error) {
      setStatusText("保存エラー");
      showTemporaryErrorPrompt({
        title: "AI支援を実行できません",
        body: error instanceof TranscriptDrainError ? error.message : "通信状態またはデータベース接続を確認してください。",
        tone: "error",
      });
    } finally {
      setBusyAction(null);
    }
  }

  function applyFreshSession(created: SessionInfo) {
    clearPromptRestoreTimeout();
    void cancelActiveAiSpeechPlayback();
    pendingSpokenContentRef.current = null;
    stereoInputRef.current?.service.dispose(); stereoInputRef.current = null;
    setStereoInfo(null); setStereoPaused(false); setStereoListening(false); setStereoPending(0); setStereoError(""); setStereoMeter({ left: 0, right: 0 });
    sessionRef.current = created;
    utterancesRef.current = [];
    settledLiveTranscriptsRef.current.clear();
    latestProcessingSlotRevisionRef.current = null;
    setSession(created);
    setUtterances([]);
    setLiveTranscripts({});
    setUtteranceTotal(0);
    setDraft("");
    setDeveloperSlotStates([]);
    setDeveloperSlotControl(null);
    setDeveloperSlotClassificationDebug(null);
    setDeveloperSlotError("");
    setAiProcessingStatus("idle");
    setRemoteMicStatuses(emptyFixedRemoteMicStatus().roles);
    setRemoteMicSessionMatches(null);
    setRemoteMicControlNotice(null);
    resetTopicTiming();
    const opening = createOpeningPrompt(DISCUSSION_TOPICS[0]);
    restorablePromptPanelRef.current = opening;
    setPromptPanel(opening);
  }

  async function handleNewSession() {
    if (busyAction) return;

    const confirmed = window.confirm(t("新しいセッションを開始しますか？未使用の自動作成IDは破棄されます。"));
    if (!confirmed) return;

    stopVoiceAudioInput();
    setBusyAction("start");
    setStatusText("準備中");
    setPromptPanel(createOpeningPrompt());

    try {
      await stereoInputRef.current?.service.pause();
      await discardUnusedSession(sessionRef.current?.id);
      const created = await startSession();
      await cancelActiveAiSpeechPlayback();
      window.localStorage.setItem(STORAGE_KEY, created.id);
      applyFreshSession(created);
      router.replace("/session");
      if (await handleConnectRemoteMics(created)) setStatusText("保存済み");
    } catch {
      setStatusText("接続エラー");
      showTemporaryErrorPrompt({
        title: "セッションを開始できません",
        body: "DATABASE_URL とデータベース接続を確認してください。",
        tone: "error",
      });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleMicrophoneModeChange(next: MicrophoneMode) {
    if (busyAction || dialogueStarted || next === microphoneModeRef.current) return;
    setBusyAction("id");
    stopVoiceAudioInput();
    try {
      if (next === "pc") await deactivateFixedRemoteMics();
      microphoneModeRef.current = next;
      setMicrophoneMode(next);
      try { window.localStorage.setItem(MICROPHONE_MODE_STORAGE_KEY, next); } catch {}
      setAudioInputError("");
      setRemoteMicControlNotice(null);
      setRemoteMicStatuses(emptyFixedRemoteMicStatus().roles);
      setRemoteMicSessionMatches(null);
      if (next === "smartphone") await handleConnectRemoteMics();
      else setStatusText(next === "stereo" ? "外部ステレオマイクを選択しました" : "PCマイクを選択しました");
    } catch {
      showTemporaryErrorPrompt({ title: "マイクを切り替えられません", body: "接続状態を確認して、もう一度選択してください。", tone: "error" });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleConnectRemoteMics(target = sessionRef.current) {
    if (microphoneModeRef.current !== "smartphone") return true;
    if (!target?.id || target.ended_at) {
      setRemoteMicStatuses(emptyFixedRemoteMicStatus().roles);
      return false;
    }

    setRemoteMicConnecting(true);
    setStatusText("マイク接続確認中");

    try {
      const status = await activateFixedRemoteMics(target.id);
      if (sessionRef.current?.id !== target.id) return false;
      if (!status.sessionMatches) throw new Error("Microphone destination did not match the selected dialogue");
      setRemoteMicSessionMatches(status.sessionMatches);
      setRemoteMicStatuses(status.roles);
      setStatusText("スマホの接続先をこの対話に切り替えました");
      return true;
    } catch {
      if (sessionRef.current?.id !== target.id) return false;
      setRemoteMicSessionMatches(false);
      setRemoteMicStatuses(emptyFixedRemoteMicStatus().roles);
      setStatusText("接続エラー");
      showTemporaryErrorPrompt({
        title: "スマートフォンマイクを接続できません",
        body: "PC側のセッション、スマホ側のマイクページ、またはデータベース接続を確認してください。",
        tone: "error",
      });
      return false;
    } finally {
      setRemoteMicConnecting(false);
    }
  }

  async function handleStartDialogue() {
    const actionLanguage = getLanguage();
    if (busyAction || dialogueStarted) return;

    const participantCodeInput = (
      idDraft.trim() ||
      sessionRef.current?.participant_code?.trim() ||
      ""
    ).trim();

    if (!participantCodeInput) {
      setStatusText("参加者ID未設定");
      setIdError("参加者IDを入力してください。");
      showTemporaryErrorPrompt({
        title: "参加者IDを入力してください",
        body: "対話を開始する前に、参加者IDを入力してください。",
        tone: "error",
      });
      return;
    }

    primeRealtimeSpeech();
    stopVoiceAudioInput();
    setBusyAction("dialogue_start");
    setRemoteMicConnecting(microphoneModeRef.current === "smartphone");
    setRemoteMicControlNotice(null);
    setStatusText(microphoneModeRef.current === "smartphone" ? "スマホマイクを接続しています" : microphoneModeRef.current === "stereo" ? "ステレオマイクを確認しています" : "PCマイクを確認しています");
    setIdError("");

    try {
      let workingSession = sessionRef.current;
      if (!workingSession || workingSession.participant_code !== participantCodeInput) {
        const created = await startSession(participantCodeInput);
        await cancelActiveAiSpeechPlayback();
        window.localStorage.setItem(STORAGE_KEY, created.id);
        applyFreshSession(created);
        workingSession = created;
        router.replace(`/session?sessionId=${encodeURIComponent(created.id)}`);
      }
      const startingTopic = DISCUSSION_TOPICS[getSessionTopicIndex(workingSession)];
      setIsEditingId(false);
      setIdDraft(participantCodeInput);
      window.localStorage.removeItem(PARTICIPANT_ID_DRAFT_STORAGE_KEY);

      if (microphoneModeRef.current === "smartphone") {
        const activated = await activateFixedRemoteMics(workingSession.id);
        setRemoteMicSessionMatches(activated.sessionMatches);
        setRemoteMicStatuses(activated.roles);

        const ready = await waitForFixedRemoteMicsReady(workingSession.id);
        setRemoteMicStatuses(ready.status.roles);
        if (!ready.ok) {
          const issue = getRemoteMicStartIssue(ready.status.roles);
          setStatusText("スマホマイクを確認してください");
          showRemoteMicControlError(
            getRemoteMicStartIssueTitle(issue.roles, ready.status.roles),
            issue.roles,
            issue.reason,
          );
          return;
        }
      } else {
        await deactivateFixedRemoteMics();
        setRemoteMicStatuses(emptyFixedRemoteMicStatus().roles);
        setRemoteMicSessionMatches(false);
        if (microphoneModeRef.current === "stereo" ? !await prepareSessionStereoInput(true) : !await startVoiceAudioInput()) {
          setStatusText(microphoneModeRef.current === "stereo" ? "外部ステレオマイクを確認してください" : "PCマイクを確認してください");
          return;
        }
      }

      try { window.localStorage.setItem(`${MICROPHONE_MODE_STORAGE_KEY}:${workingSession.id}`, microphoneModeRef.current); } catch {}
      const updated = await startDialogueSession(workingSession.id);
      sessionRef.current = updated;
      setSession(updated);
      startTopicTimer("text");
      setPromptPanel(createOpeningPrompt(startingTopic, actionLanguage));
      setStatusText("テーマを読み上げています");
      void playTopicPrompt(startingTopic, actionLanguage).finally(() => {
        if (sessionRef.current?.id === updated.id) {
          setStatusText("対話を開始してください");
        }
      });
    } catch (error) {
      console.warn("[dialogue auto-start failed]", error);
      setStatusText("開始エラー");
      showTemporaryErrorPrompt({
        title: "対話を開始できません",
        body:
          error instanceof Error && error.message
            ? error.message
            : "スマホマイクの接続状態を確認して、再接続してください。",
        tone: "error",
      });
    } finally {
      setRemoteMicConnecting(false);
      setBusyAction(null);
    }
  }

  function handleParticipantIdDraftChange(value: string) {
    setIdDraft(value);
    const normalized = value.trim();
    if (normalized) {
      window.localStorage.setItem(PARTICIPANT_ID_DRAFT_STORAGE_KEY, normalized);
    } else {
      window.localStorage.removeItem(PARTICIPANT_ID_DRAFT_STORAGE_KEY);
    }
  }

  function handleOpenPracticePage() {
    const normalized = (
      idDraft.trim() ||
      sessionRef.current?.participant_code?.trim() ||
      ""
    ).trim();
    if (normalized) {
      window.localStorage.setItem(PARTICIPANT_ID_DRAFT_STORAGE_KEY, normalized);
    }

    const params = new URLSearchParams();
    if (normalized) {
      params.set(PARTICIPANT_ID_DRAFT_QUERY_PARAM, normalized);
    }
    const query = params.toString();
    router.push(query ? `/session/practice?${query}` : "/session/practice");
  }

  function startEditingId() {
    if (!session || busyAction) return;

    setIdDraft(session.participant_code || "");
    setIdError("");
    setIsEditingId(true);
  }

  async function saveDisplayId() {
    if (!session || !isEditingId) return;

    const nextId = idDraft.trim();

    if (!nextId) {
      setIdError("参加者IDを入力してください");
      return;
    }

    if (nextId === session.participant_code) {
      setIsEditingId(false);
      return;
    }

    if (isRecallParticipantCode(nextId)) {
      await restoreSessionFromRecallCode(nextId);
      return;
    }

    setBusyAction("id");
    setStatusText("保存中");
    setIdError("");

    try {
      stopVoiceAudioInput();
      await stereoInputRef.current?.service.pause();
      const updatedSession = await startSession(nextId);
      await cancelActiveAiSpeechPlayback();
      window.localStorage.setItem(STORAGE_KEY, updatedSession.id);
      applyFreshSession(updatedSession);
      await handleConnectRemoteMics(updatedSession);
      setIsEditingId(false);
      setIdDraft("");
      window.localStorage.removeItem(PARTICIPANT_ID_DRAFT_STORAGE_KEY);
      router.replace(`/session?sessionId=${encodeURIComponent(updatedSession.id)}`);
      setStatusText("保存済み");
    } catch (error) {
      const message =
        error instanceof Error && error.message
          ? error.message
          : "通信状態またはデータベース接続を確認してください。";
      const displayMessage = message;
      setIdError(displayMessage);
      setStatusText("保存エラー");
      showTemporaryErrorPrompt({
        title: "参加者IDを保存できません",
        body: displayMessage,
        tone: "error",
      });
    } finally {
      setBusyAction(null);
    }
  }

  function cancelEditingId() {
    setIsEditingId(false);
    setIdDraft("");
    setIdError("");
  }

  async function restoreSessionFromRecallCode(recallCode: string) {
    const sourceParticipantCode = recallCode.slice("tatsuki_".length).trim();
    if (!sourceParticipantCode) {
      setIdError("tatsuki_ の後ろに、呼び出したい以前のIDを入れてください。");
      return;
    }

    const confirmed = window.confirm(t(
      `${sourceParticipantCode} の過去ログを呼び出しますか？現在の自動作成セッションが未使用なら破棄します。`,
    ));
    if (!confirmed) return;

    setBusyAction("id");
    setStatusText("過去ログ呼び出し中");
    setIdError("");

    try {
      await stereoInputRef.current?.service.pause();
      const replay = await createReplaySession(recallCode);
      if (replay.session.id !== session?.id) {
        await discardUnusedSession(session?.id);
      }

      window.localStorage.removeItem(STORAGE_KEY);
      sessionRef.current = replay.session;
      setSession(replay.session);
      setUtterances(replay.utterances);
      setUtteranceTotal(replay.utterance_count);
      setDeveloperSlotStates([]);
      setDeveloperSlotControl(null);
      setDeveloperSlotClassificationDebug(null);
      setDraft("");
      setIsEditingId(false);
      setIdDraft("");
      resetTopicTiming();
      setPromptPanel({
        title: "過去ログを呼び出しました",
        body: `${sourceParticipantCode} のログ ${replay.utterance_count} 件を再生成用に開きました。`,
        tone: "status",
      });
      setStatusText("保存済み");
      router.replace(`/session?sessionId=${encodeURIComponent(replay.session.id)}`);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : "";
      const message =
        errorMessage === "source session not found" ||
        errorMessage.includes("source session")
          ? "指定したIDの過去ログが見つかりませんでした。"
          : "過去ログを呼び出せませんでした。";
      const displayMessage = normalizeRecallErrorMessage(errorMessage || message);
      setIdError(displayMessage);
      setStatusText("保存エラー");
      showTemporaryErrorPrompt({
        title: "過去ログを呼び出せません",
        body: displayMessage,
        tone: "error",
      });
    } finally {
      setBusyAction(null);
    }
  }

  function isRecallParticipantCode(value: string) {
    return /^tatsuki_.+/.test(value);
  }

  function normalizeRecallErrorMessage(errorMessage: string) {
    if (
      errorMessage === "source session not found" ||
      errorMessage.includes("source session")
    ) {
      return "指定したIDの過去ログが見つかりませんでした。tatsuki_ の後ろには、既に存在するIDを入れてください。";
    }

    return errorMessage || "過去ログを呼び出せませんでした。";
  }

  function handleIdKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Enter") {
      event.preventDefault();
      void saveDisplayId();
    }

    if (event.key === "Escape") {
      cancelEditingId();
    }
  }

  async function refreshDeveloperSlotStates(
    sessionId: string,
    options: { semantic?: boolean } = {},
  ) {
    setDeveloperSlotLoading(true);
    setDeveloperSlotError("");

    try {
      const detail = await fetchAdminSessionDetail(
        sessionId,
        currentTopic.slot_name,
        options.semantic === true,
      );
      if (sessionRef.current?.id !== sessionId) return;
      setDeveloperSlotStates(detail.slot_states);
      setDeveloperSlotControl(detail.slot_control ?? null);
      setDeveloperSlotClassificationDebug(null);
    } catch {
      if (sessionRef.current?.id !== sessionId) return;
      setDeveloperSlotError("slot states unavailable");
      setDeveloperSlotControl(null);
      setDeveloperSlotClassificationDebug(null);
    } finally {
      if (sessionRef.current?.id === sessionId) setDeveloperSlotLoading(false);
    }
  }

  async function acceptTransitionProposal() {
    if (!session || busyAction || completionState !== "active") return;
    primeRealtimeSpeech();

    const proposalReason = transitionProposal?.reason;

    setTransitionProposal(null);
    if (isLastTopic) {
      if (proposalReason === "ready_to_end") {
        await completeSession();
      } else {
        showEndConfirmation("今日の話し合いを終了しますか？ 続けることもできます。");
      }
      return;
    }

    await handleSwitchTopicAction();
  }

  async function generateQuestionFromTransitionProposal() {
    if (!session || busyAction || completionState !== "active") return;

    setTransitionProposal(null);
    await handleNextQuestionAction();
  }

  function dismissTransitionProposal() {
    setTransitionProposal(null);
    setProposalCooldownUntil(performance.now() + PROPOSAL_COOLDOWN_MS);
  }

  function showEndConfirmation(reason: string) {
    void cancelActiveAiSpeechPlayback();
    setTransitionProposal({
      reason: "ready_to_end",
      suggestedAt: Date.now(),
      topicIndex: currentTopicIndex,
    });
    setPromptPanel({
      title: "全体終了確認",
      body: reason || "今日の話し合いを終了できる状態です。",
      tone: "end",
    });
    setStatusText("終了確認");
  }

async function completeSession() {
    if (!session || completionState === "generating_minutes") return;

    const requestId = crypto.randomUUID();
    stopSessionNonverbal(session.id);
    stopVoiceAudioInput();
    setCompletionState("generating_minutes");
    setBusyAction("update_slots");
    setCompletionError("");
    setStatusText("議事録生成中");

    try {
      await cancelActiveAiSpeechPlayback();
      const data = await withPersistedConversation(session.id, () =>
        postJson<FinalMinutesResponse>("/api/ai/final-minutes", {
          request_id: requestId,
          session_id: session.id,
          current_topic_id: currentTopic.id,
          current_topic: currentTopic.slot_name,
          current_topic_title: currentTopic.title,
          finalize: true,
        }),
      );

      setSession(data.session);
      setFinalMinutes(data.final_minutes);
      stereoInputRef.current?.service.dispose(); stereoInputRef.current = null; setStereoInfo(null); setStereoListening(false);
      dialogueTimerRef.current!.setRunning(false);
      publishTimerSnapshot();
      setStatusText("完了");
      router.push(`/minutes?sessionId=${encodeURIComponent(data.session.id)}&view=confirm`);
    } catch (error) {
      setCompletionState("failed");
      setCompletionError(error instanceof TranscriptDrainError
        ? error.message
        : error instanceof Error ? error.message : "議事録生成に失敗しました。同じデータから再試行できます。");
      setStatusText("議事録生成エラー");
    } finally {
      setBusyAction(null);
    }
  }

  // Stop at the event boundary. Waiting for a React effect would count time
  // spent preparing/rendering the paused UI as active dialogue.
  function pauseDialogueTimer() {
    dialogueTimerRef.current!.setRunning(false);
    // Reconcile even if a pause and resume are batched into the same render.
    setTimerGeneration((current) => current + 1);
    publishTimerSnapshot();
  }

  function setBusyAction(next: typeof busyAction) {
    if (isConversationBlockingBusyAction(next)) pauseDialogueTimer();
    setBusyActionState(next);
  }

  function setTransitionProposal(next: TopicTransitionProposal | null) {
    if (next) pauseDialogueTimer();
    setTransitionProposalState(next);
  }

  function setCompletionState(next: SessionCompletionState) {
    if (next !== "active") pauseDialogueTimer();
    setCompletionStateValue(next);
  }

  function publishTimerSnapshot(sessionId = sessionRef.current?.id) {
    const snapshot = dialogueTimerRef.current!.snapshot();
    setTimerState(snapshot);
    if (sessionId) {
      try {
        window.localStorage.setItem(
          `${TIMER_STORAGE_PREFIX}${sessionId}`, JSON.stringify(snapshot),
        );
      } catch {
        // Storage may be unavailable; the in-memory clock still works.
      }
    }
  }

  function restoreTopicTiming(restoredSession: SessionInfo) {
    void cancelActiveAiSpeechPlayback();
    resetTopicTiming(false);
    let saved: unknown = null;
    try {
      const stored = window.localStorage.getItem(`${TIMER_STORAGE_PREFIX}${restoredSession.id}`);
      if (stored) saved = JSON.parse(stored);
    } catch {
      // The server's topic remains available when browser storage is missing or invalid.
    }
    const snapshot = restoreSessionTimer(dialogueTimerRef.current!, restoredSession, saved);
    setTimerState(snapshot);
    setPromptPanel(createOpeningPrompt(DISCUSSION_TOPICS[snapshot.topicIndex], getLanguage()));
  }

  function resetTopicTiming(persist = true) {
    dialogueTimerRef.current!.reset();
    setTimerGeneration((current) => current + 1);
    if (persist) publishTimerSnapshot();
    else setTimerState(dialogueTimerRef.current!.snapshot());
    setRetryableSpokenContent(null);
    setRetryingSpeech(false);
    setTopicTimerSource(null);
    setDecisionPromptShownByTopic(DISCUSSION_TOPICS.map(() => false));
    setMaxTimePromptShownByTopic(DISCUSSION_TOPICS.map(() => false));
    setOverallEndPromptShown(false);
    setTransitionProposal(null);
    setProposalCooldownUntil(0);
    setCompletionState("active");
    setCompletionError("");
    setFinalMinutes(null);
  }

  function startTopicTimer(source: TopicTimerStartSource) {
    dialogueTimerRef.current!.start();
    setTopicTimerSource(source);
    publishTimerSnapshot();
  }

  function advanceTopic() {
    if (!nextTopic) return;
    dialogueTimerRef.current!.advance();
    publishTimerSnapshot();
    setTransitionProposal(null);
    setProposalCooldownUntil(0);
  }

  const researcherWindow = <ResearcherWindow sessionId={session?.id} participantCode={session?.participant_code || idDraft} onClose={() => { const id = sessionRef.current?.id; if (id) onCameraState({sessionId:id,capture:"stopped"}); }}>
    <section className="rounded border bg-white p-4"><h2 className="font-bold">マイクの確認と調整</h2>
      <p className="mt-2 text-sm text-stone-600">マイクの種類はユーザー画面で選択します。接続確認と調整はここで行います。</p>
    </section>
            {microphoneMode === "smartphone" ? <RemoteMicStartPanel
              sessionMatches={remoteMicSessionMatches}
              participantCode={participantCode}
              connectDisabled={!session || Boolean(busyAction) || remoteMicConnecting || Boolean(session.ended_at)}
              onConnect={() => void handleConnectRemoteMics()}
              dialogueStarted={dialogueStarted}
              starting={busyAction === "dialogue_start" || remoteMicConnecting}
              reading={aiSpeechActive}
              notice={remoteMicControlNotice}
              statuses={remoteMicStatuses}
              retryDisabled={Boolean(busyAction) || dialogueStarted || !idDraft.trim()}
              onRetry={() => void handleConnectRemoteMics()}
            /> : microphoneMode === "stereo" ? <StereoMicrophonePanel
              settings={stereoSettings} onSettings={setStereoSettings} deviceId={stereoDeviceId}
              onDevice={id => { setStereoDeviceId(id); stereoInputRef.current?.service.dispose(); stereoInputRef.current = null; setStereoInfo(null); setStereoError(""); }}
              info={stereoInfo} listening={stereoListening} paused={dialogueStarted && !session?.ended_at && completionState === "active"}
              busy={Boolean(busyAction) || stereoBusy || aiSpeechActive} pending={stereoPending} error={stereoError} connecting={stereoConnecting} meter={stereoMeter}
              onConnect={() => void prepareSessionStereoInput()} onPause={() => void pauseStereoInput()}
              onResume={() => setStereoPaused(false)}
              onRetry={() => void retryStereoInput()}
            /> : <aside className="space-y-3 rounded border bg-white p-4 text-sm" aria-label="PCマイクの確認と調整">
              <h2 className="font-bold">PCマイク</h2>
              <label className="block">入力デバイス<select aria-label="PCマイクの入力デバイス" value={selectedAudioDeviceId} disabled={dialogueStarted || pushToTalkActive || audioInputLoading} onChange={e => { stopVoiceAudioInput(); setSelectedAudioDeviceId(e.target.value); }} className="ml-2 rounded border p-2"><option value="">OSの既定の入力</option>{audioInputDevices.map((device,index) => <option data-preserve-language={Boolean(device.label)} key={device.deviceId || index} value={device.deviceId}>{device.label || `入力 ${index+1}`}</option>)}</select></label>
              <div className="flex gap-3"><button type="button" disabled={audioInputLoading} onClick={() => void refreshAudioInputDevices()}>マイク一覧を更新</button><button type="button" disabled={Boolean(busyAction) || pushToTalkActive || Boolean(session?.ended_at)} onClick={() => void startVoiceAudioInput()}>入力を確認・再接続</button></div>
              <p role="status">{audioInputError || (audioInputRunning ? "PCマイク接続済み" : "PCマイク待機中")}</p>
              {([['本人',audioInputLevels.A],['介護者',audioInputLevels.B]] as const).map(([label,level])=><label key={label} className="block">{label}の音量 <meter min={0} max={1} value={level} aria-label={`${label}のPCマイク音量`} /></label>)}
              <p>ユーザー画面で話者を選び、Spaceを押している間だけ録音します。</p>
            </aside>}
    {session && <NonverbalSessionPanel sessionId={session.id} dialogueStarted={dialogueStarted} ended={!!session.ended_at || completionState !== "active"} showCamera={completionState === "active" && !session.ended_at} onOperationalState={onCameraState} />}
  </ResearcherWindow>;

  if (completionState === "completed" || completionState === "failed") {
    return ui((
      <main className="min-h-dvh bg-[#f7f8f4] px-4 py-6 text-stone-950">
        {researcherWindow}
        <section className="mx-auto w-full max-w-3xl">
          <SessionCompletionPanel
            state={completionState}
            finalMinutes={finalMinutes}
            error={completionError}
            participantCode={participantCode}
            sessionId={session?.id ?? ""}
            onRetry={() => void completeSession()}
          />
        </section>
      </main>
    ));
  }

  return ui((
    <main className="min-h-dvh bg-[#f7f8f4] text-stone-950">
      {researcherWindow}
      <section className="mx-auto w-full max-w-[1120px] px-4 py-4">
        <div className="grid gap-4 lg:grid-cols-[minmax(0,860px)_240px]">
          <div className="min-w-0 space-y-3">
            <details className="group rounded-md border border-stone-200 bg-white shadow-sm">
              <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-4 py-3 [&::-webkit-details-marker]:hidden">
                <div className="min-w-0">
                  <div className="text-[11px] font-black text-stone-500">
                    今日の機会
                  </div>
                  <div className="mt-1 truncate text-[15px] font-black leading-tight text-stone-950">
                    {DISCUSSION_TOPIC.title}
                  </div>
                </div>
                <span className="grid h-8 w-8 shrink-0 place-items-center text-[16px] font-black leading-none text-stone-800 transition group-open:rotate-180">
                  ▼
                </span>
              </summary>
              <div className="border-t border-stone-100 px-4 pb-3 pt-2 text-[13px] font-semibold leading-relaxed text-stone-600">
                {DISCUSSION_TOPIC.description}
              </div>
            </details>

            <header className="flex flex-wrap items-end justify-between gap-3">
              <div className="min-w-0">
                <p className="text-[12px] font-bold text-stone-500">
                  ACP対話支援
                </p>
                <h1 className="truncate text-[22px] font-black leading-tight">
                  プレACPセッション
                </h1>
                <div className="mt-1 flex min-w-0 flex-wrap items-start gap-2">
                  <span className="flex h-8 items-center text-[12px] font-bold text-stone-500">
                    参加者ID
                  </span>
                  <div className="flex min-w-0 flex-wrap items-start gap-1.5">
                    <ParticipantIdInput
                      inputRef={idInputRef}
                      value={idDraft}
                      savedCode={session?.participant_code}
                      onChange={handleParticipantIdDraftChange}
                      onKeyDown={handleIdKeyDown}
                      onSelect={({ id, participantCode }) => {
                        setIdError("");
                        if (id === sessionRef.current?.id) {
                          handleParticipantIdDraftChange(participantCode);
                        } else {
                          setBusyAction("start");
                          router.replace(`/session?sessionId=${encodeURIComponent(id)}`);
                        }
                      }}
                      disabled={Boolean(busyAction) || dialogueStarted}
                    />
                    <button
                      type="button"
                      onClick={() => void handleStartDialogue()}
                      disabled={Boolean(busyAction) || stereoConnecting || dialogueStarted || !idDraft.trim()}
                      className="min-h-8 rounded-md border border-emerald-200 bg-emerald-100 px-3 text-[12px] font-black text-emerald-900 shadow-sm active:scale-[0.99] disabled:border-stone-200 disabled:bg-stone-100 disabled:text-stone-400"
                    >
                      対話を開始
                    </button>
                    <button
                      type="button"
                      onClick={handleOpenPracticePage}
                      disabled={Boolean(busyAction) || dialogueStarted}
                      className="min-h-8 rounded-md border border-stone-300 bg-white px-3 text-[12px] font-black text-stone-700 shadow-sm active:scale-[0.99] disabled:border-stone-200 disabled:bg-stone-100 disabled:text-stone-400"
                    >
                      操作練習
                    </button>
                  </div>
                </div>
                <label className="mt-3 flex flex-wrap items-center gap-2 text-[12px] font-bold text-stone-700">
                  使用するマイク
                  <select
                    aria-label="使用するマイク"
                    value={microphoneMode}
                    disabled={Boolean(busyAction) || dialogueStarted}
                    onChange={(event) => void handleMicrophoneModeChange(event.target.value as MicrophoneMode)}
                    className="min-h-9 rounded-md border border-stone-300 bg-white px-3 disabled:bg-stone-100"
                  >
                    <option value="smartphone">スマホマイク（本人用・介護者用）</option>
                    <option value="pc">PCマイク（Spaceを押している間だけ録音）</option>
                    <option value="stereo">外部ステレオマイク（左右を自動認識）</option>
                  </select>
                </label>
                <p className="mt-1 text-[11px] font-bold text-stone-500">
                  {dialogueStarted ? "対話開始時に選んだマイクを使用しています。" : microphoneMode === "smartphone"
                    ? "本人用・介護者用の両方のマイク接続を確認してから開始します。"
                    : microphoneMode === "stereo" ? "受信機をステレオモードにし、研究者ウィンドウで左右の入力と話者を確認してください。" : "スマホの接続は不要です。開始後、本人・介護者を選び、Spaceを押しながら話してください。"}
                </p>
                <p className="mt-2 text-xs text-stone-600" role="status">{microphoneMode === "stereo" ? "外部ステレオマイク" : microphoneMode === "pc" ? "PCマイク" : "スマホマイク"}：{microphoneMode === "stereo" ? stereoError ? "要確認" : stereoListening ? "入力中" : stereoInfo ? "接続済み" : "未接続" : microphoneMode === "pc" ? audioInputError ? "要確認" : pushToTalkActive ? "録音中" : audioInputRunning ? "接続済み" : "待機中" : remoteMicrophonesReady ? "接続済み" : "接続待ち"} ／ {cameraStatusLabel(cameraState, session?.id)}</p>
                {idDraft.trim() && idDraft.trim() !== session?.participant_code ? (
                  <p className="mt-1 text-[12px] font-bold text-amber-900">
                    入力中の参加者IDは未確定です。「対話を開始」で保存先が切り替わります。
                  </p>
                ) : null}
                {idError ? (
                  <p className="mt-1 text-[12px] font-bold text-red-700">
                    {idError}
                  </p>
                ) : null}
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <span className="rounded-full border border-emerald-200 bg-emerald-50 px-3 py-1 text-[12px] font-bold text-emerald-800">
                  {statusText}
                </span>
                <button
                  type="button"
                  onClick={handleNewSession}
                  disabled={Boolean(busyAction)}
                  className="min-h-8 rounded-md border border-stone-300 bg-white px-3 text-[13px] font-bold text-stone-700 shadow-sm active:scale-[0.99] disabled:border-stone-200 disabled:bg-stone-100 disabled:text-stone-400"
                >
                  新規
                </button>
              </div>
            </header>
          </div>
        </div>

        <div className="relative mt-3">
          <div className="mb-4 lg:absolute lg:left-[-332px] lg:top-0 lg:mb-0 lg:w-[316px]">
            <TopicTimer
              topicIndex={currentTopicIndex + 1}
              topicCount={DISCUSSION_TOPICS.length}
              totalRemainingSeconds={totalRemainingSeconds}
              topicRemainingSeconds={topicRemainingSeconds}
              progress={topicProgress}
              pausedReason={timerPausedReason}
            />
          </div>
          {session?.ai_compatibility?.compatible === false && <section role="alert" className="mb-3 rounded-md border border-amber-300 bg-amber-50 p-4 text-sm text-amber-950">
            <h2 className="font-bold">AI設定が異なるセッションです</h2>
            <p className="mt-1">{session.ai_compatibility.message}</p>
            <button type="button" onClick={handleNewSession} disabled={Boolean(busyAction)} className="mt-3 rounded border border-amber-400 bg-white px-3 py-2 font-bold disabled:opacity-50">現在のAI設定で新規セッションを作成</button>
          </section>}
          <div className="grid gap-4 lg:grid-cols-[minmax(0,860px)_240px] lg:items-start">
            <SharedPromptPanel
              prompt={visiblePromptPanel}
              topicTitle={currentTopic.displayTitle}
              topicIntroduction={currentTopic.introduction}
              topicIndex={currentTopicIndex + 1}
              topicCount={DISCUSSION_TOPICS.length}
              aiSpeechActive={aiSpeechActive}
            />
            <div className="grid grid-cols-1 gap-2">
              <label className="flex items-center gap-2 text-sm font-bold">
                <input type="checkbox" checked={questionReadAloud} disabled={Boolean(busyAction) || aiSpeechActive} onChange={event => setQuestionReadAloud(event.target.checked)} />AI質問を読み上げる
              </label>
              {speechNotice && <p role="alert" className="text-sm text-amber-900">{speechNotice}</p>}
              <SharedActionButton
                label={"AI\u8cea\u554f\u751f\u6210"}
                tone="blue"
                busy={busyAction === "next_question"}
                disabled={!session || Boolean(busyAction) || session.ai_compatibility?.compatible === false}
                onClick={() => handleAction("next_question")}
              />
              <SharedActionButton
                label={"\u6b21\u306e\u8a71\u984c\u3078"}
                tone="emerald"
                busy={busyAction === "switch_topic"}
                disabled={!session || Boolean(busyAction)}
                onClick={() => handleAction("switch_topic")}
              />
              <SharedActionButton
                label={"\u5168\u4f53\u7d42\u4e86\u78ba\u8a8d"}
                tone="amber"
                busy={busyAction === "check_end"}
                disabled={!session || Boolean(busyAction)}
                onClick={() => handleAction("check_end")}
              />
              {retryableSpokenContent ? (
                <SharedActionButton
                  label={"再生（もう一度読み上げる）"}
                  tone="amber"
                  busy={retryingSpeech}
                  disabled={Boolean(busyAction) || retryingSpeech || aiSpeechActive}
                  onClick={() => void handleRetrySpokenContent()}
                />
              ) : null}
            </div>
          </div>
        </div>

        {transitionProposal ? (
          <div className="mt-3">
            <TopicTransitionProposalCard
              isLastTopic={isLastTopic}
              maxTimeElapsed={maxTimeElapsed}
              reason={transitionProposal.reason}
              disabled={Boolean(busyAction) || completionState !== "active"}
              onAccept={() => void acceptTransitionProposal()}
              onGenerateQuestion={() => void generateQuestionFromTransitionProposal()}
              onDismiss={dismissTransitionProposal}
            />
          </div>
        ) : null}

        <div className="mt-3 grid gap-4 lg:grid-cols-[minmax(0,860px)_240px]">
          <div className="min-w-0 space-y-3">
            <section>
              <div className="flex items-center justify-between">
                <h2 className="text-[14px] font-black leading-tight">
                  会話ログ
                </h2>
                <span className="text-[12px] font-bold text-stone-500">
                  {displayedUtteranceTotal}件
                </span>
              </div>

              <div
                ref={logScrollRef}
                className="mt-2 h-[580px] overflow-y-auto rounded-md border border-dashed border-stone-300 bg-white px-3 py-3 lg:h-[660px]"
              >
                {busyAction === "start" && visibleConversationEntries.length === 0 ? (
                  <EmptyState text="セッションを準備しています" />
                ) : visibleConversationEntries.length === 0 ? (
                  <EmptyState text="発話を入力するとここに表示されます" />
                ) : (
                  <div className="space-y-2">
                    {hiddenUtteranceCount > 0 ? (
                      <div className="rounded-md border border-stone-200 bg-white px-3 py-2 text-center text-[12px] font-bold text-stone-500">
                        以前の発話 {hiddenUtteranceCount} 件
                      </div>
                    ) : null}
                    {visibleConversationEntries.map((entry) => (
                      <SharedRemoteMicConversationBubble
                        key={entry.key}
                        entry={entry}
                        editable={Boolean(session) && completionState === "active" && !session?.ended_at && !busyAction}
                        onPresented={displayTiming.isActive(session?.id ?? "") ? recordDisplayedUtterance : undefined}
                        onUpdate={handleUpdateUtterance}
                        onCancelEdit={handleCancelUtteranceEdit}
                      />
                    ))}
                    <div ref={logEndRef} />
                  </div>
                )}
              </div>
            </section>

            <form onSubmit={handleSubmit}>
              {audioInputError && microphoneMode === "pc" ? (
                <p className="mb-2 rounded-md border border-red-100 bg-red-50 px-3 py-2 text-[12px] font-bold text-red-700">
                  {audioInputError}
                </p>
              ) : null}
              <div className="grid grid-cols-2 gap-2">
                <SpeakerButton
                  active={speaker === "elder"}
                  label="本人"
                  level={microphoneMode === "stereo" ? stereoRoleLevels.elder : audioInputLevels.A}
                  onClick={() => setSpeaker("elder")}
                />
                <SpeakerButton
                  active={speaker === "caregiver"}
                  label="介護者"
                  level={microphoneMode === "stereo" ? stereoRoleLevels.caregiver : audioInputLevels.B}
                  onClick={() => setSpeaker("caregiver")}
                />
              </div>
              <div className="mt-2 flex gap-2">
                <textarea
                  value={draft}
                  onChange={(event) => {
                    const nextDraft = event.target.value;

                    setDraft(nextDraft);
                  }}
                  rows={2}
                  placeholder="発話を入力"
                  className="min-h-20 flex-1 resize-none rounded-md border border-stone-300 bg-white px-3 py-3 text-[15px] leading-relaxed outline-none focus:border-emerald-600 focus:ring-2 focus:ring-emerald-100"
                  disabled={!session || busyAction === "start" || completionState !== "active" || Boolean(session.ended_at)}
                />
                <button
                  type="submit"
                  disabled={!session || !draft.trim() || busyAction === "start" || completionState !== "active" || Boolean(session.ended_at)}
                  className="min-h-20 w-24 rounded-md bg-stone-950 px-3 text-[14px] font-black text-white shadow-sm active:scale-[0.99] disabled:bg-stone-200 disabled:text-stone-400"
                >
                  追加
                </button>
              </div>
            </form>

          </div>

          <div className="space-y-3">

            <DeveloperDialogueTopics
              slotStates={developerSlotStates}
              slotControl={developerSlotControl}
              classificationDebugDetails={developerSlotClassificationDebug}
              currentTopic={currentTopic.slot_name}
              timerDebug={{
                started: topicTimerStarted,
                source: topicTimerSource,
                totalElapsedMs: totalElapsedWithCurrentMs,
                totalRemainingMs,
                budgetMs: topicTargetMs,
                elapsedMs: topicElapsedMs,
                decisionAtMs,
                pausedReason: timerPausedReason,
                maxReached: maxTimeElapsed,
              }}
              aiPreparationStatus={aiProcessingStatus}
              loading={developerSlotLoading}
              error={developerSlotError}
              onRefresh={() => {
                void handleAction("update_slots");
              }}
            />

          </div>
        </div>
        <SpeechCredit />
      </section>
    </main>
  ));
}

function SessionPageLoading() {
  const ui = useLocalizedUi();
  return ui((
    <main className="min-h-screen bg-[#f7f4ec] px-4 py-5 text-stone-950">
      <section className="mx-auto max-w-6xl rounded-md border border-stone-300 bg-white p-4 shadow-sm">
        <div className="text-[13px] font-black text-stone-600">
          セッションを準備しています
        </div>
      </section>
    </main>
  ));
}

function RemoteMicStartPanel(props: {
  sessionMatches: boolean | null;
  participantCode: string;
  connectDisabled: boolean;
  onConnect: () => void;
  dialogueStarted: boolean;
  starting: boolean;
  reading: boolean;
  notice: RemoteMicControlNotice;
  statuses: Record<SpeakerRole, RemoteMicRoleStatus>;
  retryDisabled: boolean;
  onRetry: () => void;
}) {
  const ui = useLocalizedUi();
  const message = props.reading
    ? "テーマを読み上げています"
    : props.starting
      ? "スマホマイクを接続しています"
      : props.dialogueStarted
        ? "対話を開始してください"
        : "参加者IDを入力して「対話を開始」を押してください";
  const issueTitle = props.notice
    ? getRemoteMicStartIssueTitle(props.notice.roles, props.statuses)
    : "";

  return ui((
    <aside className="rounded-md border border-emerald-200 bg-white p-3 shadow-sm">
      <div className="text-[11px] font-black uppercase tracking-[0.08em] text-emerald-700">
        Start
      </div>
      <div className="mt-1 text-[14px] font-black leading-tight text-stone-950">
        {message}
      </div>

      <p className="mt-2 text-[12px] font-bold text-stone-700">会話ログの保存先：<span data-preserve-language>{props.participantCode}</span></p>
      {props.sessionMatches === false ? (
        <p role="alert" className="mt-2 text-[12px] font-bold text-amber-900">
          スマホの接続先がこの対話と一致していません。接続先を切り替えてください。
        </p>
      ) : null}
      <button type="button" onClick={props.onConnect} disabled={props.connectDisabled}
        className="mt-2 min-h-9 w-full rounded-md border border-emerald-300 bg-emerald-50 px-3 text-[12px] font-black text-emerald-950 disabled:opacity-50">
        この対話にマイクを接続
      </button>

      {props.notice ? (
        <div className="mt-3 rounded-md border border-amber-200 bg-amber-50 px-3 py-2">
          <div className="text-[12px] font-black text-amber-950">
            {issueTitle}
          </div>
          <button
            type="button"
            disabled={props.retryDisabled}
            onClick={props.onRetry}
            className="mt-2 min-h-9 w-full rounded-md border border-amber-300 bg-white px-3 text-[12px] font-black text-amber-950 active:scale-[0.99] disabled:bg-stone-100 disabled:text-stone-400"
          >
            再接続する
          </button>
        </div>
      ) : null}
    </aside>
  ));
}

function DialogueSetupGuide(props: {
  hasParticipantCode: boolean;
  isEditingParticipantCode: boolean;
  microphonesConnected: boolean;
  microphonesReady: boolean;
  statuses: Record<SpeakerRole, RemoteMicRoleStatus>;
  onEditParticipantCode: () => void;
}) {
  const ui = useLocalizedUi();
  const currentStep = !props.hasParticipantCode
    ? 0
    : !props.microphonesConnected
      ? 1
      : !props.microphonesReady
        ? 2
        : 3;
  const elderConnected = props.statuses.elder.status === "connected";
  const caregiverConnected = props.statuses.caregiver.status === "connected";
  const elderReady = props.statuses.elder.ready === true;
  const caregiverReady = props.statuses.caregiver.ready === true;
  const nextAction =
    currentStep === 0
      ? "まず参加者IDを設定してください。"
      : currentStep === 1
        ? "本人用・介護者用スマホでマイクページを開いて接続してください。"
        : currentStep === 2
          ? "各スマホでマイク開始を押してください。"
          : "準備完了です。このまま対話を始めてください。";
  const steps = [
    {
      label: "参加者ID",
      detail: props.hasParticipantCode
        ? "設定済み"
        : props.isEditingParticipantCode
          ? "入力中"
          : "未設定",
    },
    {
      label: "マイク接続",
      detail: `本人 ${elderConnected ? "接続" : "未接続"} / 介護者 ${
        caregiverConnected ? "接続" : "未接続"
      }`,
    },
    {
      label: "マイク開始",
      detail: `本人 ${elderReady ? "ready" : remoteMicReasonLabel(props.statuses.elder)} / 介護者 ${
        caregiverReady ? "ready" : remoteMicReasonLabel(props.statuses.caregiver)
      }`,
    },
    {
      label: "対話開始",
      detail: props.microphonesReady ? "開始できます" : "待機中",
    },
  ];

  return ui((
    <aside className="rounded-md border border-emerald-200 bg-white shadow-sm">
      <details className="group">
        <summary className="flex cursor-pointer list-none items-start justify-between gap-2 px-3 py-3 [&::-webkit-details-marker]:hidden">
          <div className="min-w-0">
            <div className="text-[11px] font-black uppercase tracking-[0.08em] text-emerald-700">
              Setup
            </div>
            <h2 className="mt-0.5 text-[14px] font-black leading-tight">
              開始までの手順
            </h2>
            <p className="mt-1 text-[11px] font-bold leading-relaxed text-emerald-800">
              {nextAction}
            </p>
          </div>
          <span className="grid h-7 w-7 shrink-0 place-items-center rounded-md border border-emerald-100 bg-emerald-50 text-[13px] font-black leading-none text-emerald-900 transition group-open:rotate-180">
            ▾
          </span>
        </summary>

        <div className="border-t border-emerald-100 px-3 pb-3 pt-3">
          {!props.hasParticipantCode ? (
            <button
              type="button"
              onClick={props.onEditParticipantCode}
              className="mb-3 min-h-8 w-full rounded-md bg-emerald-700 px-2.5 text-[12px] font-black text-white"
            >
              ID設定
            </button>
          ) : null}

          <ol className="space-y-2">
            {steps.map((step, index) => {
              const state =
                index < currentStep
                  ? "done"
                  : index === currentStep
                    ? "current"
                    : "pending";

              return (
                <li
                  key={step.label}
                  className={`rounded-md border px-2.5 py-2 ${
                    state === "done"
                      ? "border-emerald-200 bg-emerald-50"
                      : state === "current"
                        ? "border-stone-900 bg-stone-50"
                        : "border-stone-200 bg-white"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[12px] font-black text-stone-900">
                      {index + 1}. {step.label}
                    </span>
                    <span
                      className={`rounded-md px-1.5 py-0.5 text-[10px] font-black ${
                        state === "done"
                          ? "bg-emerald-100 text-emerald-900"
                          : state === "current"
                            ? "bg-stone-900 text-white"
                            : "bg-stone-100 text-stone-500"
                      }`}
                    >
                      {state === "done"
                        ? "完了"
                        : state === "current"
                          ? "現在"
                          : "待機"}
                    </span>
                  </div>
                  <div className="mt-1 text-[11px] font-bold leading-relaxed text-stone-600">
                    {step.detail}
                  </div>
                </li>
              );
            })}
          </ol>
        </div>
      </details>
    </aside>
  ));
}

function RemoteMicrophonePanel(props: {
  sessionId: string;
  statuses: Record<SpeakerRole, RemoteMicRoleStatus>;
  notice: RemoteMicControlNotice;
  connecting: boolean;
  onConnect: () => void;
}) {
  const ui = useLocalizedUi();
  const disabled = !props.sessionId || props.connecting;

  return ui((
    <aside className="rounded-md border border-stone-300 bg-white p-3 shadow-sm">
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="text-[11px] font-black uppercase tracking-[0.08em] text-stone-500">
            Fixed Mic
          </div>
          <h2 className="mt-0.5 text-[14px] font-black leading-tight">
            スマートフォンマイク
          </h2>
        </div>
        <button
          type="button"
          disabled={disabled}
          onClick={props.onConnect}
          className="min-h-9 shrink-0 rounded-md border border-stone-300 bg-white px-3 text-[12px] font-black text-stone-800 active:scale-[0.99] disabled:bg-stone-100 disabled:text-stone-400"
        >
          {props.connecting ? "確認中" : "接続確認"}
        </button>
      </div>

      {props.notice ? (
        <div className="mt-3 rounded-md border border-amber-200 bg-amber-50 px-3 py-2">
          <div className="text-[11px] font-black text-amber-900">
            {props.notice.title}
          </div>
          <div className="mt-1 text-[11px] font-bold leading-relaxed text-amber-900">
            {formatRemoteMicControlNotice(props.notice)}
          </div>
        </div>
      ) : null}

      <div className="mt-3 space-y-3">
        <RemoteMicrophoneStatus
          label="介護者マイク"
          role="caregiver"
          roleStatus={props.statuses.caregiver}
        />
        <RemoteMicrophoneStatus
          label="本人マイク"
          role="elder"
          roleStatus={props.statuses.elder}
        />
      </div>
    </aside>
  ));
}

function RemoteMicrophoneStatus(props: {
  label: string;
  role: SpeakerRole;
  roleStatus: RemoteMicRoleStatus;
}) {
  const ui = useLocalizedUi();
  const connected = props.roleStatus.status === "connected";
  const status = remoteMicStatusLabel(props.roleStatus.status);

  return ui((
    <div className="rounded-md border border-stone-200 bg-stone-50 px-3 py-2">
      <div className="flex items-center justify-between gap-2">
        <div className="text-[12px] font-black text-stone-900">
          {props.label}
        </div>
        <div
          className={`rounded-full px-2 py-0.5 text-[10px] font-black ${
            connected
              ? "bg-emerald-100 text-emerald-900"
              : "bg-stone-200 text-stone-600"
          }`}
        >
          {status}
        </div>
      </div>
      <div className="mt-2">
        <div className="mb-1 flex items-center justify-between text-[10px] font-bold text-stone-500">
          <span>{remoteMicActivityLabel(props.roleStatus)}</span>
          <span>{props.roleStatus.lastHeartbeatAt ? formatDateTime(props.roleStatus.lastHeartbeatAt) : "-"}</span>
        </div>
      </div>
    </div>
  ));
}

function remoteMicActivityLabel(roleStatus: RemoteMicRoleStatus) {
  if (roleStatus.captureState === "reconnecting") {
    return `再接続中${roleStatus.reconnectAttempt ? ` ${roleStatus.reconnectAttempt}/5` : ""}`;
  }
  if (roleStatus.captureState === "error") return "手動確認が必要";
  if (roleStatus.captureState === "suppressed") return "AI音声中ミュート";
  if (roleStatus.captureState === "listening") return "送信中";
  return remoteMicReasonLabel(roleStatus);
}

function remoteMicReasonLabel(roleStatus: RemoteMicRoleStatus) {
  switch (roleStatus.readyReason) {
    case "heartbeat_stale":
      return "未接続";
    case "realtime_not_connected":
      return "Realtime未接続";
    case "capture_not_listening":
      return roleStatus.captureState === "suppressed" ? "AI音声中" : "待機中";
    default:
      return "待機中";
  }
}

function remoteMicStatusLabel(status: RemoteMicConnectionStatus) {
  switch (status) {
    case "connected":
      return "接続済み";
    case "disconnected":
    default:
      return "切断";
  }
}

async function deactivateFixedRemoteMics() {
  const response = await fetch("/api/remote-mic/fixed/active", { method: "DELETE" });
  if (!response.ok) throw new Error("スマホマイクの接続先を解除できませんでした。");
}

async function activateFixedRemoteMics(sessionId: string) {
  const { response, data } = await fetchJsonResponse<FixedRemoteMicActiveResponse>("/api/remote-mic/fixed/active", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sessionId }),
  });

  if (!response.ok) {
    throw new Error(`Fixed remote microphone activation failed: ${response.status}`);
  }

  const now = Date.now();

  if (!data?.active || data.active.sessionId !== sessionId) {
    return emptyFixedRemoteMicStatus();
  }

  return {
    sessionMatches: true,
    dialogueStartedAt: data.active.dialogueStartedAt,
    roles: {
      elder: toFixedRemoteMicStatus(data.active.roles.elder, now),
      caregiver: toFixedRemoteMicStatus(data.active.roles.caregiver, now),
    },
  };
}

async function fetchFixedRemoteMicStatus(sessionId: string) {
  const { response, data } = await fetchJsonResponse<FixedRemoteMicActiveResponse>(
    `/api/remote-mic/fixed/active?sessionId=${encodeURIComponent(sessionId)}`,
    { cache: "no-store" },
  );

  if (!response.ok) {
    throw new Error(`Fixed remote microphone status failed: ${response.status}`);
  }

  const now = Date.now();

  if (!data?.active || data.active.sessionId !== sessionId) {
    return emptyFixedRemoteMicStatus();
  }

  return {
    sessionMatches: true,
    dialogueStartedAt: data.active.dialogueStartedAt,
    roles: {
      elder: toFixedRemoteMicStatus(data.active.roles.elder, now),
      caregiver: toFixedRemoteMicStatus(data.active.roles.caregiver, now),
    },
  };
}

function emptyFixedRemoteMicStatus() {
  return {
    sessionMatches: false,
    dialogueStartedAt: null,
    roles: {
      elder: { status: "disconnected", ready: false, readyReason: "heartbeat_stale" },
      caregiver: { status: "disconnected", ready: false, readyReason: "heartbeat_stale" },
    },
  } satisfies {
    sessionMatches: boolean;
    dialogueStartedAt: string | null;
    roles: Record<SpeakerRole, RemoteMicRoleStatus>;
  };
}

function toFixedRemoteMicStatus(
  roleState: FixedRemoteMicActiveState["roles"][SpeakerRole],
  now: number,
): RemoteMicRoleStatus {
  const lastSeenAt = roleState.lastSeenAt ? new Date(roleState.lastSeenAt).getTime() : null;
  const heartbeatFresh =
    lastSeenAt !== null && Number.isFinite(lastSeenAt) && now - lastSeenAt <= 45_000;
  const connected = heartbeatFresh && roleState.realtimeConnected &&
    (roleState.captureState === "listening" || roleState.captureState === "suppressed");
  const readyReason = !heartbeatFresh
    ? "heartbeat_stale"
    : !roleState.realtimeConnected
      ? "realtime_not_connected"
      : roleState.captureState !== "listening" || roleState.muted !== false
        ? "capture_not_listening"
        : null;

  return {
    status: connected ? "connected" : "disconnected",
    ready: readyReason === null,
    readyReason,
    lastHeartbeatAt: roleState.lastSeenAt,
    muted: roleState.muted,
    realtimeConnected: roleState.realtimeConnected,
    captureState: roleState.captureState,
    reconnectAttempt: roleState.reconnectAttempt ?? undefined,
    reconnectReason: roleState.reconnectReason,
  };
}

async function waitForFixedRemoteMicsReady(sessionId: string) {
  const deadline = Date.now() + REMOTE_MIC_START_READY_TIMEOUT_MS;
  let latest = await fetchFixedRemoteMicStatus(sessionId);

  while (Date.now() <= deadline) {
    if (
      latest.roles.elder.ready === true &&
      latest.roles.caregiver.ready === true
    ) {
      return { ok: true as const, status: latest };
    }

    await sleep(REMOTE_MIC_START_READY_POLL_MS);
    latest = await fetchFixedRemoteMicStatus(sessionId);
  }

  return { ok: false as const, status: latest };
}

function getRemoteMicStartIssue(
  statuses: Record<SpeakerRole, RemoteMicRoleStatus>,
): { roles: SpeakerRole[]; reason: RemoteMicControlIssueReason } {
  const roles = (["elder", "caregiver"] as const).filter(
    (role) => statuses[role].ready !== true,
  );
  const targetRoles: SpeakerRole[] = roles.length > 0 ? roles : ["elder", "caregiver"];
  const issue = getRemoteMicControlIssue(statuses, {
    captureState: "listening",
    targetRoles,
  });

  return issue ?? { roles: targetRoles, reason: "capture_resume_pending" };
}

function getRemoteMicStartIssueTitle(
  roles: SpeakerRole[],
  statuses: Record<SpeakerRole, RemoteMicRoleStatus>,
) {
  const role = roles[0] ?? "elder";
  const roleName = role === "elder" ? "本人用スマホ" : "介護者用スマホ";
  const status = statuses[role];

  if (
    status.status === "connected" &&
    status.realtimeConnected !== true &&
    status.captureState === "idle"
  ) {
    return `${roleName}で「マイクを接続」を押してください`;
  }

  return `${roleName}の接続を確認してください`;
}

function getRemoteMicControlIssue(
  statuses: Record<SpeakerRole, RemoteMicRoleStatus>,
  input: {
    captureState: "suppressed" | "listening";
    targetRoles: SpeakerRole[];
  },
): { ok: false; roles: SpeakerRole[]; reason: RemoteMicControlIssueReason } | null {
  for (const role of input.targetRoles) {
    const status = statuses[role];
    if (status.status !== "connected") {
      return { ok: false, roles: [role], reason: "heartbeat_stale" };
    }
    if (status.realtimeConnected !== true) {
      return { ok: false, roles: [role], reason: "realtime_disconnected" };
    }
    if (status.captureState === "error") {
      return {
        ok: false,
        roles: [role],
        reason:
          input.captureState === "suppressed"
            ? "capture_suppress_failed"
            : "capture_resume_failed",
      };
    }
    if (status.captureState !== input.captureState ||
        (input.captureState === "listening" && status.muted !== false) ||
        (input.captureState === "suppressed" && status.muted !== true)) {
      return {
        ok: false,
        roles: [role],
        reason:
          input.captureState === "suppressed"
            ? "capture_suppress_pending"
            : "capture_resume_pending",
      };
    }
  }

  return null;
}

function isTerminalRemoteMicControlIssue(reason: RemoteMicControlIssueReason) {
  return (
    reason === "heartbeat_stale" ||
    reason === "realtime_disconnected" ||
    reason === "capture_suppress_failed" ||
    reason === "capture_resume_failed" ||
    reason === "state_update_failed" ||
    reason === "session_mismatch"
  );
}

function formatRemoteMicControlNotice(notice: NonNullable<RemoteMicControlNotice>) {
  const roleLabels = notice.roles.map((role) => speakerLabel(role)).join("、");
  return `${roleLabels || "スマートフォンマイク"}: ${remoteMicControlReasonLabel(
    notice.reason,
  )}`;
}

function remoteMicControlReasonLabel(reason: RemoteMicControlIssueReason) {
  switch (reason) {
    case "heartbeat_stale":
      return "スマホ側の接続確認が途切れています。";
    case "realtime_disconnected":
      return "OpenAI Realtimeへの接続が切れています。";
    case "capture_suppress_failed":
      return "AI音声前のマイク一時停止に失敗しました。";
    case "capture_resume_failed":
      return "AI音声後のマイク復帰に失敗しました。";
    case "state_update_failed":
      return "共有マイク状態を確認できませんでした。";
    case "session_mismatch":
      return "スマホ側が別のセッションを参照しています。";
    case "capture_suppress_pending":
      return "AI音声前のマイク一時停止を確認中です。";
    case "capture_resume_pending":
      return "AI音声後のマイク復帰を確認中です。";
  }
}

function LevelBar(props: { value: number; tone: "emerald" | "sky" }) {
  const ui = useLocalizedUi();
  const width = `${Math.round(Math.min(1, Math.max(0, props.value)) * 100)}%`;

  return ui((
    <div className="h-2 overflow-hidden rounded-full bg-stone-100">
      <div
        className={`h-full ${props.tone === "sky" ? "bg-sky-600" : "bg-emerald-600"}`}
        style={{ width }}
      />
    </div>
  ));
}

function DeveloperDialogueTopics(props: {
  slotStates: SlotState[];
  slotControl: SlotControlDebugState | null;
  classificationDebugDetails: SlotClassificationDebugDetails | null;
  currentTopic: string;
  timerDebug: {
    started: boolean;
    source: TopicTimerStartSource | null;
    totalElapsedMs: number;
    totalRemainingMs: number;
    budgetMs: number;
    elapsedMs: number;
    decisionAtMs: number;
    pausedReason: string | null;
    maxReached: boolean;
  };
  aiPreparationStatus: string;
  loading: boolean;
  error: string;
  onRefresh: () => void;
}) {
  const ui = useLocalizedUi();
  const slotControl =
    props.slotControl ??
    buildSlotControlDebugState({
      slots: props.slotStates,
      currentTopic: props.currentTopic,
    });
  const filledCount = props.slotStates.filter(
    (slot) => isTerminalSlotStatus(slot.status),
  ).length;
  const summaryText = props.loading
    ? "\u66f4\u65b0\u4e2d"
    : props.slotStates.length
      ? `${filledCount}/${props.slotStates.length}`
      : "\u30b9\u30ed\u30c3\u30c8\u306a\u3057";

  return ui((
    <aside className="rounded-md border border-stone-300 bg-white shadow-sm">
      <details>
        <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-3 py-3 marker:hidden">
          <div>
            <div className="text-[11px] font-black tracking-[0.08em] text-stone-500">
              {"\u30c6\u30fc\u30de"}
            </div>
            <h2 className="mt-1 text-[14px] font-black leading-tight text-stone-950">
              {"\u30b9\u30ed\u30c3\u30c8\u72b6\u6cc1"}
            </h2>
          </div>
          <div className="flex items-center gap-2">
            <span className="text-[11px] font-bold text-stone-500">{summaryText}</span>
            <span className="rounded-md border border-stone-300 bg-stone-50 px-2 py-1 text-[11px] font-black text-stone-700">
              {"\u958b\u304f"}
            </span>
          </div>
        </summary>

        <div className="border-t border-stone-200 px-3 pb-3 pt-3">
          <div className="flex justify-end">
            <button
              type="button"
              onClick={props.onRefresh}
              className="min-h-8 rounded-md border border-stone-300 bg-stone-50 px-2 text-[11px] font-black text-stone-700 active:scale-[0.99]"
            >
              {"\u66f4\u65b0"}
            </button>
          </div>

          {props.error ? (
        <p className="mt-2 rounded-md border border-red-100 bg-red-50 px-2 py-1.5 text-[11px] font-bold text-red-700">
          {props.error}
        </p>
      ) : null}

      <div className="mt-3 space-y-2">
        {slotControl.mainSlots.map((mainSlot) => (
          <details
            key={mainSlot.topicId}
            open={mainSlot.isCurrentTopic}
            className={`rounded-md border px-2 py-2 ${
              mainSlot.isCurrentTopic
                ? "border-emerald-200 bg-emerald-50"
                : "border-stone-200 bg-stone-50"
            }`}
          >
            <summary className="cursor-pointer text-[12px] font-black leading-snug text-stone-900">
              {mainSlot.isCurrentTopic ? "▼ " : "▶ "}
              {mainSlot.label}
            </summary>
            <div className="mt-2 space-y-1.5">
              {mainSlot.subSlots.map((subSlot) => (
                <div
                  key={`${mainSlot.topicId}-${subSlot.id}`}
                  className="rounded-md bg-white px-2 py-1.5 text-[11px] leading-snug text-stone-700"
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-black text-stone-900">{subSlot.label}</span>
                    {subSlot.status === "unanswered" ? (
                      <MiniPill text="未回答" tone="stone" />
                    ) : null}
                    {subSlot.inDeferredQueue || subSlot.status === "deferred" ? (
                      <MiniPill text="保留" tone="amber" />
                    ) : null}
                    {subSlot.canAskAgain ? <MiniPill text="再質問可" tone="stone" /> : null}
                  </div>
                </div>
              ))}
            </div>
          </details>
        ))}
      </div>
        </div>
      </details>
    </aside>
  ));
}

type SlotClassificationDebugRow = {
  key: string;
  mainSlotId: string;
  subSlotId: string;
  status: "accepted" | "rejected" | "candidate";
  rejectionReason?: string;
  evidenceUtteranceIds: string[];
  completion?: string;
  responseState?: string;
  reasonCode?: string | null;
  depth?: string;
};

function buildSlotClassificationDebugRows(
  debug: SlotClassificationDebugDetails | null,
  slotControl: SlotControlDebugState,
): SlotClassificationDebugRow[] {
  if (!debug) return [];

  const rows: SlotClassificationDebugRow[] = [];
  const seenKeys = new Set<string>();

  for (const candidate of debug.accepted ?? []) {
    rows.push(
      buildSlotClassificationDebugRow(candidate, "accepted", slotControl, rows.length),
    );
    seenKeys.add(slotClassificationCandidateKey(candidate));
  }

  for (const rejected of debug.rejected ?? []) {
    const candidate = rejected.candidate ?? {};
    rows.push(
      buildSlotClassificationDebugRow(
        candidate,
        "rejected",
        slotControl,
        rows.length,
        rejected.rejectionReason ?? rejected.reason,
        rejected.utteranceIds,
      ),
    );
    seenKeys.add(slotClassificationCandidateKey(candidate));
  }

  for (const candidate of debug.candidates ?? []) {
    const key = slotClassificationCandidateKey(candidate);
    if (seenKeys.has(key)) continue;
    rows.push(
      buildSlotClassificationDebugRow(candidate, "candidate", slotControl, rows.length),
    );
  }

  return rows.slice(0, 30);
}

function buildSlotClassificationDebugRow(
  candidate: SlotClassificationCandidateDebug,
  status: SlotClassificationDebugRow["status"],
  slotControl: SlotControlDebugState,
  index: number,
  rejectionReason?: string,
  rejectedUtteranceIds?: unknown,
): SlotClassificationDebugRow {
  const mainSlotId = candidate.mainSlotId ?? "";
  const subSlotId = candidate.subSlotId ?? "";
  const stored = findSubSlotControlState(slotControl, mainSlotId, subSlotId);
  const candidateEvidenceIds = normalizeDebugStringList(
    candidate.evidenceUtteranceIds,
  );

  return {
    key: `${status}-${index}-${mainSlotId}-${subSlotId}`,
    mainSlotId,
    subSlotId,
    status,
    rejectionReason,
    evidenceUtteranceIds: candidateEvidenceIds.length
      ? candidateEvidenceIds
      : normalizeDebugStringList(rejectedUtteranceIds),
    completion: stored?.completion,
    responseState: stored?.responseState,
    reasonCode: stored?.reasonCode,
    depth: stored?.depth,
  };
}

function findSubSlotControlState(
  slotControl: SlotControlDebugState,
  mainSlotId: string,
  subSlotId: string,
) {
  const mainSlot = slotControl.mainSlots.find(
    (slot) => slot.topicId === mainSlotId || slot.id === mainSlotId,
  );
  return mainSlot?.subSlots.find((subSlot) => subSlot.id === subSlotId);
}

function slotClassificationCandidateKey(candidate: SlotClassificationCandidateDebug) {
  return `${candidate.mainSlotId ?? ""}:${candidate.subSlotId ?? ""}:${normalizeDebugStringList(
    candidate.evidenceUtteranceIds,
  ).join(",")}`;
}

function normalizeDebugStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

function StatusPill(props: { status: string }) {
  const ui = useLocalizedUi();
  return ui((
    <span
      className={`rounded-full border px-1.5 py-0.5 text-[10px] font-black ${slotStatusClassName(
        props.status,
      )}`}
    >
      {slotStatusLabel(props.status)}
    </span>
  ));
}

function MiniPill(props: { text: string; tone: "amber" | "stone" }) {
  const ui = useLocalizedUi();
  return ui((
    <span
      className={`rounded-full px-1.5 py-0.5 text-[10px] font-black ${
        props.tone === "amber"
          ? "bg-amber-100 text-amber-800"
          : "bg-stone-100 text-stone-700"
      }`}
    >
      {props.text}
    </span>
  ));
}

function slotStatusLabel(status: string) {
  const labels: Record<string, string> = {
    unanswered: "未回答",
    partially_answered: "部分回答",
    partial: "部分回答",
    answered: "回答済み",
    filled: "回答済み",
    not_applicable: "該当なし",
    no_preference: "該当なし",
    declined: "辞退",
    prefer_not_to_answer: "辞退",
    unable_to_verbalize: "言語化困難",
    cannot_verbalize: "言語化困難",
    not_considered: "未検討",
    needs_follow_up: "要確認",
    deferred: "保留",
  };

  return labels[status] ?? status;
}

function slotStatusClassName(status: string) {
  if (status === "answered" || status === "filled") {
    return "border-emerald-200 bg-emerald-50 text-emerald-800";
  }
  if (status === "partially_answered" || status === "partial" || status === "needs_follow_up") {
    return "border-amber-200 bg-amber-50 text-amber-800";
  }
  if (
    status === "not_applicable" ||
    status === "no_preference" ||
    status === "declined" ||
    status === "prefer_not_to_answer"
  ) {
    return "border-sky-200 bg-sky-50 text-sky-800";
  }
  if (status === "unable_to_verbalize" || status === "cannot_verbalize") {
    return "border-violet-200 bg-violet-50 text-violet-800";
  }

  return "border-stone-200 bg-stone-100 text-stone-700";
}

function TopicTransitionProposalCard(props: {
  isLastTopic: boolean;
  maxTimeElapsed: boolean;
  reason: ProposalReason;
  disabled: boolean;
  onAccept: () => void;
  onGenerateQuestion: () => void;
  onDismiss: () => void;
}) {
  const ui = useLocalizedUi();
  const reasonLabel = proposalReasonLabel(props.reason);
  const isReadyToEnd = props.reason === "ready_to_end";

  return ui((
    <section className="rounded-md border border-amber-200 bg-amber-50 px-4 py-3 shadow-sm">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-[12px] font-black text-amber-800">
            AIからの提案
          </div>
          <p className="mt-1 text-[15px] font-black leading-relaxed text-stone-950">
            {isReadyToEnd
              ? "話し合いを終了しますか、それとも話し合いを続けますか？"
              : props.isLastTopic
              ? "このテーマの話を続けますか、それとも全体終了確認へ進みますか？"
              : "このテーマの話を続けますか、それとも次の話題へ移りますか？"}
          </p>
          <div className="mt-1 flex flex-wrap gap-1.5 text-[11px] font-bold text-stone-600">
            <span className="rounded-full bg-white px-2 py-0.5">
              {reasonLabel}
            </span>
            {props.maxTimeElapsed ? (
              <span className="rounded-full bg-white px-2 py-0.5">
                最大時間到達
              </span>
            ) : null}
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={props.onAccept}
            disabled={props.disabled}
            className="min-h-9 rounded-md bg-stone-950 px-3 text-[12px] font-black text-white disabled:bg-stone-300"
          >
            {isReadyToEnd
              ? "話し合いを終了する"
              : props.isLastTopic
              ? "全体終了確認へ進む"
              : "次の話題へ進む"}
          </button>
          <button
            type="button"
            onClick={props.onGenerateQuestion}
            disabled={props.disabled}
            className="min-h-9 rounded-md border border-amber-300 bg-white px-3 text-[12px] font-black text-amber-900 disabled:text-stone-400"
          >
            {isReadyToEnd ? "質問を生成して続ける" : "質問を生成して、このテーマを続ける"}
          </button>
          <button
            type="button"
            onClick={props.onDismiss}
            disabled={props.disabled}
            className="min-h-9 rounded-md border border-stone-300 bg-white px-3 text-[12px] font-black text-stone-700 disabled:text-stone-400"
          >
            {isReadyToEnd ? "話し合いを続ける" : "今の質問のまま、このテーマを続ける"}
          </button>
        </div>
      </div>
    </section>
  ));
}

function SessionCompletionPanel(props: {
  state: SessionCompletionState;
  finalMinutes: { id: string; markdown: string; json?: unknown; created_at: string } | null;
  error: string;
  participantCode: string;
  sessionId: string;
  onRetry: () => void;
}) {
  const ui = useLocalizedUi();
  if (props.state === "failed") {
    return ui((
      <section className="rounded-md border border-red-200 bg-red-50 px-4 py-3">
        <div className="text-[13px] font-black text-red-800">議事録生成エラー</div>
        <p className="mt-1 text-[13px] font-bold text-red-700">{props.error}</p>
        <button
          type="button"
          onClick={props.onRetry}
          className="mt-2 min-h-9 rounded-md bg-red-700 px-3 text-[12px] font-black text-white"
        >
          議事録を再生成
        </button>
      </section>
    ));
  }

  return ui((
    <section className="rounded-md border border-emerald-200 bg-white px-5 py-5 shadow-sm">
      <div className="text-[20px] font-black text-stone-950">話し合いが終了しました</div>
      <p className="mt-2 text-[14px] font-bold leading-relaxed text-stone-700">
        今回の話し合いから議事録を作成しました。議事録では、本人の考えだけでなく、背景・理由・迷い・条件・根拠となった発言を確認できます。
      </p>
      <div className="mt-3 rounded-md border border-stone-200 bg-stone-50 px-3 py-2 text-[13px] font-bold text-stone-700">
        参加者ID: <span className="font-black text-stone-950"><span data-preserve-language>{props.participantCode}</span></span>
      </div>
      {props.finalMinutes ? (
        <div className="mt-4 flex flex-wrap gap-2">
          <a
            href={`/minutes?sessionId=${encodeURIComponent(props.sessionId)}`}
            className="rounded-md bg-emerald-700 px-4 py-2 text-[13px] font-black text-white"
          >
            議事録を確認する
          </a>
          <button
            type="button"
            onClick={() => window.location.assign("/session")}
            className="rounded-md border border-stone-300 bg-white px-4 py-2 text-[13px] font-black text-stone-700"
          >
            新しい対話を開始する
          </button>
        </div>
      ) : null}
    </section>
  ));
}

function TopicTimer(props: {
  topicIndex: number;
  topicCount: number;
  totalRemainingSeconds: number;
  topicRemainingSeconds: number;
  progress: number;
  pausedReason: string | null;
}) {
  const ui = useLocalizedUi();
  const timerColor = props.pausedReason ? "#78716c" : "#047857";
  const progressDegrees = Math.round(props.progress * 360);
  const formattedTotalTime = formatTimerSeconds(
    Math.max(0, props.totalRemainingSeconds),
  );
  const formattedTopicTime = formatTimerSeconds(
    Math.max(0, props.topicRemainingSeconds),
  );

  return ui((
    <div className="mx-auto flex h-[296px] w-[296px] shrink-0 flex-col rounded-md border border-stone-200 bg-white p-5 shadow-md lg:mx-0 lg:h-[316px] lg:w-[316px]">
      <div className="text-center text-[14px] font-black text-emerald-700">
        残り時間
      </div>
      <div className="mt-2 flex min-h-0 flex-1 items-center justify-center">
        <div
          className="grid aspect-square h-full max-h-[172px] place-items-center rounded-full"
          style={{
            background: `conic-gradient(${timerColor} ${progressDegrees}deg, #d6d3d1 0deg)`,
          }}
        >
          <div className="grid h-[74%] w-[74%] place-items-center rounded-full bg-white text-center">
            <div>
              <div className="text-[11px] font-black leading-none text-stone-500">
                {props.topicIndex}/{props.topicCount}
              </div>
              <div className="mt-1 text-[32px] font-black leading-none text-emerald-800">
                {formattedTopicTime}
              </div>
              <div className="mt-2 text-[11px] font-black leading-none text-stone-500">
                目安 残り
              </div>
            </div>
          </div>
        </div>
      </div>
      <div className="mt-2 space-y-1 text-[11px] font-bold leading-tight text-stone-600">
        <div className="flex justify-between gap-2 text-[24px]">
          <span>対話全体</span>
          <span className="font-black text-emerald-800">残り {formattedTotalTime}</span>
        </div>
        {props.pausedReason ? (
          <div className="rounded-md border border-amber-200 bg-amber-50 px-2 py-1 text-center text-[10px] font-black text-amber-800">
            <div>{props.pausedReason}</div>
            <div>対話タイマーは停止中</div>
          </div>
        ) : null}
      </div>
    </div>
  ));
}

function getPendingPrompt(buttonType: ButtonType): PromptPanelState {
  if (buttonType === "next_question") {
    return {
      title: "AI質問生成",
      body: "質問を作成しています",
      tone: "status",
    };
  }

  if (buttonType === "switch_topic") {
    return {
      title: "次の話題へ",
      body: "現在のテーマを保存し、次の話題へ移動しています。",
      tone: "status",
    };
  }

  if (buttonType === "check_end") {
    return {
      title: "全体終了確認",
      body: "今日の対話を終えてよいか確認しています。",
      tone: "status",
    };
  }

  return {
    title: "議事録生成",
    body: "会話ログから議事録を生成しています。",
    tone: "status",
  };
}

function isRestorablePrompt(
  prompt: PromptPanelState | null,
): prompt is PromptPanelState {
  return (
    prompt?.tone === "question" ||
    prompt?.tone === "switch" ||
    prompt?.tone === "end"
  );
}

function EmptyState(props: { text: string }) {
  const ui = useLocalizedUi();
  return ui((
    <div className="flex min-h-full items-center justify-center rounded-md bg-white px-4 text-center text-[13px] font-bold text-stone-500">
      {props.text}
    </div>
  ));
}

function SpeakerButton(props: {
  active: boolean;
  label: string;
  level: number;
  onClick: () => void;
}) {
  const ui = useLocalizedUi();

  return ui((
    <button
      type="button"
      data-push-to-talk="true"
      aria-pressed={props.active}
      onClick={props.onClick}
      className={`min-h-12 rounded-md border px-3 py-2 text-[13px] font-black active:scale-[0.99] ${
        props.active
          ? "border-emerald-700 bg-emerald-700 text-white"
          : "border-stone-300 bg-white text-stone-700"
      }`}
    >
      <span>{props.label}</span>

    </button>
  ));
}

function RemoteMicConversationBubble(props: {
  entry: RemoteMicConversationEntry;
  onUpdate: (utteranceId: string, speaker: Speaker, text: string) => Promise<void>;
  onDelete: (utteranceId: string) => Promise<void>;
}) {
  const ui = useLocalizedUi();
  if (props.entry.kind === "live") {
    return ui(<RemoteMicLiveSpeechBubble transcript={props.entry.transcript} />);
  }

  return ui((
    <SpeechBubble
      utterance={props.entry.utterance}
      onUpdate={props.onUpdate}
      onDelete={props.onDelete}
    />
  ));
}

function RemoteMicLiveSpeechBubble(props: { transcript: LiveTranscript }) {
  const ui = useLocalizedUi();
  const isSpeakerB = props.transcript.role === "caregiver";
  const isPartial = props.transcript.status === "partial";

  return ui((
    <div className={`flex ${isSpeakerB ? "justify-end" : "justify-start"}`}>
      <article
        className={`max-w-[88%] rounded-md border px-3 py-1.5 shadow-sm ${
          isSpeakerB
            ? "border-sky-200 bg-sky-50 text-sky-950"
            : "border-emerald-200 bg-emerald-50 text-stone-950"
        } ${isPartial ? "border-dashed opacity-75" : ""}`}
      >
        <div className="mb-0.5 flex items-center justify-between gap-3">
          <div
            className={`text-[10px] font-black ${
              isSpeakerB ? "text-sky-700" : "text-emerald-700"
            }`}
          >
            {isSpeakerB ? "介護者" : "本人"}
          </div>
          {isPartial ? (
            <div
              className={`rounded-md px-2 py-0.5 text-[10px] font-black ${
                isSpeakerB
                  ? "bg-sky-100 text-sky-700"
                  : "bg-emerald-100 text-emerald-700"
              }`}
            >
              認識中
            </div>
          ) : null}
        </div>
        <p className="whitespace-pre-wrap break-words text-[14px] leading-snug">
          <span data-preserve-language>{props.transcript.text}</span>
        </p>
        <time
          className={`mt-1 block text-[10px] font-bold ${
            isSpeakerB ? "text-sky-500" : "text-emerald-600"
          }`}
        >
          {formatDateTime(
            props.transcript.finalizedAt ?? props.transcript.startedAt,
          )}
        </time>
      </article>
    </div>
  ));
}

function SpeechBubble(props: {
  utterance: Utterance;
  onUpdate: (utteranceId: string, speaker: Speaker, text: string) => Promise<void>;
  onDelete: (utteranceId: string) => Promise<void>;
}) {
  const ui = useLocalizedUi();
  const normalizedSpeaker = normalizeSpeaker(props.utterance.speaker);
  const isSpeakerB = normalizedSpeaker === "caregiver";
  const [isEditing, setIsEditing] = useState(false);
  const [editSpeaker, setEditSpeaker] = useState<Speaker>(normalizedSpeaker);
  const [editText, setEditText] = useState(props.utterance.text);
  const [isSaving, setIsSaving] = useState(false);
  const [errorText, setErrorText] = useState("");

  useEffect(() => {
    if (isEditing) return;

    setEditSpeaker(normalizeSpeaker(props.utterance.speaker));
    setEditText(props.utterance.text);
    setErrorText("");
  }, [
    isEditing,
    props.utterance.id,
    props.utterance.speaker,
    props.utterance.text,
  ]);

  async function saveEdit() {
    setIsSaving(true);
    setErrorText("");

    try {
      await props.onUpdate(props.utterance.id, editSpeaker, editText);
      setIsEditing(false);
    } catch (error) {
      setErrorText(
        error instanceof Error && error.message
          ? error.message
          : "発話を更新できませんでした。",
      );
    } finally {
      setIsSaving(false);
    }
  }

  async function deleteEdit() {
    setIsSaving(true);
    setErrorText("");

    try {
      await props.onDelete(props.utterance.id);
      setIsEditing(false);
    } catch (error) {
      setErrorText(
        error instanceof Error && error.message
          ? error.message
          : "発話を削除できませんでした。",
      );
    } finally {
      setIsSaving(false);
    }
  }

  if (isEditing) {
    return ui((
      <div className={`flex ${isSpeakerB ? "justify-end" : "justify-start"}`}>
        <article className="max-w-[92%] rounded-md border border-emerald-300 bg-white px-3 py-2 shadow-sm">
          <div className="grid gap-2 sm:grid-cols-[140px_minmax(0,1fr)]">
            <select
              value={editSpeaker}
              onChange={(event) => setEditSpeaker(event.target.value as Speaker)}
              disabled={isSaving}
              className="min-h-9 rounded-md border border-stone-300 bg-white px-2 text-[12px] font-black text-stone-700 outline-none focus:border-emerald-600 focus:ring-2 focus:ring-emerald-100 disabled:bg-stone-100"
            >
              <option value="elder">本人</option>
              <option value="caregiver">介護者</option>
            </select>
            <textarea
              value={editText}
              onChange={(event) => setEditText(event.target.value)}
              disabled={isSaving}
              rows={3}
              className="min-h-20 resize-y rounded-md border border-stone-300 bg-white px-2 py-2 text-[13px] font-bold leading-relaxed text-stone-900 outline-none focus:border-emerald-600 focus:ring-2 focus:ring-emerald-100 disabled:bg-stone-100"
            />
          </div>
          {errorText ? (
            <p className="mt-2 text-[12px] font-bold text-red-700">
              {errorText}
            </p>
          ) : null}
          <div className="mt-2 flex flex-wrap justify-end gap-2">
            <button
              type="button"
              onClick={() => {
                setEditSpeaker(normalizeSpeaker(props.utterance.speaker));
                setEditText(props.utterance.text);
                setIsEditing(false);
              }}
              disabled={isSaving}
              className="min-h-8 rounded-md border border-stone-300 bg-white px-3 text-[12px] font-black text-stone-700 disabled:text-stone-400"
            >
              取消
            </button>
            <button
              type="button"
              onClick={() => void deleteEdit()}
              disabled={isSaving}
              className="min-h-8 rounded-md border border-red-200 bg-red-50 px-3 text-[12px] font-black text-red-700 disabled:text-stone-400"
            >
              削除
            </button>
            <button
              type="button"
              onClick={() => void saveEdit()}
              disabled={isSaving || !editText.trim()}
              className="min-h-8 rounded-md bg-emerald-700 px-3 text-[12px] font-black text-white disabled:bg-stone-300"
            >
              保存
            </button>
          </div>
        </article>
      </div>
    ));
  }

  return ui((
    <div className={`flex ${isSpeakerB ? "justify-end" : "justify-start"}`}>
      <article
        className={`max-w-[88%] rounded-md border px-3 py-1.5 shadow-sm ${
          isSpeakerB
            ? "border-sky-700 bg-sky-700 text-white"
            : "border-stone-200 bg-[#fffdf7] text-stone-950"
        }`}
      >
        <div className="mb-0.5 flex items-center justify-between gap-3">
          <div
            className={`text-[10px] font-black ${
              isSpeakerB ? "text-sky-100" : "text-emerald-700"
            }`}
          >
            {isSpeakerB ? "介護者" : "本人"}
          </div>
          <button
            type="button"
            onClick={() => setIsEditing(true)}
            className={`rounded-md px-2 py-0.5 text-[10px] font-black ${
              isSpeakerB
                ? "bg-sky-100 text-sky-800"
                : "bg-stone-100 text-stone-600"
            }`}
          >
            編集
          </button>
        </div>
        <p className="whitespace-pre-wrap break-words text-[14px] leading-snug">
          <span data-preserve-language>{props.utterance.text}</span>
        </p>
        <time
          className={`mt-1 block text-[10px] font-bold ${
            isSpeakerB ? "text-sky-100" : "text-stone-400"
          }`}
        >
          {formatDateTime(props.utterance.created_at)}
        </time>
      </article>
    </div>
  ));
}

function ActionButton(props: {
  label: string;
  tone: "emerald" | "blue" | "amber" | "stone";
  busy: boolean;
  disabled: boolean;
  onClick: () => void;
}) {
  const ui = useLocalizedUi();
  const toneClass =
    props.tone === "emerald"
      ? "border-emerald-200 bg-emerald-100 text-emerald-900"
      : props.tone === "blue"
        ? "border-sky-200 bg-sky-100 text-sky-900"
        : props.tone === "amber"
          ? "border-amber-200 bg-amber-100 text-amber-900"
          : "border-stone-500 bg-stone-500 text-white";

  return ui((
    <button
      type="button"
      disabled={props.disabled}
      onClick={props.onClick}
      className={`min-h-12 rounded-md border px-2 text-[13px] font-black leading-tight shadow-sm active:scale-[0.99] disabled:border-stone-200 disabled:bg-stone-200 disabled:text-stone-400 ${toneClass}`}
    >
      {props.busy ? "処理中" : props.label}
    </button>
  ));
}

async function fetchSessionDetail(sessionId: string): Promise<{
  session: SessionInfo;
  utterance_count: number;
  utterances: Utterance[];
}> {
  const { response, data } = await fetchJsonResponse<{
    session: SessionInfo; utterance_count: number; utterances: Utterance[]; error?: string;
  }>(`/api/session/${encodeURIComponent(sessionId)}`, {
    cache: "no-store",
  });

  if (!response.ok) {
    const errorBody = data;
    const errorText =
      errorBody && typeof errorBody.error === "string"
        ? errorBody.error
        : `Failed to restore session: ${response.status}`;

    throw new ApiError(errorText, response.status);
  }

  if (!data) throw new Error("対話データを確認できませんでした。もう一度お試しください。");
  return data;
}

async function fetchAdminSessionDetail(
  sessionId: string,
  currentTopic?: string,
  semantic = false,
): Promise<{
  slot_states: SlotState[];
  slot_control?: SlotControlDebugState;
}> {
  const params = new URLSearchParams();
  if (currentTopic) params.set("current_topic", currentTopic);
  if (semantic) params.set("semantic", "1");
  const response = await fetch(
    `/api/admin/session/${encodeURIComponent(sessionId)}${
      params.size ? `?${params.toString()}` : ""
    }`,
    {
      cache: "no-store",
    },
  );

  if (!response.ok) {
    throw new Error(`Failed to load developer slot states: ${response.status}`);
  }

  return response.json();
}

async function addUtterance(
  sessionId: string,
  speaker: Speaker,
  text: string,
  timing?: {
    startedAt?: string;
    endedAt?: string;
    source?: "manual" | "local_voice" | "remote_voice";
    topicId?: string | null;
    topicIndex?: number | null;
    clientUtteranceId?: string;
  },
): Promise<Utterance> {
  const data = await postJson<{ utterance: Utterance }>("/api/utterance", {
    session_id: sessionId,
    speaker,
    text,
    startedAt: timing?.startedAt,
    endedAt: timing?.endedAt,
    source: timing?.source ?? "manual",
    clientUtteranceId: timing?.clientUtteranceId,
    topicId: timing?.topicId,
    topicIndex: timing?.topicIndex,
  });

  return data.utterance;
}

async function updateUtterance(
  utteranceId: string,
  text: string,
): Promise<Utterance> {
  const data = await patchJson<{ utterance: Utterance }>(
    `/api/utterance/${encodeURIComponent(utteranceId)}`,
    {
      text,
    },
  );

  return data.utterance;
}

async function deleteUtterance(utteranceId: string) {
  const response = await fetch(
    `/api/utterance/${encodeURIComponent(utteranceId)}`,
    {
      method: "DELETE",
    },
  );

  if (!response.ok) {
    const errorBody = await response.json().catch(() => null);
    const errorText =
      errorBody && typeof errorBody.error === "string"
        ? errorBody.error
        : "発話を削除できませんでした。";

    throw new Error(toUserFacingError(errorText));
  }
}

async function sendAudioChunkToStt(
  speaker: StereoSpeaker | Speaker,
  blob: Blob,
  mimeType: string,
  chunkNumber: number,
): Promise<TranscribeUtteranceResponse> {
  const formData = new FormData();
  const audio = await preparePcAudioForWhisper(blob);

  formData.append("speaker", normalizeSpeaker(speaker));
  formData.append(
    "audio",
    audio,
    `${speaker}-${Date.now()}-${chunkNumber}.wav`,
  );

  const response = await fetch("/api/transcribe-utterance", {
    method: "POST",
    body: formData,
  });

  if (!response.ok) {
    const errorBody = await response.json().catch(() => null);
    const errorText =
      errorBody && typeof errorBody.error === "string"
        ? errorBody.error
        : "音声認識に失敗しました。";

    throw new Error(toUserFacingError(errorText));
  }

  const data = (await response.json()) as TranscribeUtteranceResponse;

  console.info("[pc-stt] transcription response", {
    status: response.status,
    ok: response.ok,
    skipped: Boolean(data.skipped),
    speaker: data.speaker,
  });

  return data;
}

function normalizeSpeaker(value: string): Speaker {
  return value === "B" || value === "caregiver" ? "caregiver" : "elder";
}

function isSpeaker(value: unknown): value is Speaker {
  return value === "elder" || value === "caregiver";
}

function speakerLabel(value: SpeakerWithUnknown) {
  if (value === "elder") return "本人";
  if (value === "caregiver") return "介護者";
  return "unknown";
}

function toAudioSpeaker(speaker: Speaker): StereoSpeaker {
  return speaker === "caregiver" ? "B" : "A";
}

function shouldIgnorePushToTalkShortcut(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return false;

  const tagName = target.tagName.toLowerCase();

  return (
    target.isContentEditable ||
    tagName === "input" ||
    tagName === "textarea" ||
    tagName === "select" ||
    (tagName === "button" && target.dataset.pushToTalk !== "true")
  );
}

async function startDialogueSession(sessionId: string): Promise<SessionInfo> {
  const data = await patchJson<{ session: SessionInfo }>(
    `/api/session/${encodeURIComponent(sessionId)}`,
    {
      start_dialogue: true,
    },
  );

  return data.session;
}

async function startSession(participantCode?: string): Promise<SessionInfo> {
  const body: {
    condition: string;
    participant_code?: string;
  } = {
    condition: "mvp",
  };

  if (participantCode) {
    body.participant_code = participantCode;
  }

  const data = await postJson<{ session: SessionInfo }>("/api/session/start", body);

  return data.session;
}

async function startAutoSessionOnce(): Promise<SessionInfo> {
  if (!autoSessionStartPromise) {
    autoSessionStartPromise = startSession().finally(() => {
      autoSessionStartPromise = null;
    });
  }

  return autoSessionStartPromise;
}

async function restorePendingAutoSession(
  sessionId: string,
): Promise<{
  session: SessionInfo;
  utterance_count: number;
  utterances: Utterance[];
} | null> {
  try {
    return await fetchSessionDetail(sessionId);
  } catch (error) {
    if (isSessionNotFoundError(error)) {
      window.localStorage.removeItem(STORAGE_KEY);
      return null;
    }

    throw error;
  }
}

async function createReplaySession(
  participantCode: string,
): Promise<ReplaySessionResponse> {
  return postJson<ReplaySessionResponse>("/api/session/replay", {
    participant_code: participantCode,
  });
}

async function generateNextQuestionNow(input: {
  language?: Language;
  signal?: AbortSignal;
  requestId: string;
  sessionId: string;
  currentTopicId: string;
  currentTopic: string;
  currentTopicTitle: string;
}): Promise<AiQuestionResponse> {
  return requestJson<AiQuestionResponse>("/api/ai/next-question", "POST", {
    request_id: input.requestId,
    language: input.language ?? "ja",
    session_id: input.sessionId,
    current_topic_id: input.currentTopicId,
    current_topic: input.currentTopic,
    current_topic_title: input.currentTopicTitle,
  }, input.signal);
}

async function updateAiSpeechState(input: {
  sessionId: string;
  action: "start" | "end" | "cancel" | "log";
  playbackId: string;
  contentType: "topic" | "question";
  text?: string;
  topicId?: string | null;
  requestedAt?: string | null;
  mutePreparedAt?: string | null;
  expectedEndAt?: string | null;
  playbackStatus?: PlaybackStatus;
  playbackStartedAt?: string | null;
  playbackEndedAt?: string | null;
  micsResumedAt?: string | null;
  speechEngine?: string | null;
  preparedAudioUsed?: boolean;
  audioGenerationDurationMs?: number | null;
  playbackErrorCode?: string | null;
}): Promise<AiSpeechStateResponse> {
  return postJson<AiSpeechStateResponse>("/api/ai/speech-state", input);
}

function getAiSpeechStateRevision(response: AiSpeechStateResponse | null) {
  const revision = response?.state?.revision;
  return typeof revision === "number" && Number.isFinite(revision)
    ? revision
    : null;
}

function sleep(ms: number) {
  return new Promise<void>((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

async function discardUnusedSession(sessionId?: string | null) {
  if (!sessionId) return false;
  if (window.localStorage.getItem(STORAGE_KEY) !== sessionId) return false;

  const response = await fetch(`/api/session/${encodeURIComponent(sessionId)}`, {
    method: "DELETE",
  });

  if (!response.ok) return false;

  const data = (await response.json().catch(() => null)) as
    | { discarded?: boolean }
    | null;

  return data?.discarded === true;
}

function markSessionUsed(sessionId: string) {
  if (window.localStorage.getItem(STORAGE_KEY) === sessionId) {
    window.localStorage.removeItem(STORAGE_KEY);
  }
}

function isSessionNotFoundError(error: unknown) {
  return error instanceof ApiError && error.status === 404;
}

class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
  }
}

async function postJson<T = unknown>(url: string, body: unknown): Promise<T> {
  return requestJson<T>(url, "POST", body);
}

async function patchJson<T = unknown>(url: string, body: unknown): Promise<T> {
  return requestJson<T>(url, "PATCH", body);
}

async function requestJson<T = unknown>(
  url: string,
  method: "POST" | "PATCH",
  body: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const timeoutMs = url.includes("/ai/final-minutes") ? 600000
    : url.includes("/ai/") && !url.includes("speech-state") ? 180000 : 15000;
  const { response, data } = await fetchJsonResponse<Record<string, unknown>>(url, {
    method, signal,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
    },
    body: JSON.stringify(body),
  }, timeoutMs);

  if (!response.ok) {
    const errorBody = data;
    const errorText =
      errorBody && typeof errorBody.error === "string"
        ? errorBody.error
        : `Request failed: ${url}`;
    const errorCode =
      errorBody && typeof errorBody.error_code === "string"
        ? errorBody.error_code
        : null;

    throw new ApiRequestError(
      toUserFacingError(errorText),
      errorCode,
      response.status,
    );
  }

  if (!data) throw new Error("サーバーの応答を確認できませんでした。もう一度お試しください。");
  return data as T;
}

function getAiQuestionErrorMessage(error: unknown) {
  if (error instanceof ApiRequestError) {
    if (error.errorCode === "session_llm_profile_mismatch") {
      return error.message;
    }
    if (error.errorCode === "database_error") {
      return "データベースへの接続または保存に失敗しました。";
    }
    if (error.errorCode === "ai_generation_error") {
      return "AIの質問を生成できませんでした。もう一度お試しください。";
    }
    if (error.errorCode === "processing_conflict") {
      return "質問を処理しています。少し待ってからもう一度お試しください。";
    }
    return "質問の取得に失敗しました。通信状態を確認してもう一度お試しください。";
  }

  if (error instanceof Error) {
    return error.message;
  }

  return "質問の取得に失敗しました。通信状態を確認してもう一度お試しください。";
}

function toUserFacingError(error: string) {
  if (error === "participant_code already exists") {
    return "この参加者IDはすでに使われています。";
  }

  if (error === "participant_code cannot be empty") {
    return "参加者IDを入力してください。";
  }

  if (error === "Failed to transcribe utterance") {
    return "音声認識に失敗しました。";
  }

  if (error === "speaker and text are required") {
    return "話者と本文を入力してください。";
  }

  if (error === "Failed to update utterance") {
    return "発話を更新できませんでした。";
  }

  if (error === "Failed to delete utterance") {
    return "発話を削除できませんでした。";
  }

  if (error === "Utterance not found") {
    return "発話が見つかりませんでした。";
  }

  return error;
}

function additionalQuestionNotice(reason: string | undefined, isLastTopic: boolean) {
  const prefix = reason === "question_limit_reached"
    ? "この話題でのAI追加質問は回数の上限に達しました。"
    : reason === "no_eligible_candidate"
      ? "今の対話に合わせた追加質問を提示できませんでした。"
      : "今の対話から、適切な追加質問は見つかりませんでした。";
  return `${prefix}\nこの話題について、ほかにお話ししたいことはありますか？ ${isLastTopic ? "なければ終了確認に進むこともできます。" : "なければ次の話題に進むこともできます。"}`;
}

function createQuestionPromptPanel(
  suggestion: NextQuestionResponse["suggestion"],
  title: string,
  bodyOverride?: string,
): PromptPanelState {
  const body = bodyOverride ?? buildQuestionText(suggestion);

  if (suggestion.no_relevant_followup || !body) {
    return {
      title: "追加質問なし",
      body: bodyOverride ?? additionalQuestionNotice(undefined, false),
      tone: "status",
    };
  }

  return {
    title,
    body,
    tone: "question",
  };
}

function buildQuestionText(
  suggestion: Pick<NextQuestionResponse["suggestion"], "transition_phrase" | "question">,
) {
  return suggestion.question?.trim() ?? "";
}

function formatDateTime(value: string) {
  const date = new Date(value);

  if (Number.isNaN(date.getTime())) return "";

  return date.toLocaleTimeString("ja-JP", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function compareUtterancesByTime(left: Utterance, right: Utterance) {
  return (
    new Date(left.created_at).getTime() - new Date(right.created_at).getTime()
  );
}

function markPersistedUtterances(utterances: Utterance[]) {
  return utterances.map((utterance) => ({ ...utterance, persisted: true }));
}

function isUnpersistedUtterance(utterance: Utterance) {
  return utterance.persisted === false;
}

function isUnpersistedUtteranceId(utteranceId: string) {
  return utteranceId.startsWith("local-");
}

function mergeUtterances(current: Utterance[], incoming: Utterance[]) {
  const byId = new Map<string, Utterance>();
  const sourceGroupToId = new Map<string, string>();

  for (const utterance of current) {
    byId.set(utterance.id, utterance);
    const sourceGroupId = utterance.source_group_id?.trim();
    if (sourceGroupId) sourceGroupToId.set(sourceGroupId, utterance.id);
  }
  for (const utterance of incoming) {
    const existing = byId.get(utterance.id);
    const savedAt = Date.parse(existing?.updated_at ?? "");
    const incomingAt = Date.parse(utterance.updated_at ?? "");
    // A poll begun before an edit may finish after its PATCH response.
    if (Number.isFinite(savedAt) && (!Number.isFinite(incomingAt) || savedAt > incomingAt)) continue;
    const sourceGroupId = utterance.source_group_id?.trim();
    const existingId = sourceGroupId ? sourceGroupToId.get(sourceGroupId) : null;
    if (existingId) {
      byId.delete(existingId);
    }
    byId.set(utterance.id, utterance);
    if (sourceGroupId) sourceGroupToId.set(sourceGroupId, utterance.id);
  }

  return Array.from(byId.values()).sort(compareUtterancesByTime);
}

function getLatestPersistedUtteranceId(utterances: Utterance[]) {
  return (
    utterances
      .filter((utterance) => utterance.persisted !== false)
      .sort(compareUtterancesByTime)
      .at(-1)?.id ?? null
  );
}

function createConversationEntries(
  utterances: Utterance[],
  liveTranscripts: LiveTranscript[],
): RemoteMicConversationEntry[] {
  const finalSourceGroupIds = new Set(
    utterances
      .map((utterance) => utterance.source_group_id?.trim())
      .filter((sourceGroupId): sourceGroupId is string => Boolean(sourceGroupId)),
  );
  const entries: RemoteMicConversationEntry[] = [
    ...utterances.map((utterance) => ({
      kind: "final" as const,
      key: utterance.source_group_id || utterance.id,
      createdAt: utterance.created_at,
      utterance,
    })),
    ...liveTranscripts
      .filter(
        (transcript) =>
          !finalSourceGroupIds.has(transcript.transcriptId),
      )
      .map((transcript) => ({
        kind: "live" as const,
        key: transcript.key,
        createdAt:
          transcript.startedAt ??
          transcript.firstPartialAt ??
          transcript.finalizedAt ??
          new Date().toISOString(),
        transcript,
      })),
  ];

  return entries.sort(
    (left, right) =>
      new Date(left.createdAt).getTime() - new Date(right.createdAt).getTime(),
  );
}

function limitUtteranceState(utterances: Utterance[]) {
  const sorted = [...utterances].sort(compareUtterancesByTime);
  const visible = sorted.slice(-MAX_RENDERED_UTTERANCES);
  const visibleIds = new Set(visible.map((utterance) => utterance.id));
  const pending = sorted.filter(
    (utterance) =>
      isUnpersistedUtterance(utterance) && !visibleIds.has(utterance.id),
  );

  return [...pending, ...visible].sort(compareUtterancesByTime);
}

function decideConversationAction(input: {
  intent: "advance_topic" | "generate_question" | "check_end" | "minutes";
  currentTopicIndex: number;
  slotControl: SlotControlDebugState | null;
}): ConversationAction {
  const allTopicsPresented = input.currentTopicIndex >= DISCUSSION_TOPICS.length - 1;
  const currentTopic = DISCUSSION_TOPICS[input.currentTopicIndex] ?? DISCUSSION_TOPICS[0];
  const currentMainSlot = input.slotControl?.mainSlots.find(
    (slot) => slot.topicId === currentTopic.id,
  );
  const currentCoreNeedsQuestion = (currentMainSlot?.subSlots ?? []).some(
    (slot) =>
      slot.priority === "core" &&
      slot.canAskAgain &&
      (slot.status === "unanswered" ||
        slot.status === "partially_answered" ||
        slot.status === "needs_follow_up" ||
        slot.status === "deferred"),
  );
  const anyCoreNeedsQuestion = input.slotControl?.mainSlots.some((mainSlot) =>
    mainSlot.subSlots.some(
      (slot) =>
        slot.priority === "core" &&
        slot.canAskAgain &&
        (slot.status === "unanswered" ||
          slot.status === "partially_answered" ||
          slot.status === "needs_follow_up" ||
          slot.status === "deferred"),
    ),
  ) ?? false;

  if (allTopicsPresented && !anyCoreNeedsQuestion) {
    return { type: "complete_session", reason: "6テーマ提示済みで重要なcore不足がありません。" };
  }

  if (input.intent === "check_end" || input.intent === "minutes") {
    return anyCoreNeedsQuestion
      ? { type: "generate_question", reason: "終了前に確認すべきcore項目があります。" }
      : { type: "complete_session", reason: "終了可能です。" };
  }

  if (input.intent === "advance_topic") {
    return allTopicsPresented
      ? { type: "complete_session", reason: "最後のテーマまで提示済みのため終了確認へ進みます。" }
      : { type: "switch_topic", reason: "次のテーマへ進みます。" };
  }

  if (input.intent === "generate_question") {
    return currentCoreNeedsQuestion
      ? { type: "generate_question", reason: "現在テーマに確認すべきcore項目があります。" }
      : { type: "generate_question", reason: "現在テーマをもう少し深める質問を生成します。" };
  }

  return { type: "generate_question", reason: "終了前に不足確認を行います。" };
}

function calculateTopicDecisionAtMs(topicBudgetMs: number) {
  return topicBudgetMs * DECISION_RATIO;
}

function isConversationBlockingBusyAction(
  busyAction: ButtonType | "start" | "id" | "dialogue_start" | null,
) {
  return (
    busyAction === "next_question" ||
    busyAction === "switch_topic" ||
    busyAction === "check_end" ||
    busyAction === "dialogue_start"
  );
}

function getTimerPausedReason(input: {
  session: SessionInfo | null;
  topicTimerStarted: boolean;
  completionState: SessionCompletionState;
  busyAction: ButtonType | "start" | "id" | "dialogue_start" | null;
  transitionProposal: TopicTransitionProposal | null;
  aiSpeechActive: boolean;
}) {
  if (!input.session || !input.topicTimerStarted) return null;
  if (input.session.ended_at) return "Session is not active";
  if (input.completionState !== "active") return "Session is not active";
  if (input.transitionProposal) return "Waiting for topic decision";
  if (input.aiSpeechActive) return "AI voice is playing";
  if (input.busyAction === "next_question") return "Preparing AI question";
  if (input.busyAction === "switch_topic") return "Switching topic";
  if (input.busyAction === "check_end") return "Checking session end";
  if (input.busyAction === "dialogue_start") return "Starting dialogue";

  return null;
}

function isTerminalSlotStatus(status: unknown) {
  return (
    status === "answered" ||
    status === "filled" ||
    status === "no_preference" ||
    status === "not_considered" ||
    status === "cannot_verbalize" ||
    status === "prefer_not_to_answer"
  );
}

function proposalReasonLabel(reason: ProposalReason) {
  const labels: Record<ProposalReason, string> = {
    base_time_elapsed: "基準時間経過",
    ready_to_end: "終了可能",
  };

  return labels[reason];
}

function escapeHtml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function getElapsedSeconds(startedAt: number, now = Date.now()) {
  return Math.max(0, Math.floor((now - startedAt) / 1000));
}

function formatTimerSeconds(seconds: number) {
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;

  return `${minutes}:${String(remainingSeconds).padStart(2, "0")}`;
}

type NextQuestionResponse = {
  suggestion: {
    question: string | null;
    transition_phrase: string;
    targetMainSlotId?: string;
    targetSubSlotId?: string;
    questionPurpose?: string;
    reasonForSelection?: string;
    no_relevant_followup?: boolean;
  };
};
