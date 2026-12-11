import { createLevelMeter } from "./highlights.mjs";
import { extractInputAudio } from "./transcription.mjs";

const ANALYSIS_WIDTH = 256;
const MAX_WINDOWS = 8;

export function hlsAudioWindows(spikes, duration) {
  if (!Number.isFinite(duration) || duration <= 0) return [];
  const peaks = spikes.filter(({ time }) => time >= 0 && time < duration)
    .sort((a, b) => b.strength - a.strength).slice(0, 6).map(({ time }) => time);
  const probes = [0.12, 0.37, 0.62, 0.87].map(fraction => duration * fraction);
  const windows = [];
  for (const time of [...peaks, ...probes]) {
    const length = Math.min(20, duration);
    const start = Math.max(0, Math.min(time - 8, duration - length));
    const end = start + length;
    if (windows.some(window => window.start < end && window.end > start)) continue;
    windows.push({ start, end });
    if (windows.length === MAX_WINDOWS) break;
  }
  return windows.sort((a, b) => a.start - b.start);
}

async function openInput({ playlistUrl, fetcher }, signal, loadMedia = () => import("./vendor/mediabunny/mediabunny.min.mjs")) {
  signal?.throwIfAborted();
  const media = await loadMedia();
  signal?.throwIfAborted();
  const input = new media.Input({
    formats: media.HLS_FORMATS,
    formatOptions: { hls: { offsetTimestampsByDateTime: false } },
    source: new media.UrlSource(playlistUrl, {
      fetchFn: fetcher,
      requestInit: { cache: "no-store", credentials: "omit" },
      getRetryDelay: () => null,
      maxCacheSize: 8 * 1024 ** 2,
      parallelism: 1,
    }),
  });
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    signal?.removeEventListener("abort", close);
    input.dispose();
  }
  signal?.addEventListener("abort", close, { once: true });
  return { input, media, close };
}

export async function scanHlsAudio(source, windows, onProgress, signal, loadMedia) {
  const levels = [];
  let lastError;
  let opened;
  try {
    for (const [index, { start, end }] of windows.entries()) {
      signal?.throwIfAborted();
      opened ??= await openInput(source, signal, loadMedia);
      const { input, media } = opened;
      try {
        const track = await input.getPrimaryAudioTrack();
        if (!track || !await track.canDecode()) throw new Error("Could not decode HLS audio.");
        const meter = createLevelMeter();
        let buffer = new Float32Array(0);
        for await (const sample of new media.AudioSampleSink(track).samples(start, end)) {
          try {
            signal?.throwIfAborted();
            const size = sample.numberOfFrames * sample.numberOfChannels;
            if (buffer.length < size) buffer = new Float32Array(size);
            sample.copyTo(buffer, { format: "f32", planeIndex: 0 });
            const frames = Math.min(sample.numberOfFrames, Math.floor((end - sample.timestamp) * sample.sampleRate));
            meter.add(sample.timestamp - start, sample.sampleRate, sample.numberOfChannels, frames, buffer);
          } finally {
            sample.close();
          }
        }
        signal?.throwIfAborted();
        levels.push(...meter.levels().map(level => ({ ...level, time: start + level.time })));
      } catch (error) {
        signal?.throwIfAborted();
        opened.close();
        opened = undefined;
        lastError = error;
      }
      if (levels.length) onProgress?.(Math.round((index + 1) * 100 / windows.length));
      signal?.throwIfAborted();
    }
  } finally {
    opened?.close();
  }
  if (!levels.length && lastError) throw lastError;
  return levels;
}

export async function extractHlsAudio(source, bounds, signal) {
  const { input, close } = await openInput(source, signal);
  try {
    return await extractInputAudio(input, bounds, signal);
  } finally {
    close();
  }
}

export async function openHlsFrameSampler(source, duration, signal) {
  const { input, media, close } = await openInput(source, signal);
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track || !await track.canDecode()) throw new Error("Could not decode HLS frames.");
    const width = ANALYSIS_WIDTH;
    const height = Math.max(2, Math.round(width * await track.getDisplayHeight() / await track.getDisplayWidth()));
    const context = new OffscreenCanvas(width, height).getContext("2d", { willReadFrequently: true });
    const sink = new media.VideoSampleSink(track);
    const first = await track.getFirstTimestamp();
    return {
      width, height, duration, close,
      async frame(time) {
        signal?.throwIfAborted();
        const sample = await sink.getSample(Math.max(first, Math.min(time, duration - 0.05)));
        if (!sample) throw new Error("No HLS frame at this time.");
        try {
          sample.draw(context, 0, 0, width, height);
          return context.getImageData(0, 0, width, height).data;
        } finally {
          sample.close();
        }
      },
    };
  } catch (error) {
    close();
    throw error;
  }
}
