import { readFile, writeFile } from 'node:fs/promises';
const source = process.argv[2] || '/tmp/stereo-endurance-30min.json';
const destination = process.argv[3] || '/tmp/stereo-phase6-summary.json';
const report = JSON.parse(await readFile(source, 'utf8'));
const normalize = text => text.normalize('NFKC').replace(/[\p{P}\p{Z}\p{S}]/gu, '');
const mean = values => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
const groups = {};
for (const item of report.outcomes) {
  const key = `${item.condition}:${item.speaker}`;
  const group = groups[key] ??= { turns: 0, missing: 0, split: 0, referenceCharacters: 0, characterEdits: 0 };
  const chars = [...normalize(item.reference)].length;
  group.turns++; group.missing += Number(!item.text); group.split += Number(item.segments > 1);
  group.referenceCharacters += chars; group.characterEdits += item.cer * chars;
}
for (const group of Object.values(groups)) group.cerIncludingMissing = group.characterEdits / Math.max(1, group.referenceCharacters);
const resources = {};
for (const category of ['evaluator', 'whisper', 'nextjs']) {
  const rss = [], cpu = [];
  for (let index = 0; index < report.memory.length; index++) {
    const sample = report.memory[index], previous = report.memory[index - 1];
    const currentRows = sample.processes.filter(row => row.category === category);
    rss.push(currentRows.reduce((sum, row) => sum + row.rssBytes, 0) / 1024 ** 2);
    if (!previous || sample.seconds <= previous.seconds) continue;
    const elapsed = sample.seconds - previous.seconds;
    let ticks = 0;
    for (const row of currentRows) {
      const old = previous.processes.find(candidate => candidate.pid === row.pid);
      if (old && row.cpuTicks >= old.cpuTicks) ticks += row.cpuTicks - old.cpuTicks;
    }
    // This evaluation host was checked with getconf: CLK_TCK=100, PAGESIZE=4096.
    cpu.push(ticks / 100 / elapsed * 100);
  }
  resources[category] = { samples: rss.length, firstRssMiB: rss[0] ?? null, lastRssMiB: rss.at(-1) ?? null, maxRssMiB: rss.length ? Math.max(...rss) : null,
    meanCpuPercentOfOneCore: mean(cpu), peakSampleCpuPercentOfOneCore: cpu.length ? Math.max(...cpu) : null };
}
const result = { source, kind: report.kind, requestedSeconds: report.requestedSeconds, actualSeconds: report.actualSeconds,
  stoppedEarly: report.stoppedEarly, expectedTurns: report.expectedTurns, savedTurns: report.savedTurns, missingTurns: report.missingTurns, splitTurns: report.splitTurns,
  falsePositives: report.falsePositives, maximumPending: report.maximumPending, errors: report.errors,
  queueElapsedMs: report.queueElapsedMs, speechToSavedMs: report.speechToSavedMs, conditions: groups, resources,
  limits: [...report.limits, 'CPU percent uses one core = 100%; sum can exceed 100%', 'RSS includes native buffers and runtime allocation; growth alone does not prove a leak', 'No latency/quality acceptance threshold was selected in advance'] };
await writeFile(destination, JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify(result, null, 2));
