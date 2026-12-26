// Keep the existing reader interface; synthesis now stays on this PC.
const ENGINE_URL = "http://127.0.0.1:50021";
const SPEAKER_ID = 2; // VOICEVOX:四国めたん（ノーマル）
const SPEED_SCALE = 1;

export class ReadAloudError extends Error {
  constructor(message: string, public readonly code = "speech_generation_failed", public readonly status = 502) {
    super(message); this.name = "ReadAloudError";
  }
}

export async function generateReadAloud(text: string, signal?: AbortSignal) {
  if (!text.trim() || text.length > 1500) throw new ReadAloudError("読み上げる文章の長さが不正です。", "invalid_text", 400);
  if (signal?.aborted) throw new ReadAloudError("読み上げを中止しました。", "cancelled", 499);

  const startedAt = Date.now();
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, 35000);
  try {
    const queryUrl = new URL(`${ENGINE_URL}/audio_query`);
    queryUrl.searchParams.set("speaker", String(SPEAKER_ID));
    queryUrl.searchParams.set("text", text);
    const queryResponse = await fetch(queryUrl, { method: "POST", signal: controller.signal, cache: "no-store" });
    if (!queryResponse.ok) throw new ReadAloudError("VOICEVOXで文章の読み方を取得できませんでした。", "voicevox_query_failed");
    const query = await queryResponse.json();
    if (!query || !Array.isArray(query.accent_phrases)) throw new ReadAloudError("VOICEVOXの読み上げ設定を確認できませんでした。", "invalid_voicevox_query");

    const response = await fetch(`${ENGINE_URL}/synthesis?speaker=${SPEAKER_ID}`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...query, speedScale: SPEED_SCALE, outputSamplingRate: 24000, outputStereo: false }),
      signal: controller.signal, cache: "no-store",
    });
    if (!response.ok) throw new ReadAloudError("VOICEVOXで音声を生成できませんでした。", "voicevox_synthesis_failed");
    const audio = Buffer.from(await response.arrayBuffer());
    controller.signal.throwIfAborted();
    if (audio.length <= 44 || audio.length > 3000000 || audio.toString("ascii", 0, 4) !== "RIFF" || audio.toString("ascii", 8, 12) !== "WAVE") {
      throw new ReadAloudError("読み上げ音声の形式を確認してください。", "invalid_audio");
    }
    const completedAt = Date.now();
    return { audio, generationMs: completedAt - startedAt,
      generationStartedAt: new Date(startedAt).toISOString(), generationCompletedAt: new Date(completedAt).toISOString() };
  } catch (error) {
    if (timedOut) throw new ReadAloudError("読み上げ音声の生成がタイムアウトしました。もう一度お試しください。", "speech_timeout", 504);
    if (controller.signal.aborted) throw new ReadAloudError("読み上げを中止しました。", "cancelled", 499);
    if (error instanceof ReadAloudError) throw error;
    throw new ReadAloudError("VOICEVOXに接続できません。このPCでVOICEVOXを起動して、もう一度読み上げてください。", "voicevox_unavailable", 503);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}
