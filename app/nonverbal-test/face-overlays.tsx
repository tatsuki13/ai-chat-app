"use client";
import { useLocalizedUi } from "./../session/localized-ui";
import type { Face, Observation } from "../../lib/nonverbal/types";

const roleName = { elder: "親世代", caregiver: "子世代" };

/** Indices belong to this frame only, never to a person's persistent identity. */
export function FaceOverlays({ faces, observations }: { faces: Face[]; observations: Observation[] }) {
  const ui = useLocalizedUi();
  return ui(<>{faces.map((face, index) => {
    const matches = observations.filter(o => o.face !== null && o.faceIndex === index);
    const identified = matches.length === 1 ? matches[0] : undefined;
    return <div key={index} className={`nv-face ${identified?.role || ""}`} style={{
      left: `${(face.x - face.width / 2) * 100}%`,
      top: `${(face.y - face.height / 2) * 100}%`,
      width: `${face.width * 100}%`, height: `${face.height * 100}%`,
    }}><span>{identified ? roleName[identified.role] : "役割未確認"}</span></div>;
  })}</>);
}
