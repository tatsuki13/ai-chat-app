/** Session-scoped persistence barrier. A failed edit blocks dependent actions
 * until it is saved again or explicitly cancelled. Capture data is untouched. */
export class UtteranceEdits {
  private pending = new Map<string, { sessionId: string; promise: Promise<void> }>();
  private failures = new Map<string, { sessionId: string; error: unknown }>();

  cancel(sessionId: string, utteranceId: string): void {
    const key = JSON.stringify([sessionId, utteranceId]);
    if (!this.pending.has(key)) this.failures.delete(key);
  }

  save(sessionId: string, utteranceId: string, write: () => Promise<void>): Promise<void> {
    const key = JSON.stringify([sessionId, utteranceId]);
    const previous = this.pending.get(key)?.promise;
    const promise = (async () => {
      // Serialize repeated saves of one utterance; different utterances can save together.
      await previous?.catch(() => undefined);
      try {
        await write();
        this.failures.delete(key);
      } catch (error) {
        this.failures.set(key, { sessionId, error });
        throw error;
      } finally {
        if (this.pending.get(key)?.promise === promise) this.pending.delete(key);
      }
    })();
    this.pending.set(key, { sessionId, promise });
    return promise;
  }

  async wait(sessionId: string): Promise<void> {
    while (true) {
      const pending = [...this.pending.values()].filter(entry => entry.sessionId === sessionId);
      if (!pending.length) break;
      await Promise.allSettled(pending.map(entry => entry.promise));
    }
    const failed = [...this.failures.values()].find(entry => entry.sessionId === sessionId);
    if (failed) throw failed.error;
  }
}
