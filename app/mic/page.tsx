import "./microphone.css";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export default function RemoteMicPage() {
  return (
    <main className="mic-page">
      <section className="mic-card">
        <header className="mic-header">
          <p className="mic-eyebrow">対話の音声入力</p>
          <h1>マイクを選ぶ</h1>
          <p className="mic-participant">このスマートフォンを使う方を選んでください。</p>
        </header>
        <nav aria-label="マイクの役割">
          <a
            href="/mic/elder"
            className="mic-primary"
          >
            本人用マイク
          </a>
          <a
            href="/mic/caregiver"
            className="mic-primary mic-primary-stop"
          >
            介護者用マイク
          </a>
        </nav>
        <p className="mic-participant">
          次の画面でマイクを接続します。普段使うマイクのページは、ブックマークしておくと便利です。
        </p>
      </section>
    </main>
  );
}
