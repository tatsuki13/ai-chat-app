import { prisma } from "../prisma";
import { getFixedRemoteMicActiveSession } from "./active-session-db";
import type { RemoteMicRole } from "./control-events";
import { getFixedRemoteMicRoleStates } from "./fixed-role-state-db";

const DRAIN_LEASE_MS = 90000;

export async function getTranscriptDrain(sessionId: string) {
  const drain = await prisma.remoteMicTranscriptDrain.findUnique({ where: { sessionId } });
  if (!drain || drain.expiresAt.getTime() <= Date.now()) return null;
  const pending = drain.elderPending || drain.caregiverPending;
  const roles = pending ? await getFixedRemoteMicRoleStates(sessionId) : null;
  const unavailableRoles = (["elder", "caregiver"] as const).filter((role) => {
    if (!(role === "elder" ? drain.elderPending : drain.caregiverPending)) return false;
    const seenAt = roles?.[role].lastSeenAt;
    return Boolean(seenAt && Date.now() - Date.parse(seenAt) > 45000);
  });
  return { requestId: drain.requestId, pending, unavailableRoles };
}

export async function startTranscriptDrain(sessionId: string, requestId: string) {
  const active = await getFixedRemoteMicActiveSession();
  if (active?.sessionId !== sessionId) return "inactive";

  const now = new Date();
  const data = {
    requestId,
    expiresAt: new Date(now.getTime() + DRAIN_LEASE_MS),
    elderPending: true,
    caregiverPending: true,
  };

  const created = await prisma.remoteMicTranscriptDrain.createMany({
    data: { sessionId, ...data },
    skipDuplicates: true,
  });
  if (!created.count) {
    const replaced = await prisma.remoteMicTranscriptDrain.updateMany({
      where: { sessionId, expiresAt: { lte: now } },
      data,
    });
    if (!replaced.count) {
      return (await getTranscriptDrain(sessionId))?.requestId === requestId ? "started" : "busy";
    }
  }

  // Publish the pause before checking for idle roles. A mic starting concurrently
  // either appears here or sees the pause before opening its capture.
  const roles = await getFixedRemoteMicRoleStates(sessionId);
  const idle = (role: RemoteMicRole) => roles[role].captureState === "idle" && !roles[role].realtimeConnected;
  if (idle("elder") || idle("caregiver")) {
    await prisma.remoteMicTranscriptDrain.updateMany({
      where: { sessionId, requestId },
      data: {
        ...(idle("elder") ? { elderPending: false } : {}),
        ...(idle("caregiver") ? { caregiverPending: false } : {}),
      },
    });
  }
  return "started";
}

export async function acknowledgeTranscriptDrain(sessionId: string, requestId: string, role: RemoteMicRole) {
  const changed = await prisma.remoteMicTranscriptDrain.updateMany({
    where: { sessionId, requestId, expiresAt: { gt: new Date() } },
    data: role === "elder" ? { elderPending: false } : { caregiverPending: false },
  });
  return changed.count > 0;
}

export async function finishTranscriptDrain(sessionId: string, requestId: string) {
  await prisma.remoteMicTranscriptDrain.deleteMany({ where: { sessionId, requestId } });
}

export async function renewTranscriptDrain(sessionId: string, requestId: string) {
  const now = new Date();
  const result = await prisma.remoteMicTranscriptDrain.updateMany({
    where: { sessionId, requestId, expiresAt: { gt: now } },
    data: { expiresAt: new Date(now.getTime() + DRAIN_LEASE_MS) },
  });
  return result.count > 0;
}
