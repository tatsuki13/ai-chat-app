"use client";
import dynamic from "next/dynamic";
import { NonverbalPerformancePanel } from "./nonverbal-performance-panel";
import { useCallback, useEffect, useState } from "react";
const Camera = dynamic(() => import("../nonverbal-test/nonverbal-test"), { ssr: false });
export function NonverbalSessionPanel({ sessionId, dialogueStarted, ended, showCamera = true }: { sessionId: string; dialogueStarted: boolean; ended: boolean; showCamera?: boolean }) {
  const [access, setAccess] = useState({ enabled: false, authenticated: false });
  const updateAuthentication = useCallback((authenticated: boolean) => setAccess(current => current.authenticated === authenticated ? current : { ...current, authenticated }), []);
  useEffect(() => { let cancelled = false; void fetch("/api/researcher/session", { cache: "no-store" }).then(r => r.json()).then(data => { if (!cancelled) setAccess({ enabled: data.enabled === true, authenticated: data.authenticated === true }); }).catch(() => {}); return () => { cancelled = true; }; }, []);
  if (!access.enabled) return null;
  return <div className="mx-auto max-w-[1120px] px-4 py-2">{showCamera && <Camera key={sessionId} authenticated={access.authenticated} onAuthenticationChange={updateAuthentication} boundSession={{ id: sessionId, dialogueStarted, ended }} />}{access.authenticated && <NonverbalPerformancePanel sessionId={sessionId} ended={ended} />}</div>;
}
