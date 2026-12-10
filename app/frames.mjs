import { analyzeFrames, motionStats } from "./vision.mjs";

const ANALYSIS_WIDTH = 256;
const SEEK_TIMEOUT = 15000;

function once(video, event, signal) {
  return new Promise((resolve, reject) => {
    const abort = new AbortController();
    const options = { signal: abort.signal, once: true };
    const done = callback => value => { abort.abort(); clearTimeout(timer); callback(value); };
    const timer = setTimeout(done(reject), SEEK_TIMEOUT, new Error("The video took too long to respond."));
    video.addEventListener(event, done(resolve), options);
    video.addEventListener("error", () => done(reject)(new Error("Could not read the video frames.")), options);
    signal?.addEventListener("abort", () => done(reject)(signal.reason), options);
  });
}

// Reads small frames from a private, muted copy of the recording so the preview stays put.
export async function openFrameSampler(url, signal) {
  signal?.throwIfAborted();
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  const loaded = once(video, "loadeddata", signal);
  video.src = url;
  try {
    await loaded;
  } catch (error) {
    video.removeAttribute("src");
    throw error;
  }
  const width = ANALYSIS_WIDTH;
  const height = Math.max(2, Math.round(width * video.videoHeight / video.videoWidth));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  return {
    width,
    height,
    duration: video.duration,
    async frame(time) {
      signal?.throwIfAborted();
      const seeked = once(video, "seeked", signal);
      video.currentTime = Math.max(0, Math.min(time, video.duration - 0.05));
      await seeked;
      ctx.drawImage(video, 0, 0, width, height);
      return ctx.getImageData(0, 0, width, height).data;
    },
    close() {
      video.removeAttribute("src");
      video.load();
    },
  };
}

export async function analyzeLayout(sampler, duration, onProgress, count = 12) {
  const frames = [];
  for (let i = 0; i < count; i++) {
    frames.push(await sampler.frame(duration * (0.04 + 0.92 * i / Math.max(1, count - 1))));
    onProgress?.((i + 1) / count);
  }
  return analyzeFrames(frames, sampler.width, sampler.height);
}

// Average on-screen change across a few short frame pairs inside the clip.
export async function measureMotion(sampler, clip, analysis, pairs = 3, gap = 0.2) {
  const results = [];
  for (let i = 0; i < pairs; i++) {
    const time = clip.start + (clip.end - clip.start) * (i + 1) / (pairs + 1);
    const before = await sampler.frame(time);
    const after = await sampler.frame(time + gap);
    results.push(motionStats(before, after, sampler.width, sampler.height, analysis));
  }
  const mean = key => results.reduce((sum, result) => sum + result[key], 0) / results.length;
  return { gameplay: mean("gameplay"), facecam: results[0].facecam === null ? null : mean("facecam") };
}
