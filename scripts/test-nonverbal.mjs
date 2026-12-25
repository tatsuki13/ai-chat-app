import test from "node:test";
import assert from "node:assert/strict";
import { tsLoader } from "./test-helpers/load-ts.mjs";
const load = tsLoader();
const { matrixToPose, qualityReason } = load("lib/nonverbal/pose.ts");
const { SeatTracker } = load("lib/nonverbal/tracking.ts");
const { relativeSessionMs, percentile } = load("lib/nonverbal/clock.ts");
const { issueResearcherSession, validResearcherSession, nonverbalConfigured, permittedOrigin, allowLoginAttempt } = load("lib/server/researcher-auth.ts");
const matrix = angle => { const a = angle * Math.PI / 180, c = Math.cos(a), s = Math.sin(a); return [1,0,0,0,0,c,s,0,0,-s,c,0,0,0,0,1]; };
const face = x => ({ x, y: .5, width: .15, height: .23, pose: { pitch: 0, yaw: 0, roll: 0 } });
test("pose uses column-major rotations, tolerates uniform scale and rejects invalid transforms", () => {
  assert.ok(Math.abs(matrixToPose(matrix(20)).pitch - 20) < 1e-8);
  assert.ok(Math.abs(matrixToPose(matrix(-20)).pitch + 20) < 1e-8);
  assert.equal(matrixToPose([NaN]), null); assert.equal(matrixToPose(Array(16).fill(0)), null);
  const reflected = matrix(0); reflected[0] = -1; assert.equal(matrixToPose(reflected), null);
  const scaled = matrix(20); for (const i of [0,1,2,4,5,6,8,9,10]) scaled[i] *= 2; assert.ok(Math.abs(matrixToPose(scaled).pitch - 20) < 1e-8);
});
test("role tracking ignores SDK order and marks brief occlusion as missing without losing the visible person", () => {
  const tracker = new SeatTracker(); assert.equal(tracker.confirm([face(.25),face(.75)], true, 0), true);
  const observations = tracker.update([face(.74),face(.26)], 100);
  assert.equal(observations[0].role, "elder"); assert.equal(observations[0].face.x, .26); assert.equal(observations[0].valid, true);
  const missing = tracker.update([face(.25)], 200);
  assert.equal(missing[0].valid, true); assert.equal(missing[1].valid, false); assert.equal(missing[1].face, null); assert.equal(missing[1].reason, "face_missing");
  assert.ok(tracker.update([face(.25),face(.75)], 300).every(o => o.valid)); assert.equal(tracker.assigned, true);
});
test("seat confirmation requires two separated frontal faces and supports either role order", () => {
  const tracker = new SeatTracker(); assert.equal(tracker.confirm([face(.25),face(.75)], false, 10), true);
  assert.equal(tracker.update([face(.24),face(.76)], 110)[0].face.x, .76);
  assert.equal(tracker.confirm([face(.45),face(.55)], true, 200), false);
  assert.equal(tracker.assigned, false);
});
test("quality flags do not invent confidence and invalid poses are not zero", () => {
  assert.equal(qualityReason({ ...face(.25), pose: null }), "pose_unavailable");
  assert.equal(qualityReason({ ...face(.25), width: .03 }), "face_too_small");
  assert.equal(qualityReason({ ...face(.25), pose: { pitch: 0, yaw: 70, roll: 0 } }), "large_rotation");
});
test("session clock uses capture time rather than worker completion; invalid clocks fail", () => {
  assert.equal(relativeSessionMs(1100, { monotonicMs: 1000, serverEpochMs: 5000, uncertaintyMs: 5 }, 4000), 1100);
  assert.throws(() => relativeSessionMs(NaN, { monotonicMs: 0, serverEpochMs: 0, uncertaintyMs: 0 }, 0));
  assert.equal(percentile([], .95), null); assert.equal(percentile([30,10,20], .5), 20);
});
test("feature defaults off and signed researcher sessions expire and resist tampering", () => {
  const key = "a".repeat(64), now = 1800000000000;
  assert.equal(nonverbalConfigured({}), false); assert.equal(nonverbalConfigured({ NONVERBAL_ENABLED: "1", NONVERBAL_RESEARCHER_KEY: "short" }), false);
  assert.equal(nonverbalConfigured({ NONVERBAL_ENABLED: "1", NONVERBAL_RESEARCHER_KEY: key }), true);
  const token = issueResearcherSession(key, now); assert.equal(validResearcherSession(token, key, now + 100), true);
  assert.equal(validResearcherSession(token, key, now + 3600000), false); assert.equal(validResearcherSession(token + "a", key, now), false); assert.equal(validResearcherSession(token, "b".repeat(64), now), false);
});
test("login rejects remote or cross-origin requests and bounds attempts", () => {
  assert.equal(permittedOrigin(new Request("http://127.0.0.1:3000/api/researcher/session", { headers: { origin: "http://127.0.0.1:3000" } })), true);
  assert.equal(permittedOrigin(new Request("http://localhost:3012/api/researcher/session", { headers: { origin: "http://127.0.0.1:3012", host: "127.0.0.1:3012" } })), true);
  assert.equal(permittedOrigin(new Request("http://localhost:3012/api/researcher/session", { headers: { origin: "http://remote.example", host: "remote.example" } })), false);
  for (const origin of ["https://example.com", "http://127.0.0.1:3001", "null", ""]) assert.equal(permittedOrigin(new Request("http://127.0.0.1:3000/api/researcher/session", { headers: { origin } })), false);
  for (let i=0; i<5; i++) assert.equal(allowLoginAttempt("test", 1000), true);
  assert.equal(allowLoginAttempt("test", 1000), false); assert.equal(allowLoginAttempt("test", 62000), true);
});

