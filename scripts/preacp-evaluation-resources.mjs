import { execFile } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";
const exec = promisify(execFile);

export function parseGpuSample(csv) {
  const rows = [];
  for (const line of csv.trim().split(/\r?\n/).filter(Boolean)) {
    const [index, name, used, total, utilization] = line.split(",").map(value => value.trim());
    const numbers = [index, used, total, utilization].map(Number);
    if (!name || !numbers.every(Number.isFinite) || numbers[0] < 0 || numbers[1] < 0 || numbers[2] <= 0
      || numbers[3] < 0 || numbers[3] > 100) throw new Error("invalid_gpu_sample");
    rows.push({ index: numbers[0], name, memoryUsedMiB: numbers[1], memoryTotalMiB: numbers[2], utilizationPercent: numbers[3] });
  }
  return rows;
}

export function resourceSampler({ intervalMs = 1000, inferenceState = () => null, execute = exec } = {}) {
  const samples = [], errorCodes = new Set(); let inFlight, timer;
  let observedPeakActive = 0;
  async function sample() {
    if (inFlight) return inFlight;
    inFlight = (async () => {
      let inference = null;
      try { inference = inferenceState(); } catch { errorCodes.add("inference_state_unavailable"); }
      observedPeakActive = Math.max(observedPeakActive, inference?.active ?? 0);
      let gpus = [];
      try {
        const { stdout } = await execute("nvidia-smi", ["--query-gpu=index,name,memory.used,memory.total,utilization.gpu", "--format=csv,noheader,nounits"],
          { timeout: Math.min(intervalMs, 3000), maxBuffer: 131072, windowsHide: true });
        gpus = parseGpuSample(stdout);
      } catch (error) {
        const code = typeof error?.code === "string" && /^[A-Z0-9_]+$/.test(error.code) ? error.code : "gpu_sample_unavailable";
        errorCodes.add(code);
      }
      samples.push({ at: new Date().toISOString(), processRssBytes: process.memoryUsage().rss,
        systemFreeBytes: os.freemem(), loadAverage: os.loadavg(), gpus, inference });
    })().finally(() => { inFlight = undefined; });
    return inFlight;
  }
  return {
    async start() { await sample(); timer = setInterval(() => { void sample(); }, intervalMs); timer.unref(); },
    async stop() {
      clearInterval(timer); if (inFlight) await inFlight; await sample();
      return { gpuAvailable: samples.some(sample => sample.gpus.length > 0), gpuErrorCodes: [...errorCodes],
        observedPeakActive, intervalMs, samples, systemTotalBytes: os.totalmem(),
        platform: os.platform(), architecture: os.arch(), cpuModel: os.cpus()[0]?.model ?? null };
    },
  };
}
