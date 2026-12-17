import type { StereoUtterance } from './segmentation';
import type { StereoTranscript } from './transcription';
import { decibels } from './diagnostics';

type ReviewItem = Omit<StereoUtterance, 'wav'> & { transcript?: StereoTranscript };

/** Only join continuations of the same source utterance; never merge different speakers or separate turns. */
export function groupUtteranceTranscripts(items: ReviewItem[]) {
  const groups = new Map<string, { id: string; speaker: ReviewItem['speaker']; channel: ReviewItem['channel'];
    startedAtMs: number; endedAtMs: number; text: string; pending: number; errors: number; count: number; ids: string[] }>();
  for (const item of [...items].sort((a, b) => a.speechStartedAtMs - b.speechStartedAtMs)) {
    const key = `${item.channel}:${item.utteranceId || item.id}`;
    let group = groups.get(key);
    if (!group) {
      group = { id: key, speaker: item.speaker, channel: item.channel, startedAtMs: item.speechStartedAtMs,
        endedAtMs: item.speechEndedAtMs, text: '', pending: 0, errors: 0, count: 0, ids: [] };
      groups.set(key, group);
    }
    group.endedAtMs = Math.max(group.endedAtMs, item.speechEndedAtMs); group.count++; group.ids.push(item.id);
    if (item.transcript?.status === 'done') group.text += item.transcript.text ?? '';
    if (item.transcript?.status === 'queued' || item.transcript?.status === 'processing') group.pending++;
    if (item.transcript?.status === 'error') group.errors++;
  }
  return [...groups.values()];
}

function normalized(text: string) { return text.normalize('NFKC').replace(/[\p{P}\p{Z}\p{S}]/gu, '').toLowerCase(); }
function similarity(a: string, b: string) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 0; i < a.length; i++) {
    const next = [i + 1];
    for (let j = 0; j < b.length; j++) next.push(Math.min(next[j] + 1, row[j + 1] + 1, row[j] + (a[i] === b[j] ? 0 : 1)));
    row = next;
  }
  return 1 - row[b.length] / Math.max(a.length, b.length);
}

/** Advisory only. Timing + text + original input level are evidence, never a license to delete quiet overlaps. */
export function findCrosstalkCandidates(items: ReviewItem[]) {
  const candidates = new Map<string, { otherId: string; levelDifferenceDb: number }>();
  for (let i = 0; i < items.length; i++) for (let j = i + 1; j < items.length; j++) {
    const a = items[i], b = items[j];
    if (a.channel === b.channel || a.transcript?.status !== 'done' || b.transcript?.status !== 'done') continue;
    const overlap = Math.min(a.speechEndedAtMs, b.speechEndedAtMs) - Math.max(a.speechStartedAtMs, b.speechStartedAtMs);
    const shorter = Math.min(a.speechEndedAtMs - a.speechStartedAtMs, b.speechEndedAtMs - b.speechStartedAtMs);
    if (shorter <= 0 || overlap / shorter < .65) continue;
    const ta = normalized(a.transcript.text ?? ''), tb = normalized(b.transcript.text ?? '');
    if (Math.min(ta.length, tb.length) < 4 || similarity(ta, tb) < .85) continue;
    if (!(a.inputRms > 0) || !(b.inputRms > 0)) continue;
    const difference = decibels(a.inputRms) - decibels(b.inputRms);
    if (Math.abs(difference) < 8) continue;
    const weaker = difference > 0 ? b : a;
    candidates.set(weaker.id, { otherId: difference > 0 ? a.id : b.id, levelDifferenceDb: Math.abs(difference) });
  }
  return candidates;
}
