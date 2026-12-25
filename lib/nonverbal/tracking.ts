import type { Face, Observation, Role } from "./types";
import { qualityReason } from "./pose";

const roles: Role[] = ["elder", "caregiver"];

/** Fixed seats, explicitly confirmed by the researcher. No identity inference.
 * The assignment survives missing faces; only reset/confirm changes it.
 */
export class SeatTracker {
  private elderOnLeft = true;
  private lastAt = -Infinity;
  private confirmed = false;

  reset() { this.lastAt = -Infinity; this.confirmed = false; }
  get assigned() { return this.confirmed; }

  confirm(faces: Face[], elderOnLeft: boolean, at: number): boolean {
    this.reset();
    if (!Number.isFinite(at) || faces.length !== 2 || faces.some(face => qualityReason(face))) return false;
    const [left, right] = [...faces].sort((a, b) => a.x - b.x);
    if (left.x >= .47 || right.x <= .53 || right.x - left.x < .23 || overlap(left, right)) return false;
    this.elderOnLeft = elderOnLeft;
    this.lastAt = at;
    this.confirmed = true;
    return true;
  }

  update(faces: Face[], at: number): Observation[] {
    const invalid = (reason: string): Observation[] => roles.map(role => ({ role, face: null, valid: false, reason }));
    if (!this.confirmed) return invalid("confirm_roles");
    if (!Number.isFinite(at) || at <= this.lastAt) return invalid("tracking_gap");
    this.lastAt = at;
    // Ambiguous observations are missing data, not a loss of the seat setting.
    if (faces.length > 2 || faces.some(face => !Number.isFinite(face.x) || face.x >= .49 && face.x <= .51) ||
      faces.length === 2 && (overlap(faces[0], faces[1]) || Math.abs(faces[0].x - faces[1].x) < .18)) return invalid("role_ambiguous");

    return roles.map(role => {
      const left = role === "elder" ? this.elderOnLeft : !this.elderOnLeft;
      const candidates = faces.map((face, faceIndex) => ({ face, faceIndex })).filter(({ face }) => left ? face.x < .49 : face.x > .51);
      if (candidates.length !== 1) return { role, face: null, valid: false, reason: candidates.length ? "role_ambiguous" : "face_missing" };
      const { face, faceIndex } = candidates[0];
      const reason = qualityReason(face);
      return { role, faceIndex, face, valid: !reason, reason };
    });
  }
}

function overlap(a: Face, b: Face) {
  return Math.abs(a.x - b.x) < (a.width + b.width) * .42 && Math.abs(a.y - b.y) < (a.height + b.height) * .42;
}
