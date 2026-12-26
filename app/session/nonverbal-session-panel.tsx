"use client";
import { useLocalizedUi } from "./localized-ui";

import dynamic from "next/dynamic";
import { NonverbalPerformancePanel } from "./nonverbal-performance-panel";
import { useCallback, useEffect, useState } from "react";
import type { NonverbalOperationalState } from "../../lib/client/nonverbal/session-status";
const Camera = dynamic(() => import("../nonverbal-test/nonverbal-test"), { ssr: false });
export function NonverbalSessionPanel({ sessionId, dialogueStarted, ended, showCamera = true, onOperationalState }: { sessionId: string; dialogueStarted: boolean; ended: boolean; showCamera?: boolean; onOperationalState?: (state: NonverbalOperationalState) => void }) {
  const ui = useLocalizedUi();
  const [access, setAccess] = useState({ enabled: false, authenticated: false });
  const updateAuthentication = useCallback((authenticated: boolean) => setAccess(current => current.authenticated === authenticated ? current : { ...current, authenticated }), []);
  useEffect(() => { let cancelled = false; void fetch("/api/researcher/session", { cache: "no-store" }).then(r => r.json()).then(data => { if (!cancelled) setAccess({ enabled: data.enabled === true, authenticated: data.authenticated === true }); }).catch(() => {}); return () => { cancelled = true; }; }, []);
  if (!access.enabled) return ui(<section className="rounded border bg-white p-4 text-sm"><h2 className="font-bold">カメラの確認と調整</h2><p>この起動ではカメラ計測が無効です。研究者用のカメラ機能を有効にして起動すると、ここで接続・役割・検出設定を確認できます。</p></section>);
  return ui(<div className="mx-auto max-w-[1120px] px-4 py-2">{showCamera && <Camera key={sessionId} authenticated={access.authenticated} researcherView onOperationalState={onOperationalState} onAuthenticationChange={updateAuthentication} boundSession={{ id: sessionId, dialogueStarted, ended }} />}{access.authenticated && <NonverbalPerformancePanel sessionId={sessionId} ended={ended} />}</div>);
}
