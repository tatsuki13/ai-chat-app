import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("../", import.meta.url));
const sdkRoot = dirname(fileURLToPath(import.meta.resolve("@mediapipe/tasks-vision")));
const sdk = "0.10.32";
const modelUrl = "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task";
const modelSha256 = "64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff";
const target = join(root, "public/nonverbal");
const wasmNames = ["vision_wasm_internal.js", "vision_wasm_internal.wasm", "vision_wasm_nosimd_internal.js", "vision_wasm_nosimd_internal.wasm"];
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const packageInfo = JSON.parse(await readFile(join(sdkRoot, "package.json"), "utf8"));
if (packageInfo.version !== sdk) throw new Error(`Expected tasks-vision ${sdk}; run npm ci`);
if (process.argv.includes("--setup")) {
  await mkdir(join(target, "wasm"), { recursive: true });
  for (const name of wasmNames) await copyFile(join(sdkRoot, "wasm", name), join(target, "wasm", name));
  const modelPath = join(target, "face_landmarker.task");
  let model = await readFile(modelPath).catch(() => null);
  if (!model && process.argv.includes("--download")) {
    const response = await fetch(modelUrl, { redirect: "error", signal: AbortSignal.timeout(60000) });
    if (!response.ok) throw new Error("Model download failed");
    model = Buffer.from(await response.arrayBuffer());
    if (hash(model) !== modelSha256) throw new Error("Model SHA-256 mismatch; refusing to save");
    await writeFile(modelPath, model);
  }
  if (!model || hash(model) !== modelSha256) throw new Error("Pinned model missing or changed; use npm run nonverbal:setup");
  const files = [];
  for (const name of ["face_landmarker.task", ...wasmNames.map(name => `wasm/${name}`)]) {
    const bytes = await readFile(join(target, name)); files.push({ name, bytes: bytes.length, sha256: hash(bytes) });
  }
  await writeFile(join(target, "manifest.json"), JSON.stringify({ sdk, model: "face_landmarker/float16/1", modelUrl, modelSha256, files }, null, 2) + "\n");
  await copyFile(join(root, "licenses/nonverbal-assets.md"), join(target, "NOTICE.md"));
  await copyFile(join(root, "licenses/mediapipe-APACHE-2.0.txt"), join(target, "LICENSE-APACHE-2.0.txt"));
}
const manifest = JSON.parse(await readFile(join(target, "manifest.json"), "utf8"));
if (manifest.sdk !== sdk || manifest.modelSha256 !== modelSha256 || manifest.files.length !== 5) throw new Error("Asset manifest does not match pinned versions");
for (const name of ["face_landmarker.task", ...wasmNames.map(name => `wasm/${name}`)]) {
  const expected = manifest.files.find(item => item.name === name), bytes = await readFile(join(target, name));
  if (!expected || expected.sha256 !== hash(bytes) || expected.bytes !== bytes.length || name === "face_landmarker.task" && expected.sha256 !== modelSha256) throw new Error(`Local asset changed: ${name}`);
  if (name.startsWith("wasm/") && hash(bytes) !== hash(await readFile(join(sdkRoot, name)))) throw new Error(`WASM does not match installed SDK: ${name}`);
}
console.log(`Verified local Face Landmarker ${sdk}: 5 assets, no runtime download needed`);
