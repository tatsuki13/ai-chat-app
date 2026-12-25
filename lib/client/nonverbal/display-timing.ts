type Role = "elder" | "caregiver";
type Point = { monoMs: number; epochMs: number };
type Entry = { id: string; role: Role; speechEndEpochMs: number; latencyMs: number | null; status: "awaiting_display" | "paint_opportunity" | "not_visible" | "clock_discontinuity" | "invalid_time" };
export class DisplayTiming {
  private sessionId = "";
  private condition: "A" | "C" = "A";
  private anchor: Point = { monoMs: 0, epochMs: 0 };
  private entries = new Map<string, Entry>();
  private active = false;
  private overflow = false;
  start(sessionId: string, condition: "A" | "C", at: Point) {
    if (!sessionId || !["A", "C"].includes(condition) || !Number.isFinite(at.monoMs) || !Number.isFinite(at.epochMs)) return false;
    this.sessionId = sessionId; this.condition = condition; this.anchor = { ...at }; this.entries.clear(); this.overflow = false; this.active = true; return true;
  }
  stop() { this.active = false; }
  isActive(sessionId: string) { return this.active && this.sessionId === sessionId; }
  register(sessionId: string, id: string, role: Role, speechEndEpochMs: number) {
    if (!this.isActive(sessionId) || !id || !["elder", "caregiver"].includes(role) || !Number.isFinite(speechEndEpochMs) || this.entries.has(id)) return;
    if (this.entries.size >= 10000) { this.overflow = true; this.stop(); return; }
    this.entries.set(id, { id, role, speechEndEpochMs, latencyMs: null, status: "awaiting_display" });
  }
  presented(id: string, at: Point, visible: boolean) {
    const entry = this.entries.get(id); if (!this.active || !entry || entry.status !== "awaiting_display") return;
    const elapsed = at.monoMs - this.anchor.monoMs, clockDelta = at.epochMs - this.anchor.epochMs - elapsed;
    if (![at.monoMs, at.epochMs].every(Number.isFinite) || elapsed < 0 || !Number.isFinite(clockDelta)) { entry.status = "invalid_time"; return; }
    if (Math.abs(clockDelta) > 25) { entry.status = "clock_discontinuity"; return; }
    if (!visible) { entry.status = "not_visible"; return; }
    const latency = this.anchor.epochMs + elapsed - entry.speechEndEpochMs;
    if (latency < 0 || entry.speechEndEpochMs < this.anchor.epochMs) { entry.status = "invalid_time"; return; }
    entry.latencyMs = latency; entry.status = "paint_opportunity";
  }
  report() {
    const entries = [...this.entries.values()].map(e => ({ ...e })), values = entries.flatMap(e => e.latencyMs === null ? [] : [e.latencyMs]).sort((a, b) => a - b);
    return { version: "stereo-display-timing-0.1.0", sessionId: this.sessionId, condition: this.condition, active: this.active, overflow: this.overflow, startedAt: this.anchor.epochMs, entries,
      summary: { registered: entries.length, measured: values.length, unavailable: entries.length - values.length, pending: entries.filter(e => e.status === "awaiting_display").length, p95Ms: values.length ? values[Math.ceil(values.length * .95) - 1] : null },
      limitations: ["Stereo input only; speech end is the VAD segment boundary, not a human-verified acoustic boundary.", "Display time is a two-animation-frame paint opportunity after DOM commit, not a physical screen measurement.", "Off-screen/hidden content, clock jumps over 25ms and incomplete rows have null latency.", "Condition is selected by the researcher and does not prove camera workload or trial comparability.", "Only successfully saved stereo transcripts are registered; this does not measure skipped/error audio turns or audio loss.", "No transcript text, images or audio are included. Data stays in this page until explicitly downloaded."] };
  }
}
export const displayTiming = new DisplayTiming();
export function registerStereoDisplayTiming(item: { context: { sessionId: string }; segment: { speaker: Role; speechEndedAtMs: number; startedAtMs: number }; startedAt: string }, utteranceId: string) {
  if (!displayTiming.isActive(item.context.sessionId)) return;
  displayTiming.register(item.context.sessionId, utteranceId, item.segment.speaker, Date.parse(item.startedAt) + item.segment.speechEndedAtMs - item.segment.startedAtMs);
}
export function visibleInViewport(element: HTMLElement) {
  if (document.visibilityState !== "visible" || !element.isConnected) return false;
  const rect = element.getBoundingClientRect();
  let left = Math.max(0, rect.left), top = Math.max(0, rect.top), right = Math.min(window.innerWidth, rect.right), bottom = Math.min(window.innerHeight, rect.bottom);
  for (let node: HTMLElement | null = element; node; node = node.parentElement) {
    const style = window.getComputedStyle(node);
    if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse" || style.opacity === "0") return false;
    if (node !== element) {
      const bounds = node.getBoundingClientRect();
      if (["auto", "scroll", "hidden", "clip"].includes(style.overflowX)) { left = Math.max(left, bounds.left); right = Math.min(right, bounds.right); }
      if (["auto", "scroll", "hidden", "clip"].includes(style.overflowY)) { top = Math.max(top, bounds.top); bottom = Math.min(bottom, bounds.bottom); }
    }
  }
  return right > left && bottom > top;
}
export function recordDisplayedUtterance(utteranceId: string, element: HTMLElement) {
  displayTiming.presented(utteranceId, { monoMs: performance.now(), epochMs: Date.now() }, visibleInViewport(element));
}
