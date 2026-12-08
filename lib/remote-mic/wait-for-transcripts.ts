/** Do not generate a question or change topics while captured speech is still being recognized. */
export async function waitForPendingTranscriptions(options: {
  pendingCount: () => number;
  isCurrent: () => boolean;
  refresh: () => Promise<unknown>;
  timeoutMs?: number;
  pollMs?: number;
}) {
  const deadline = Date.now() + (options.timeoutMs ?? 60000);
  while (true) {
    if (!options.isCurrent()) throw new Error("対話セッションが切り替わりました。");
    await options.refresh();
    if (!options.isCurrent()) throw new Error("対話セッションが切り替わりました。");
    if (options.pendingCount() === 0) return;
    if (Date.now() >= deadline) throw new Error("文字起こしの確定を待っています。スマートフォンの処理待ちを確認し、完了後にもう一度お試しください。");
    await new Promise<void>(resolve => setTimeout(resolve, options.pollMs ?? 500));
  }
}
