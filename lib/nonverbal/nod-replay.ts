import { detectNods, resolveNodParameters, type HeadPoseSample, type NodParameters } from "./nod-detector";
import type { Role } from "./types";

/** Decode camelCase in-memory samples or snake_case schema-v1 saved samples.
 * Missing observations remain missing. Never sort, interpolate or infer a role.
 */
export function decodeHeadPoseSamples(input: unknown): HeadPoseSample[] {
  if (!Array.isArray(input)) throw new Error("samples must be an array");
  let previous = -Infinity;
  return input.map((value,index) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Invalid sample ${index}`);
    const raw = value as Record<string,unknown>, tMs = raw.tMs ?? raw.t_ms;
    if (raw.tMs !== undefined && raw.t_ms !== undefined && raw.tMs !== raw.t_ms) throw new Error(`Conflicting sample time at ${index}`);
    if (typeof tMs !== "number" || !Number.isFinite(tMs) || tMs < 0 || tMs <= previous || typeof raw.valid !== "boolean") throw new Error(`Invalid sample time or validity at ${index}`);
    const angles = [raw.pitch,raw.yaw,raw.roll];
    if (!angles.every(angle => angle === null && !raw.valid || typeof angle === "number" && Number.isFinite(angle) && Math.abs(angle) <= 180)) throw new Error(`Invalid sample angles at ${index}`);
    if (raw.reason != null && typeof raw.reason !== "string") throw new Error(`Invalid sample reason at ${index}`);
    previous=tMs;
    return { tMs,pitch:raw.pitch as number|null,yaw:raw.yaw as number|null,roll:raw.roll as number|null,valid:raw.valid,reason:raw.reason as string|null|undefined };
  });
}
export function replayNods(input: unknown, context: { runId: string; role: Role }, overrides: Partial<NodParameters> = {}) {
  const raw = input as { runId?: unknown; run_id?: unknown; role?: unknown; parameters?: Partial<NodParameters>; samples?: unknown };
  if (!Array.isArray(input)) {
    if (!raw || typeof raw !== "object") throw new Error("Expected samples or a saved run/role document");
    if (raw.runId !== undefined && raw.run_id !== undefined && raw.runId !== raw.run_id) throw new Error("Conflicting saved run identifiers");
    const run = raw.runId ?? raw.run_id;
    if (run !== undefined && run !== context.runId || raw.role !== undefined && raw.role !== context.role) throw new Error("Saved run or role does not match replay context");
  }
  const savedParameters = Array.isArray(input) || raw.parameters === undefined ? {} : raw.parameters;
  for (const value of [savedParameters,overrides]) if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("parameters must be an object");
  const parameters = resolveNodParameters({ ...savedParameters, ...overrides });
  return detectNods(decodeHeadPoseSamples(Array.isArray(input) ? input : raw.samples),context,parameters);
}
