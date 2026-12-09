import { audioLevels } from "./highlights.mjs";

function scanInWorker(file, duration, onProgress, signal) {
  return new Promise((resolve, reject) => {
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
    worker.postMessage({ file, duration });
  });
}

export async function scanAudio(file, duration, onProgress, signal) {
  try {
    return await scanInWorker(file, duration, onProgress, signal);
  } catch (error) {
    signal.throwIfAborted();
    if (file.size > 256 * 1024 ** 2 || duration > 30 * 60) throw error;
    onProgress(null);
    const contents = await file.arrayBuffer();
    signal.throwIfAborted();
    const audio = new OfflineAudioContext(1, 1, 16000);
    const decoded = await audio.decodeAudioData(contents);
    signal.throwIfAborted();
    return audioLevels(decoded);
  }
}
