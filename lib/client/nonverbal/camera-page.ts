/** The video may live in the research popup while capture and its monotonic
 * timestamps are owned by the participant React tree. Watch the video's page. */
export function watchCameraPage(owner: Document, stop: () => void) {
  const hidden = () => { if (owner.hidden) stop(); };
  owner.addEventListener("visibilitychange", hidden);
  owner.defaultView?.addEventListener("pagehide", stop);
  return () => { owner.removeEventListener("visibilitychange", hidden); owner.defaultView?.removeEventListener("pagehide", stop); };
}
