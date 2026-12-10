import { audioLevels } from "./highlights.mjs";

export function canScanInMemory(bytes, seconds) {
  return bytes <= 256 * 1024 ** 2 && seconds <= 30 * 60;
}

function scanInWorker(file, duration, onProgress, signal, range) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const worker = new Worker(new URL("./scan-worker.mjs", import.meta.url), { type: "module" });
    const abort = () => finish(reject, signal.reason);
    function finish(callback, value) {
      signal.removeEventListener("abort", abort);
      worker.terminate();
      callback(value);
    }
    signal.addEventListener("abort", abort, { once: true });
    worker.onerror = () => finish(reject, new Error("Could not start audio scanner."));
    worker.onmessage = ({ data: { percent, levels, unsupported } }) => {
      if (unsupported) finish(reject, new Error("Could not decode the audio track."));
      else if (levels) finish(resolve, levels);
      else onProgress(percent);
    };
    try {
      worker.postMessage({ file, duration, range });
    } catch (error) {
      finish(reject, error);
    }
  });
}

async function scanInSegments(file, duration, onProgress, signal, count) {
  const group = new AbortController();
  const runSignal = AbortSignal.any([group.signal, signal]);
  const progress = Array(count).fill(0);
  try {
    const levels = await Promise.all(progress.map((_, i) => {
      const start = Math.floor(duration * i / count);
      const end = i + 1 === count ? Infinity : Math.floor(duration * (i + 1) / count);
      return scanInWorker(file, duration, percent => {
        progress[i] = percent;
        onProgress(Math.floor(progress.reduce((sum, current) => sum + current) / count));
      }, runSignal, { start, end }).then(result => {
        progress[i] = 100;
        return result;
      });
    }));
    return levels.flat();
  } finally {
    group.abort();
  }
}

async function waitForAbortable(operation, signal) {
  signal.throwIfAborted();
  let abort;
  const canceled = new Promise((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    const result = await Promise.race([canceled, Promise.resolve().then(operation)]);
    signal.throwIfAborted();
    return result;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export async function scanAudio(file, duration, onProgress, signal) {
  signal.throwIfAborted();
  const count = Math.min(4, globalThis.navigator?.hardwareConcurrency ?? 1);
  if (count >= 2 && duration >= 60 && Number.isFinite(duration) && file.type === "video/mp4") {
    try {
      return await scanInSegments(file, duration, onProgress, signal, count);
    } catch {
      signal.throwIfAborted();
      onProgress(0);
    }
  }
  try {
    return await scanInWorker(file, duration, onProgress, signal);
  } catch (error) {
    signal.throwIfAborted();
    if (!canScanInMemory(file.size, duration)) throw error;
    onProgress(null);
    const contents = await waitForAbortable(() => file.arrayBuffer(), signal);
    const audio = new OfflineAudioContext(1, 1, 16000);
    const decoded = await waitForAbortable(() => audio.decodeAudioData(contents), signal);
    return audioLevels(decoded);
  }
}
