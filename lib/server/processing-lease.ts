import { prisma } from "../prisma";
import type { Prisma } from "@prisma/client";

export const PROCESSING_HEARTBEAT_MS = 15000;

export function keepProcessingLeaseAlive(renew: () => Promise<unknown>) {
  let pending = false;
  const timer = setInterval(() => {
    if (pending) return;
    pending = true;
    void Promise.resolve().then(renew).catch(error => console.warn("[processing lease renewal failed]", error instanceof Error ? error.name : "unknown"))
      .finally(() => { pending = false; });
  }, PROCESSING_HEARTBEAT_MS);
  timer.unref();
  return () => clearInterval(timer);
}

export function keepAiRequestLeaseAlive(requestId: string, leaseMs: number) {
  return keepProcessingLeaseAlive(async () => {
    const row = await prisma.aIActionEvent.findUnique({ where: { id: requestId }, select: { metadata: true, result: true } });
    if (!row || row.result !== "processing") return;
    const metadata = row.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata) ? row.metadata : {};
    await prisma.aIActionEvent.updateMany({
      where: { id: requestId, result: "processing" },
      data: { metadata: { ...metadata, leaseExpiresAtMs: Date.now() + leaseMs } as Prisma.InputJsonValue },
    });
  });
}
