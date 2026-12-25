export function createNonverbalWorker(): Worker {
  return new Worker(new URL("../../workers/nonverbal.worker.ts", import.meta.url));
}
