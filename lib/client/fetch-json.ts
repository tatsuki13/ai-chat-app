export class RequestTimeoutError extends Error {
  constructor() {
    super("通信の応答を確認できませんでした。接続を確認して、もう一度お試しください。");
    this.name = "RequestTimeoutError";
  }
}

/** Bound both fetching headers and reading the body, including an unresponsive body stream. */
export async function fetchJsonResponse<T>(url: string, init: RequestInit = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  let timedOut = false;
  const abort = () => controller.abort();
  let rejectAbort: (error: Error) => void = () => {};
  const onAbort = () => rejectAbort(timedOut ? new RequestTimeoutError() : new DOMException("Aborted", "AbortError"));
  const aborted = new Promise<never>((_, reject) => { rejectAbort = reject; });
  controller.signal.addEventListener("abort", onAbort, { once: true });
  init.signal?.addEventListener("abort", abort, { once: true });
  if (init.signal?.aborted) abort();
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  try {
    const request = (async () => {
      if (controller.signal.aborted) throw new DOMException("Aborted", "AbortError");
      const response = await fetch(url, { ...init, signal: controller.signal });
      const data = await response.json().catch(() => null) as T | null;
      return { response, data };
    })();
    return await Promise.race([request, aborted]);
  } finally {
    clearTimeout(timer);
    controller.signal.removeEventListener("abort", onAbort);
    init.signal?.removeEventListener("abort", abort);
  }
}
