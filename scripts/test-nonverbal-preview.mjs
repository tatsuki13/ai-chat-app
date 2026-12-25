import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { tsLoader } from "./test-helpers/load-ts.mjs";
const load = tsLoader();
const { SeatTracker } = load("lib/nonverbal/tracking.ts");
const { FaceOverlays } = load("app/nonverbal-test/face-overlays.tsx");
const face = (x, yaw=0) => ({x,y:.5,width:.15,height:.23,pose:{pitch:0,yaw,roll:0}});
const draw = (faces, observations) => renderToStaticMarkup(React.createElement(FaceOverlays,{faces,observations}));
const labels = html => [...html.matchAll(/<span>(.*?)<\/span>/g)].map(m=>m[1]);

test("a recovered face has the same role in its overlay and angle observation even after copying",()=>{
  const tracker=new SeatTracker(); tracker.confirm([face(.25),face(.75)],true,0);
  const turned=[face(.25,70),face(.75)], turning=tracker.update(turned,100);
  assert.equal(turning[0].valid,false);
  assert.deepEqual(labels(draw(structuredClone(turned),structuredClone(turning))),["親世代","子世代"]);
  for(let at=200;at<=1200;at+=100)tracker.update([face(.75)],at);
  const firstFaces=[face(.75),face(.25)];
  const first=tracker.update(firstFaces,1300);
  assert.deepEqual(labels(draw(firstFaces,first)),["子世代","親世代"]);
  const returned=[face(.75),face(.25)], observations=tracker.update(returned,1400);
  assert.ok(observations.every(o=>o.valid));
  assert.deepEqual(labels(draw(structuredClone(returned),structuredClone(observations))),["子世代","親世代"]);
});
test("frame detection order never becomes a permanent identity",()=>{
  const tracker=new SeatTracker(); tracker.confirm([face(.25),face(.75)],false,0);
  for(const [at,faces]of [[100,[face(.75),face(.25)]],[200,[face(.25),face(.75)]]]){
    const observations=tracker.update(faces,at);
    for(const o of observations)assert.equal(faces[o.faceIndex],o.face);
    assert.deepEqual(labels(draw(faces,observations)),faces.map(f=>f.x<.5?"子世代":"親世代"));
  }
});
test("ambiguous roles stay unassigned on the overlay and have no angles",()=>{
  const tracker=new SeatTracker();tracker.confirm([face(.25),face(.75)],true,0);
  const faces=[face(.49),face(.51)], observations=tracker.update(faces,100);
  assert.ok(observations.every(o=>!o.valid&&o.face===null));
  assert.deepEqual(labels(draw(faces,observations)),["役割未確認","役割未確認"]);
});
