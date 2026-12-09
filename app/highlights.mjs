export function canScanRecording(bytes, seconds) {
  return bytes <= 256 * 1024 ** 2 && seconds <= 30 * 60;
}

export function audioLevels(buffer, windowSeconds = 0.5) {
  const channels = Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i));
  const size = Math.max(1, Math.round(windowSeconds * buffer.sampleRate));
  const levels = [];
  for (let offset = 0; offset < buffer.length; offset += size) {
    const end = Math.min(offset + size, buffer.length);
    let energy = 0;
    for (const channel of channels) {
      for (let i = offset; i < end; i++) energy += channel[i] ** 2;
    }
    levels.push({
      time: (offset + (end - offset) / 2) / buffer.sampleRate,
      rms: Math.sqrt(energy / ((end - offset) * channels.length))
    });
  }
  return levels;
}

export function findHighlights(levels, duration, clipLength, limit = 5) {
  const length = Math.min(duration, clipLength);
  if (length <= 0 || limit <= 0) return [];
  const ranked = [...levels].filter(({ rms }) => rms >= 0.01).sort((a, b) => b.rms - a.rms);
  const clips = [];
  for (const { time } of ranked) {
    const start = Math.max(0, Math.min(time - length * 0.4, duration - length));
    const end = start + length;
    if (clips.some(clip => start < clip.end - 1e-6 && end > clip.start + 1e-6)) continue;
    clips.push({ start, end });
    if (clips.length === limit) break;
  }
  return clips;
}
