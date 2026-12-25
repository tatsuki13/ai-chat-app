import { AsyncResource } from "node:async_hooks";

type Priority = "question" | "background";
type Task<T> = {
  resource: string;
  priority: Priority;
  exclusive?: boolean;
  signal: AbortSignal;
  prepare: () => Promise<void>;
  run: () => Promise<T>;
};
type WaitingTask = Task<unknown> & {
  status: "queued" | "running" | "finished";
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  abort: () => void;
};

// One shared model resource at a time; request messages/results remain private to each task.
export class InferenceQueue {
  private questions: WaitingTask[] = [];
  private background: WaitingTask[] = [];
  private active = 0;
  private backgroundActive = 0;
  private resource: string | undefined;
  private exclusive = false;
  private preparing = false;

  constructor(private readonly options: {
    limit: () => 1 | 2;
    abortError: () => Error;
    fullError: () => Error;
    maxQueued?: number;
  }) {}

  snapshot() {
    return { active: this.active, backgroundActive: this.backgroundActive,
      queuedQuestions: this.questions.length, queuedBackground: this.background.length };
  }

  enqueue<T>(task: Task<T>): Promise<T> {
    if (task.signal.aborted) return Promise.reject(this.options.abortError());
    const queue = task.priority === "question" ? this.questions : this.background;
    if (queue.length >= (this.options.maxQueued ?? 64)) return Promise.reject(this.options.fullError());
    return new Promise<T>((resolve, reject) => {
      const item: WaitingTask = { ...task, prepare: AsyncResource.bind(task.prepare), run: AsyncResource.bind(task.run),
        status: "queued", resolve: value => resolve(value as T), reject, abort: () => {} };
      item.abort = () => {
        item.reject(this.options.abortError());
        if (item.status === "queued") {
          const index = queue.indexOf(item);
          if (index >= 0) queue.splice(index, 1);
          item.status = "finished";
          item.signal.removeEventListener("abort", item.abort);
          this.pump();
        }
        // An aborted running task retains its slot until its transport actually settles.
      };
      item.signal.addEventListener("abort", item.abort, { once: true });
      queue.push(item);
      this.pump();
    });
  }

  private pump() {
    let limit: 1 | 2;
    try { limit = this.options.limit(); }
    catch (error) {
      for (const queue of [this.questions, this.background]) {
        for (const item of queue.splice(0)) {
          item.status = "finished"; item.signal.removeEventListener("abort", item.abort); item.reject(error);
        }
      }
      return;
    }
    while (this.active < limit && !this.preparing) {
      const queue = this.questions.length ? this.questions : this.background;
      const item = queue[0];
      if (!item) return;
      if (item.signal.aborted) { item.abort(); continue; }
      if (this.active && (this.exclusive || item.exclusive || item.resource !== this.resource)) return;
      // Keep one slot available to questions instead of filling both with background work.
      if (limit === 2 && item.priority === "background" && this.backgroundActive >= 1) return;
      queue.shift();
      const prepare = this.active === 0;
      if (prepare) { this.resource = item.resource; this.exclusive = Boolean(item.exclusive); this.preparing = true; }
      this.active++;
      if (item.priority === "background") this.backgroundActive++;
      item.status = "running";
      void this.execute(item, prepare);
    }
  }

  private async execute(item: WaitingTask, prepare: boolean) {
    try {
      if (prepare) {
        await item.prepare();
        if (item.signal.aborted) throw this.options.abortError();
        this.preparing = false;
        this.pump();
      }
      if (item.signal.aborted) throw this.options.abortError();
      item.resolve(await item.run());
    } catch (error) { item.reject(error); }
    finally {
      item.status = "finished"; item.signal.removeEventListener("abort", item.abort);
      if (prepare) this.preparing = false;
      this.active--;
      if (item.priority === "background") this.backgroundActive--;
      if (!this.active) { this.resource = undefined; this.exclusive = false; }
      this.pump();
    }
  }
}
