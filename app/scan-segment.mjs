export const AAC_PACKET_FRAMES = 1024;
const AAC_PREROLL_PACKETS = 47;

export function segmentBounds({ start, end }, sampleRate, origin) {
  const startFrame = start * sampleRate;
  const endFrame = end * sampleRate;
  const packet = start === 0 ? 0
    : Math.max(0, Math.floor((startFrame - origin) / AAC_PACKET_FRAMES) - AAC_PREROLL_PACKETS);
  return { packet, startFrame, endFrame };
}

export function isContinuousAacClock(timings) {
  if (!timings.length) return false;
  const origin = timings[0].startDecodeTimestamp;
  return timings.every(({ startIndex, startDecodeTimestamp, count, delta }) => {
    const drift = startDecodeTimestamp - origin - startIndex * AAC_PACKET_FRAMES;
    const lastDrift = drift + (count - 1) * (delta - AAC_PACKET_FRAMES);
    return Math.max(Math.abs(drift), Math.abs(lastDrift)) < AAC_PACKET_FRAMES / 2;
  });
}

export function segmentFrames(frame, startFrame, endFrame) {
  return [Math.max(0, startFrame - frame), Math.min(AAC_PACKET_FRAMES, endFrame - frame)];
}
