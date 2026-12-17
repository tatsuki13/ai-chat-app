import assert from "node:assert/strict";
import { test } from "node:test";
import { componentFunctions } from "./test-helpers/component-functions.mjs";

const page = "app/session/page.tsx";
const servicePath = "app/session/audio-input-service.ts";

test("listing devices for the session does not request microphone permission", async () => {
  let requested = 0;
  const g = { navigator: { mediaDevices: {
    async getUserMedia() { requested++; throw new Error("permission denied"); },
    async enumerateDevices() { return [{ kind: "audioinput", deviceId: "mic" }, { kind: "audiooutput", deviceId: "speaker" }]; },
  } } };
  componentFunctions(servicePath, ["loadAudioInputs"], g);
  const devices = await g.loadAudioInputs({ requestPermission: false });
  assert.equal(requested, 0); assert.equal(devices.length, 1); assert.equal(devices[0].deviceId, "mic");
});

test("the audio test page can still explicitly request permission and releases the temporary tracks", async () => {
  let requested = 0, stopped = 0;
  const g = { navigator: { mediaDevices: {
    async getUserMedia() { requested++; return { getTracks: () => [{ stop() { stopped++; } }] }; },
    async enumerateDevices() { return []; },
  } } };
  componentFunctions(servicePath, ["loadAudioInputs"], g);
  await g.loadAudioInputs(); assert.equal(requested, 1); assert.equal(stopped, 1);
});

test("failure to list optional PC devices does not set a microphone warning", async () => {
  const warnings = [];
  const g = { console: { warn() {} }, setAudioInputLoading() {}, setAudioInputDevices() {}, setSelectedAudioDeviceId() {},
    setAudioInputError(value) { warnings.push(value); }, async loadAudioInputs(options) {
      assert.equal(options.requestPermission, false); throw new Error("enumeration unavailable");
    } };
  componentFunctions(page, ["refreshAudioInputDevices"], g);
  await g.refreshAudioInputDevices(); assert.deepEqual(warnings, []);
});

function recordingFixture() {
  const errors = [], running = [], requested = [];
  let stopped = 0, refreshed = 0;
  const statuses = { elder: { status: "disconnected" }, caregiver: { status: "disconnected" } };
  const service = { async startVoiceInput(options) { requested.push(options.deviceId); }, stopVoiceInput() { stopped++; } };
  const g = { microphoneModeRef: { current: "pc" }, console: { warn() {} }, selectedAudioDeviceId: "chosen-mic", remoteMicStatusesRef: { current: statuses },
    voiceInputServiceRef: { current: service }, setAudioInputError: value => errors.push(value),
    setAudioInputRunning: value => running.push(value), async refreshAudioInputDevices() { refreshed++; } };
  componentFunctions(page, ["startVoiceAudioInput", "isSmartphoneMicConnected"], g);
  return { g, service, errors, running, requested, statuses, stopped: () => stopped, refreshed: () => refreshed };
}

test("smartphone mode prevents a PC microphone permission request", async () => {
  const f = recordingFixture(); f.g.microphoneModeRef.current = "smartphone";
  await f.g.startVoiceAudioInput(); assert.deepEqual(f.requested, []); assert.deepEqual(f.errors, []);
});

test("a PC permission error is shown when PC recording is explicitly requested", async () => {
  const f = recordingFixture(); f.service.startVoiceInput = async () => { throw new Error("denied"); };
  await f.g.startVoiceAudioInput(); assert.match(f.errors.at(-1), /PCのマイク.*使用許可/); assert.equal(f.running.at(-1), false);
});

test("late permission denial cannot restore the PC warning after switching to smartphone mode", async () => {
  const f = recordingFixture(); let reject;
  f.service.startVoiceInput = () => new Promise((_, fail) => { reject = fail; });
  const run = f.g.startVoiceAudioInput(); f.g.microphoneModeRef.current = "smartphone";
  reject(new Error("denied")); await run;
  assert.deepEqual(f.errors, [""]); assert.equal(f.running.at(-1), false);
});

test("late PC permission approval stops the PC input if the mode changed meanwhile", async () => {
  const f = recordingFixture(); let grant;
  f.service.startVoiceInput = () => new Promise(resolve => { grant = resolve; });
  const run = f.g.startVoiceAudioInput(); f.g.microphoneModeRef.current = "smartphone";
  grant(); await run;
  assert.equal(f.stopped(), 1); assert.equal(f.running.includes(true), false); assert.deepEqual(f.errors, [""]);
});

test("normal PC recording starts with the selected device and refreshes device labels", async () => {
  const f = recordingFixture(); await f.g.startVoiceAudioInput();
  assert.deepEqual(f.requested, ["chosen-mic"]); assert.equal(f.running.at(-1), true); assert.equal(f.refreshed(), 1);
  assert.deepEqual(f.errors, [""]);
});

 test("PC mode is not blocked by a stale smartphone connection indicator", async () => {
  const f = recordingFixture(); f.statuses.elder.status = "connected";
  assert.equal(await f.g.startVoiceAudioInput(), true);
  assert.deepEqual(f.requested, ["chosen-mic"]);
});
