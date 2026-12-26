// One request at a time; cleanup also invalidates responses from non-cooperative transports.
export function pollResearcherInformation<T>({ sessionId, owner, fetcher = fetch, onSuccess, onError, intervalMs = 2000 }: {
  sessionId: string; owner: Document; fetcher?: typeof fetch;
  onSuccess: (value: T, at: string) => void; onError: (message: string, forbidden: boolean) => void; intervalMs?: number;
}) {
  let stopped = false, timer: ReturnType<typeof setTimeout> | undefined;
  let controller: AbortController | null = null, generation = 0;
  async function poll() {
    if (stopped || owner.hidden || controller) return;
    const request = new AbortController(), token = generation;
    controller = request;
    try {
      const response = await fetcher(`/api/researcher/sessions/${encodeURIComponent(sessionId)}/shared-information`, {
        cache: "no-store", credentials: "same-origin", signal: request.signal,
      });
      if (!response.ok) {
        const forbidden = response.status === 401 || response.status === 403;
        throw Object.assign(new Error(forbidden ? "研究者認証が必要です。「マイク・カメラ」タブで認証してください。" : "取得に失敗しました。"), { forbidden });
      }
      const value = await response.json();
      if (!stopped && token === generation && !request.signal.aborted) onSuccess(value, new Date().toISOString());
    } catch (error) {
      if (!stopped && token === generation && !request.signal.aborted) onError(error instanceof Error ? error.message : "取得に失敗しました。", Boolean((error as { forbidden?: boolean })?.forbidden));
    } finally {
      if (controller === request) controller = null;
      if (!stopped && !owner.hidden) timer = setTimeout(poll, token === generation ? intervalMs : 0);
    }
  }
  function visibility() {
    clearTimeout(timer);
    if (owner.hidden) { generation++; controller?.abort(); }
    else void poll();
  }
  function stop() {
    stopped = true; generation++; clearTimeout(timer); controller?.abort();
    owner.removeEventListener("visibilitychange", visibility);
    owner.defaultView?.removeEventListener("pagehide", stop);
  }
  owner.addEventListener("visibilitychange", visibility);
  owner.defaultView?.addEventListener("pagehide", stop);
  void poll();
  return stop;
}
