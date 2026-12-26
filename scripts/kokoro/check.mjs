// A synthetic sample only; never reads participant/session data.
import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
const origin = "http://127.0.0.1:8179";
const health = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(5000) }).then(r => r.json());
if (health.engine !== "kokoro" || !health.offline || health.voice !== "af_heart") throw new Error("Unexpected local English speech worker");
const text = "What matters most to you in your daily life? Is there anything you would like your family to know?";
const started = performance.now();
const response = await fetch(`${origin}/synthesize`, {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ text, language: "en" }), signal: AbortSignal.timeout(35000), redirect: "error",
});
if (!response.ok || response.headers.get("X-Speech-Engine") !== "kokoro") throw new Error(`Local speech check failed (${response.status})`);
const audio = Buffer.from(await response.arrayBuffer());
if (audio.toString("ascii", 0, 4) !== "RIFF" || audio.toString("ascii", 8, 12) !== "WAVE") throw new Error("Invalid WAV");
const folder = new URL("../../.local-runtime/samples/", import.meta.url);
await mkdir(folder, { recursive: true });
const target = new URL("kokoro-english.wav", folder);
await writeFile(target, audio);
console.log(JSON.stringify({ engine: "kokoro", voice: health.voice, device: health.device, generationMs: Math.round(performance.now() - started), sampleFile: fileURLToPath(target) }));