test("pose recovers pitch, yaw and roll together and rejects a singular orientation", () => {
  const [x,y,z] = [20,-30,15].map(v => v*Math.PI/180), cx=Math.cos(x),sx=Math.sin(x),cy=Math.cos(y),sy=Math.sin(y),cz=Math.cos(z),sz=Math.sin(z);
  const pose = matrixToPose([cz*cy,sz*cy,-sy,0,cz*sy*sx-sz*cx,sz*sy*sx+cz*cx,cy*sx,0,cz*sy*cx+sz*sx,sz*sy*cx-cz*sx,cy*cx,0,0,0,0,1]);
  assert.ok(Math.abs(pose.pitch-20)<1e-8); assert.ok(Math.abs(pose.yaw+30)<1e-8); assert.ok(Math.abs(pose.roll-15)<1e-8);
  assert.equal(matrixToPose([0,0,-1,0,0,1,0,0,1,0,0,0,0,0,0,1]), null);
});

test("one missing face returns after an unlimited absence without re-confirmation", () => {
  const tracker=new SeatTracker();tracker.confirm([face(.25),face(.75)],true,0);
  for(const at of [100,2100,10000,60000]){
    const observed=tracker.update([face(.75)],at);
    assert.equal(observed[0].face,null);assert.equal(observed[0].reason,"face_missing");assert.equal(observed[1].valid,true);assert.equal(tracker.assigned,true);
  }
  assert.ok(tracker.update([face(.25),face(.75)],60100).every(o=>o.valid));
});
test("both missing faces retain the fixed seats and resume immediately",()=>{
  const tracker=new SeatTracker();tracker.confirm([face(.25),face(.75)],true,0);
  for(const at of [100,1000,60000])assert.ok(tracker.update([],at).every(o=>!o.valid&&o.face===null));
  assert.equal(tracker.assigned,true);
  assert.ok(tracker.update([face(.25),face(.75)],60100).every(o=>o.valid));
});
test("large yaw keeps its seat label, has missing angles, and recovers without a deadline",()=>{
  const tracker=new SeatTracker();tracker.confirm([face(.25),face(.75)],true,0);
  const turned={...face(.25),width:.08,pose:{pitch:0,yaw:70,roll:0}};
  for(const at of [100,5000,60000]){
    const observed=tracker.update([turned,face(.75)],at);
    assert.equal(observed[0].reason,"large_rotation");assert.equal(observed[0].faceIndex,0);assert.equal(tracker.assigned,true);
  }
  assert.ok(tracker.update([face(.25),face(.75)],60100).every(o=>o.valid));
});
test("central or overlapping faces are missing only for that frame, retaining seat settings",()=>{
  const tracker=new SeatTracker();tracker.confirm([face(.25),face(.75)],true,0);
  assert.ok(tracker.update([face(.49),face(.51)],100).every(o=>!o.valid&&o.face===null&&o.reason==="role_ambiguous"));
  assert.equal(tracker.assigned,true);
  assert.ok(tracker.update([face(.25),face(.75)],200).every(o=>o.valid));
});
test("two faces on one side never become two different roles",()=>{
  const tracker=new SeatTracker();tracker.confirm([face(.25),face(.75)],true,0);
  const observed=tracker.update([face(.10),face(.35)],100);
  assert.equal(observed[0].reason,"role_ambiguous");assert.equal(observed[1].reason,"face_missing");assert.ok(observed.every(o=>!o.valid&&o.face===null));
  assert.ok(tracker.update([face(.25),face(.75)],200).every(o=>o.valid));
});
test("each role is assigned by the current fixed half rather than earlier size or position",()=>{
  const tracker=new SeatTracker();tracker.confirm([face(.25),face(.75)],true,0);
  const left={...face(.44),width:.08,height:.12};
  const observed=tracker.update([face(.78),left],10000);
  assert.equal(observed[0].face,left);assert.equal(observed[0].faceIndex,1);assert.equal(observed[1].faceIndex,0);
});
test("out-of-order frames are rejected without erasing the fixed seat assignment",()=>{
  const tracker=new SeatTracker();tracker.confirm([face(.25),face(.75)],true,100);
  for(const at of [100,99,NaN])assert.ok(tracker.update([face(.25),face(.75)],at).every(o=>!o.valid&&o.reason==="tracking_gap"));
  assert.equal(tracker.assigned,true);assert.ok(tracker.update([face(.25),face(.75)],200).every(o=>o.valid));
  tracker.reset();assert.equal(tracker.assigned,false);assert.ok(tracker.update([face(.25),face(.75)],300).every(o=>o.reason==="confirm_roles"));
});
