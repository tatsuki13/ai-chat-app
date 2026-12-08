export type MicPageState = {
  micState: "idle" | "requesting" | "streaming" | "stopping";
  micPhase: string;
  micPrepared: boolean;
  transportConnected: boolean;
  connectionStage?: "idle" | "permission" | "audio" | "pc";
  permissionDenied: boolean;
  hasError: boolean;
  environmentIssue: boolean;
  checkingEnvironment: boolean;
  hasSession: boolean;
  dialogueStarted: boolean;
  captureDraining?: boolean;
};

export function getMicPresentation(state: MicPageState) {
  const failed = state.micPhase === "error" || state.permissionDenied || (state.hasError && state.micState === "idle");
  const action = state.micState === "stopping" ? "stop"
    : state.micState === "requesting" ? "cancel"
    : failed ? "retry"
    : state.micPrepared || state.micState === "streaming" ? "stop" : "connect";
  const base = {
    action,
    isStopping: action === "stop" || action === "cancel",
    actionLabel: state.micState === "stopping" ? "停止しています…"
      : action === "cancel" ? "接続を中止"
      : action === "stop" ? "マイクを停止"
      : action === "retry" ? "接続し直す" : "マイクを接続",
    actionDisabled: state.checkingEnvironment || state.micState === "stopping" || (state.environmentIssue && action === "connect"),
  };
  if (state.micState === "stopping") {
    return { ...base, title: "マイクを停止しています", detail: "音声入力を終了しています。少しお待ちください。", tone: "pending" };
  }
  if (state.checkingEnvironment) {
    return { ...base, title: "環境を確認しています", detail: "このまま少しお待ちください。", tone: "pending" };
  }
  if (state.environmentIssue) {
    return { ...base, actionDisabled: !base.isStopping, title: "接続環境を確認してください", detail: "接続先またはブラウザの確認が必要です。下の案内をご確認ください。", tone: "error" };
  }
  if (state.permissionDenied) {
    return { ...base, title: "マイクの許可が必要です", detail: "ブラウザのこのサイトの設定でマイクを許可し、もう一度接続してください。", tone: "error" };
  }
  if (state.micPhase === "reconnecting") {
    return { ...base, title: "接続し直しています", detail: "通信が戻るのを待っています。この画面を開いたままお待ちください。", tone: "pending" };
  }
  if (state.hasError || state.micPhase === "error") {
    return { ...base, title: "接続を確認してください", detail: "通信状態をご確認ください。詳しい状況は、下の「接続の詳細」にあります。", tone: "error" };
  }
  if (state.micState === "requesting") {
    const stage = state.connectionStage ?? (state.micPrepared ? "audio" : "permission");
    return {
      ...base,
      title: stage === "permission" ? "マイクの許可を待っています"
        : stage === "pc" ? "PCに接続を知らせています" : "PCの文字起こしに接続しています",
      detail: stage === "permission" ? "マイクの利用を確認する画面が出たら「許可」を選んでください。" : "このまま少しお待ちください。",
      tone: "pending",
    };
  }
  if (state.micState === "streaming" && state.transportConnected) {
    if (state.captureDraining) {
      return { ...base, title: "音声入力は一時停止中", detail: "PCで直前の発話を確認しています。音声入力は自動で再開します。", tone: "paused" };
    }
    if (["suppressing", "suppressed", "resuming"].includes(state.micPhase)) {
      return { ...base, title: "接続完了・音声入力は一時停止中", detail: "AIの読み上げが終わると、音声入力は自動で再開します。", tone: "paused" };
    }
    return {
      ...base, title: "接続完了",
      detail: state.dialogueStarted ? "この画面を開いたまま、スマートフォンに向かってお話しください。" : "この画面を開いたまま、PC側で「対話を開始」を押してください。",
      tone: "ready",
    };
  }
  if (state.micState === "streaming") {
    return { ...base, title: "接続状態を確認しています", detail: "PCと音声接続の状態を確認しています。このまま少しお待ちください。", tone: "pending" };
  }
  if (state.micPrepared && !state.hasSession) {
    return { ...base, title: "マイク準備完了・PC待ち", detail: "マイクは許可されています。この画面を開いたまま、PC側で「対話を開始」を押してください。", tone: "pending" };
  }
  if (state.micPrepared) {
    return { ...base, title: "PCに接続しています", detail: "このまま少しお待ちください。", tone: "pending" };
  }
  return {
    ...base, title: state.micPhase === "stopped" ? "マイクを停止しました" : "接続待ち",
    detail: "下のボタンを押して、マイクの利用を許可してください。", tone: "idle",
  };
}
