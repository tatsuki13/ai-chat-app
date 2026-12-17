export type InputChannel = 'left' | 'right';
export type StereoSpeaker = 'elder' | 'caregiver';
export type ChannelMapping = Record<InputChannel, StereoSpeaker>;
export const DEFAULT_CHANNEL_MAPPING: ChannelMapping = { left: 'elder', right: 'caregiver' };
export const SPEAKER_LABELS: Record<StereoSpeaker, string> = { elder: '本人', caregiver: '介護者' };
export function swapChannelMapping(mapping: ChannelMapping): ChannelMapping {
  return { left: mapping.right, right: mapping.left };
}
