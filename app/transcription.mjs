import { readPreferredAudioTrack } from "./audio-track.mjs";

const sampleRate = 16000;

export function pcmWav(samples) {
  const bytes = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(bytes);
  for (const [offset, tag] of [[0, "RIFF"], [8, "WAVE"], [12, "fmt "], [36, "data"]]) {
    for (let i = 0; i < tag.length; i++) view.setUint8(offset + i, tag.charCodeAt(i));
  }
  view.setUint32(4, bytes.byteLength - 8, true);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const value = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, Math.round(value * (value < 0 ? 32768 : 32767)), true);
  }
  return new Blob([bytes], { type: "audio/wav" });
}

export async function extractClipAudio(file, { start, end }, signal) {
  const { ALL_FORMATS, BlobSource, Input } =
    await import("./vendor/mediabunny/mediabunny.min.mjs");
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(file) });
  try {
    return await extractInputAudio(input, { start, end }, signal);
  } finally {
    input.dispose();
  }
}

export async function extractInputAudio(input, { start, end }, signal) {
  const { AudioSampleSink } = await import("./vendor/mediabunny/mediabunny.min.mjs");
  signal?.throwIfAborted();
  const track = await readPreferredAudioTrack(input);
  if (!track) throw new Error("This recording has no audio track.");
  if (!await track.canDecode()) throw new Error("This browser cannot decode this recording’s audio.");
  const rate = await track.getSampleRate();
  const context = new OfflineAudioContext(1, Math.max(1, Math.round((end - start) * sampleRate)), sampleRate);
  const buffer = context.createBuffer(1, Math.ceil((end - start) * rate), rate);
  const mono = buffer.getChannelData(0);
  let hasAudio = false;
  for await (const sample of new AudioSampleSink(track).samples(start, end)) {
    try {
      signal?.throwIfAborted();
      const offset = Math.round((sample.timestamp - start) * rate);
      const from = Math.max(0, -offset);
      const count = Math.min(sample.numberOfFrames - from, mono.length - offset - from);
      if (count <= 0) continue;
      if (sample.sampleRate !== rate) throw new Error("This recording’s audio sample rate changed.");
      const channelData = new Float32Array(count);
      for (let channel = 0; channel < sample.numberOfChannels; channel++) {
        sample.copyTo(channelData, { planeIndex: channel, frameOffset: from, frameCount: count, format: "f32-planar" });
        for (let i = 0; i < count; i++) mono[offset + from + i] += channelData[i] / sample.numberOfChannels;
      }
      hasAudio = true;
    } finally {
      sample.close();
    }
  }
  if (!hasAudio) throw new Error("There is no audio in this clip.");
  signal?.throwIfAborted();
  const source = context.createBufferSource();
  source.buffer = buffer;
  source.connect(context.destination);
  source.start();
  return pcmWav((await context.startRendering()).getChannelData(0));
}

async function captionRequest(api, token, path, init, fetcher) {
  let response;
  try {
    response = await fetcher(`${api}/v1/transcribe${path}`, {
      credentials: "omit", redirect: "error", ...init,
      headers: { Authorization: `Bearer ${token}`, ...init?.headers },
    });
  } catch {
    throw new Error("Couldn’t reach the caption server.");
  }
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const message = response.status === 404 ? "This server does not offer auto-captions." : data?.error;
    const error = new Error(message || `The caption server returned an error (${response.status}).`);
    error.status = response.status;
    throw error;
  }
  return data;
}

export async function fetchCaptionCatalog(api, token, { fetcher = fetch } = {}) {
  const data = await captionRequest(api, token, "/languages", undefined, fetcher);
  if (typeof data?.available !== "boolean" || !Number.isFinite(data.max_seconds) || data.max_seconds <= 0 ||
      !Array.isArray(data.languages) || !data.languages.some(entry => entry?.code === "auto") ||
      data.languages.some(entry => typeof entry?.code !== "string" || typeof entry?.label !== "string")) {
    throw new Error("The caption server returned an invalid language list.");
  }
  return data;
}

export async function requestCaptions(api, token, audio, language, { fetcher = fetch, signal } = {}) {
  const query = new URLSearchParams({ language });
  const data = await captionRequest(api, token, `?${query}`, {
    method: "POST", headers: { "Content-Type": "audio/wav" }, body: audio, signal,
  }, fetcher);
  if (!Array.isArray(data?.segments)) throw new Error("The caption server returned an invalid transcript.");
  return data;
}
