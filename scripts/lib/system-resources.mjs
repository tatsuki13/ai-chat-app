import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { platform, totalmem } from "node:os";

const execute = promisify(execFile);

async function read(command, args) {
  try {
    const { stdout } = await execute(command, args, { timeout: 3000, maxBuffer: 65536,
      env: { ...process.env, OLLAMA_HOST: "127.0.0.1:11434" } });
    return { text: stdout, error: null };
  } catch (error) {
    return { text: "", error: error.code ?? "unavailable" };
  }
}

export function parseMacResources(vm, pressure, swap, level, totalBytes) {
  const pageSize = Number(vm.match(/page size of (\d+) bytes/)?.[1]);
  const pages = Object.fromEntries([...vm.matchAll(/^"?([^"\n:]+)"?:\s+(\d+)\./gm)]
    .map(([, key, value]) => [key, Number(value)]));
  const bytes = key => pageSize && key in pages ? pages[key] * pageSize : null;
  const active = bytes("Pages active"), wired = bytes("Pages wired down");
  const compressed = bytes("Pages occupied by compressor");
  const used = [active, wired, compressed].every(value => value !== null) ? active + wired + compressed : null;
  const swapUsed = swap.match(/used\s*=\s*([\d.]+)([KMGT])/i);
  const pressureCode = Number(level.trim());
  return {
    totalBytes, usedBytes: used,
    headroomEstimateBytes: used === null ? null : Math.max(0, totalBytes - used),
    freeBytes: bytes("Pages free"), inactiveBytes: bytes("Pages inactive"),
    compressedBytes: compressed,
    pressureFreePercent: pressure.match(/memory free percentage:\s*(\d+)%/) ? Number(pressure.match(/memory free percentage:\s*(\d+)%/)[1]) : null,
    pressureLevel: level.trim() ? ({ 1: "normal", 2: "warning", 4: "critical" }[pressureCode] ?? null) : null,
    swapUsedBytes: swapUsed ? Number(swapUsed[1]) * 1024 ** ("KMGT".indexOf(swapUsed[2].toUpperCase()) + 1) : null,
  };
}

export async function sampleSystemResources() {
  const sampledAt = new Date().toISOString();
  if (platform() !== "darwin") return { sampledAt, unavailable: "requires_macos" };
  const readings = await Promise.all([
    read("/usr/bin/vm_stat", []), read("/usr/bin/memory_pressure", ["-Q"]),
    read("/usr/sbin/sysctl", ["-n", "vm.swapusage"]),
    read("/usr/sbin/sysctl", ["-n", "kern.memorystatus_vm_pressure_level"]),
    read("ollama", ["ps"]),
  ]);
  return { sampledAt, ...parseMacResources(...readings.slice(0, 4).map(value => value.text), totalmem()),
    ollamaPs: readings[4].error ? null : readings[4].text.trim(),
    errors: Object.fromEntries(["vmStat", "memoryPressure", "swap", "pressureLevel", "ollamaPs"]
      .map((key, index) => [key, readings[index].error])) };
}
