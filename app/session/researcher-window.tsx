"use client";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

/** One React tree owns both windows: device callbacks, session IDs and the
 * monotonic clock stay shared. Opening the panel never starts another session. */
export function ResearcherWindow({ children, participantCode, onClose }: { children: ReactNode; participantCode: string; onClose?: () => void }) {
  const child = useRef<Window | null>(null);
  const dispose = useRef<(() => void) | null>(null);
  const onCloseRef = useRef(onClose); onCloseRef.current = onClose;
  const [container, setContainer] = useState<HTMLElement | null>(null);
  const [error, setError] = useState("");
  function open() {
    if (child.current && !child.current.closed) { child.current.focus(); return; }
    const popup = window.open("/researcher-window.html", `acp-researcher-${crypto.randomUUID()}`, "popup=yes,width=1140,height=900,resizable=yes,scrollbars=yes");
    if (!popup) { setError("研究者用ウィンドウを開けませんでした。このサイトのポップアップを許可して、もう一度開いてください。"); return; }
    setError(""); child.current = popup;
    let activeDocument: Document | null = null, releaseDocument: (() => void) | null = null, cleaned = false;
    let loadingStarted = Date.now();
    const cleanup = () => {
      if (cleaned) return; cleaned = true;
      clearInterval(timer); releaseDocument?.();
      setContainer(null); child.current = null; dispose.current = null; onCloseRef.current?.();
    };
    function mount() {
      if (popup.closed) { cleanup(); return; }
      try {
        const doc = popup.document, root = doc.getElementById("researcher-root");
        if (doc === activeDocument || !root || doc.readyState !== "complete") {
          if (!activeDocument && Date.now() - loadingStarted > 20000) { setError("研究者用ウィンドウの読み込みが完了しませんでした。もう一度開いてください。"); cleanup(); popup.close(); }
          return;
        }
        releaseDocument?.(); activeDocument = doc;
        doc.title = "研究者用：マイク・カメラの確認と調整";
        doc.documentElement.className = document.documentElement.className;
        doc.body.className = document.body.className;
        const waiting = doc.getElementById("researcher-waiting"); if (waiting) waiting.hidden = true;
        const styles = doc.createElement("div"); styles.hidden = true; doc.head.append(styles);
        function copyStyles() {
          styles.replaceChildren(...[...document.head.querySelectorAll('link[rel="stylesheet"],style')].map(node => node.cloneNode(true)));
          doc.documentElement.className = document.documentElement.className;
        }
        copyStyles();
        const observer = new MutationObserver(copyStyles);
        observer.observe(document.head, { childList: true, subtree: true, attributes: true, characterData: true });
        const pageHidden = () => { activeDocument = null; loadingStarted = Date.now(); setContainer(null); onCloseRef.current?.(); };
        popup.addEventListener("pagehide", pageHidden);
        releaseDocument = () => { observer.disconnect(); styles.remove(); popup.removeEventListener("pagehide", pageHidden); };
        setContainer(root);
      } catch { setError("研究者用ウィンドウとの接続が切れました。もう一度開いてください。"); cleanup(); }
    }
    const timer = setInterval(mount, 200);
    dispose.current = cleanup; mount();
  }
  useEffect(() => {
    const close = () => { const popup = child.current; dispose.current?.(); if (popup && !popup.closed) popup.close(); };
    window.addEventListener("pagehide", close);
    return () => { window.removeEventListener("pagehide", close); close(); };
  }, []);
  return <>
    <div className="mx-auto flex max-w-[1120px] flex-wrap items-center justify-end gap-2 px-4 py-2 text-xs">
      <button type="button" onClick={open} className="rounded-md border border-stone-300 bg-white px-3 py-2 font-bold text-stone-700">{container ? "研究者ウィンドウを表示" : "研究者ウィンドウを開く"}</button>
      {error && <p role="alert" className="text-red-700">{error}</p>}
    </div>
    {container && createPortal(<main className="mx-auto max-w-[1140px] space-y-4 p-5 text-stone-800">
      <header><p className="text-xs font-bold text-slate-500">ACP対話支援・研究者用</p><h1 className="text-xl font-bold">マイク・カメラの確認と調整</h1><p className="mt-2 text-sm">参加者ID：<strong>{participantCode || "未選択"}</strong></p><p className="text-sm text-slate-600">対話の開始・終了、話題・質問の操作はユーザー画面で行います。計測中は両方のウィンドウを開いたままにしてください。</p></header>
      {children}
    </main>, container)}
  </>;
}
