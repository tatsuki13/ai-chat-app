import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
const root = fileURLToPath(new URL("..", import.meta.url));
const python = join(root, ".local-kokoro", "venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
if (!existsSync(python)) {
  console.error("Kokoroが未準備です。npm run speech:english:setup を実行してください。");
  process.exitCode = 1;
} else {
  const child = spawn(python, [join(root, "scripts/kokoro/server.py")], { cwd: root, stdio: "inherit" });
  const stop = () => child.kill("SIGTERM");
  process.on("SIGINT", stop); process.on("SIGTERM", stop);
  child.on("error", () => { console.error("Kokoroを起動できませんでした。"); process.exitCode = 1; });
  child.on("exit", code => { process.removeListener("SIGINT", stop); process.removeListener("SIGTERM", stop); process.exitCode = code ?? 0; });
}
