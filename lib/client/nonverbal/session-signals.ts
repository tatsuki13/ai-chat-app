import type { StoredEventInput } from "../../nonverbal/storage-protocol";
export type SessionSignal = { sessionId: string; capturedAt: number; event: Omit<StoredEventInput, "id" | "tStartMs" | "timingUncertaintyMs"> };
const listeners = new Set<(signal: SessionSignal) => void>();
const stops = new Map<string, () => void>();
// Same-page only: no text, audio, landmarks, LLM calls or external transport.
export function publishNonverbalSignal(signal: SessionSignal) { for (const listener of listeners) { try { listener(signal); } catch { /* Optional analysis must not interrupt dialogue. */ } } }
export function subscribeNonverbalSignals(listener: (signal: SessionSignal) => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }
export function registerNonverbalStop(sessionId: string, stop: () => void) { stops.set(sessionId, stop); return () => { if (stops.get(sessionId) === stop) stops.delete(sessionId); }; }
export function stopSessionNonverbal(sessionId: string) { try { stops.get(sessionId)?.(); } catch { /* Camera teardown is isolated from dialogue completion. */ } }
