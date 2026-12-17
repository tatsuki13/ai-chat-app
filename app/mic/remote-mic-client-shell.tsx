"use client";

import dynamic from "next/dynamic";
import "./microphone.css";

type RemoteMicRole = "elder" | "caregiver";

const RemoteMicClient = dynamic(() => import("./remote-mic-client"), {
  ssr: false,
  loading: () => (
    <main className="mic-page">
      <section className="mic-card">
        <p className="mic-eyebrow">
          スマートフォンの接続環境を確認しています。
        </p>
      </section>
    </main>
  ),
});

export default function RemoteMicClientShell(props: {
  role?: RemoteMicRole | null;
}) {
  return <RemoteMicClient initialRole={props.role ?? null} />;
}
