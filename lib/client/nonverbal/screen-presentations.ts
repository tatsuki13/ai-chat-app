import type { SessionSignal } from "./session-signals";
type ScreenState = { sessionId: string | null; active: boolean; topicId: string; topicIndex: number; openingQuestion: string; prompt: { tone: string; body: string; questionId?: string } | null };
/** Observe committed screen state on the next animation frame. Text is used only
 * for in-memory deduplication; published records contain IDs and times only. */
export class ScreenPresentationRecorder {
  private themeKey = "";
  private questionKey = "";
  private generation = 0;
  private cancelPending: (() => void) | null = null;
  constructor(private publish: (signal: SessionSignal) => void, private schedule: (callback: () => void) => () => void, private now: () => number) {}
  update(state: ScreenState) {
    this.cancelPending?.(); this.cancelPending = null;
    const generation = ++this.generation;
    if (!state.active || !state.sessionId) { this.themeKey = ""; this.questionKey = ""; return () => {}; }
    const themeKey = JSON.stringify([state.sessionId, state.topicId, state.topicIndex]);
    const question = state.prompt && (state.prompt.tone === "question" || state.prompt.tone === "switch" && state.prompt.body === state.openingQuestion) ? state.prompt.body.trim() : "";
    const questionKey = question ? JSON.stringify([themeKey, state.prompt?.questionId ?? null, question]) : "";
    if (!questionKey) this.questionKey = "";
    if (this.themeKey !== themeKey || questionKey && this.questionKey !== questionKey) {
      this.cancelPending = this.schedule(() => {
        if (generation !== this.generation) return;
        this.cancelPending = null;
        const capturedAt = this.now();
        const emit = (eventType: "theme_display" | "question_display") => this.publish({ sessionId: state.sessionId!, capturedAt, event: { eventType, role: null, tEndMs: null, timeMethod: "screen_render", status: "observed", topicId: state.topicId, topicIndex: state.topicIndex, playbackId: null, promptEventId: null, ...(eventType === "question_display" && state.prompt?.questionId ? { questionId: state.prompt.questionId } : {}), utteranceId: null } });
        if (this.themeKey !== themeKey) { this.themeKey = themeKey; emit("theme_display"); }
        if (questionKey && this.questionKey !== questionKey) { this.questionKey = questionKey; emit("question_display"); }
      });
    }
    return () => { if (generation === this.generation) { this.cancelPending?.(); this.cancelPending = null; ++this.generation; } };
  }
}
