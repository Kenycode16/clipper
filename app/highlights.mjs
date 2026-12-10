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

export function createLevelMeter(windowSeconds = 0.5) {
  const windows = [];
  return {
    add(timestamp, sampleRate, channels, frameCount, samples, firstFrame = 0) {
      let frame = Math.max(firstFrame, Math.ceil(-timestamp * sampleRate));
      while (frame < frameCount) {
        const time = timestamp + frame / sampleRate;
        const index = Math.max(0, Math.floor(time / windowSeconds + 1e-9));
        const next = Math.min(frameCount, Math.max(frame + 1,
          Math.ceil(((index + 1) * windowSeconds - timestamp) * sampleRate - 1e-6)));
        const window = windows[index] ??= { energy: 0, count: 0, end: 0 };
        let energy = window.energy;
        const end = next * channels;
        for (let i = frame * channels; i < end; i++) {
          const sample = samples[i];
          energy += sample * sample;
        }
        window.energy = energy;
        window.count += (next - frame) * channels;
        window.end = timestamp + next / sampleRate;
        frame = next;
      }
    },
    levels() {
      return windows.flatMap(({ energy, count, end }, index) => [{
        time: (index * windowSeconds + end) / 2,
        rms: Math.sqrt(energy / count)
      }]);
    }
  };
}

export function findHighlights(levels, duration, clipLength, limit = 5) {
  return findMoments(levels, duration, clipLength, limit).map(({ start, end }) => ({ start, end }));
}

export function findMoments(levels, duration, clipLength, limit = 5) {
  const length = Math.min(duration, clipLength);
  if (length <= 0 || limit <= 0) return [];
  const timeline = [...levels].sort((a, b) => a.time - b.time);
  let first = 0;
  let last = 0;
  let sum = 0;
  const ranked = timeline.map(({ time, rms }, index) => {
    while (last < timeline.length && timeline[last].time <= time + 15) sum += timeline[last++].rms;
    while (timeline[first].time < time - 15) sum -= timeline[first++].rms;
    let energy = rms;
    let count = 1;
    for (const neighbor of [timeline[index - 1], timeline[index + 1]]) {
      if (!neighbor || Math.abs(neighbor.time - time) > 0.51) continue;
      energy += neighbor.rms;
      count++;
    }
    const sustained = energy / count;
    const backgroundCount = last - first - count;
    const background = backgroundCount >= 8 ? (sum - energy) / backgroundCount : 0;
    return { time, sustained, background, score: sustained - background };
  }).filter(({ score }) => score >= 0.01).sort((a, b) => b.score - a.score);
  const clips = [];
  for (const { time, sustained, background } of ranked) {
    const start = Math.max(0, Math.min(time - length * 0.4, duration - length));
    const end = start + length;
    if (clips.some(clip => start < clip.end - 1e-6 && end > clip.start + 1e-6)) continue;
    clips.push({ start, end, time, sustained, background });
    if (clips.length === limit) break;
  }
  return clips;
}
