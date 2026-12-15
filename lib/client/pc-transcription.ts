import { encodePcmWav } from "../remote-mic/local-audio";

/** Decode the PC's MediaRecorder output locally before sending it to local Whisper. */
export async function preparePcAudioForWhisper(recording: Blob): Promise<Blob> {
  const Context = window.AudioContext ??
    (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Context) throw new Error("このブラウザでは録音音声を変換できません。");
  const context = new Context();
  try {
    const audio = await context.decodeAudioData(await recording.arrayBuffer());
    if (!audio.length || !audio.numberOfChannels) throw new Error("empty audio");
    const mono = new Float32Array(audio.length);
    for (let channel = 0; channel < audio.numberOfChannels; channel++) {
      const samples = audio.getChannelData(channel);
      for (let index = 0; index < mono.length; index++) mono[index] += samples[index] / audio.numberOfChannels;
    }
    return new Blob([encodePcmWav(mono, audio.sampleRate)], { type: "audio/wav" });
  } catch {
    throw new Error("録音音声を変換できませんでした。もう一度Spaceを押して録音してください。");
  } finally {
    await context.close().catch(() => undefined);
  }
}
