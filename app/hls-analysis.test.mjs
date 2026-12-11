import assert from "node:assert/strict";
import test from "node:test";
import { hlsAudioWindows, scanHlsAudio } from "./hls-analysis.mjs";

test("HLS sampling prioritizes chat and caps total audio reads to eight non-overlapping windows", () => {
  const spikes = Array.from({ length: 12 }, (_, i) => ({ time: 100 + i * 35, strength: i / 12 }));
  const windows = hlsAudioWindows(spikes, 1200);
  assert.equal(windows.length, 8);
  for (const { time } of spikes.slice(-6)) assert.ok(windows.some(({ start, end }) => start <= time && time < end));
  for (const [i, { start, end }] of windows.entries()) {
    assert.equal(end - start, 20);
    assert.ok(i === 0 || start >= windows[i - 1].end);
  }
});

test("HLS sampling still covers audio without replay and stays within short VODs", () => {
  assert.equal(hlsAudioWindows([], 3600).length, 4);
  assert.deepEqual(hlsAudioWindows([{ time: 3, strength: 1 }], 12), [{ start: 0, end: 12 }]);
  assert.deepEqual(hlsAudioWindows([], Infinity), []);
});

const source = { playlistUrl: "https://example.test/vod.m3u8" };
const windows = [10, 20, 30].map(start => ({ start, end: start + 1 }));

function* audioSamples(timestamp) {
  yield {
    timestamp, numberOfFrames: 2, numberOfChannels: 1, sampleRate: 4,
    copyTo(buffer) { buffer.fill(0.5); },
    close() {},
  };
}

function audioFixture(samples = audioSamples, onDispose) {
  const events = [];
  let nextId = 0;
  class Input {
    constructor() {
      this.id = ++nextId;
      events.push(["open", this.id]);
    }
    async getPrimaryAudioTrack() {
      return { inputId: this.id, canDecode: async () => true };
    }
    dispose() {
      events.push(["dispose", this.id]);
      onDispose?.();
    }
  }
  class AudioSampleSink {
    constructor(track) { this.track = track; }
    async *samples(start, end) {
      events.push(["scan", this.track.inputId, start, end]);
      yield* samples(start, end);
    }
  }
  return { events, loadMedia: async () => ({ Input, UrlSource: class {}, AudioSampleSink }) };
}

test("HLS audio scanning reuses one input across windows and disposes it once", async () => {
  const { events, loadMedia } = audioFixture();
  const progress = [];
  const levels = await scanHlsAudio(source, windows, percent => progress.push(percent), undefined, loadMedia);

  assert.deepEqual(levels, [10.25, 20.25, 30.25].map(time => ({ time, rms: 0.5 })));
  assert.deepEqual(events, [["open", 1], ["scan", 1, 10, 11], ["scan", 1, 20, 21], ["scan", 1, 30, 31], ["dispose", 1]]);
  assert.deepEqual(progress, [33, 67, 100]);
});

test("HLS audio scanning does not open an input with no windows", async () => {
  const { events, loadMedia } = audioFixture();
  assert.deepEqual(await scanHlsAudio(source, [], undefined, undefined, loadMedia), []);
  assert.deepEqual(events, []);
});

test("HLS audio scanning reopens after a window fails without losing earlier levels", async () => {
  const { events, loadMedia } = audioFixture(function* (start) {
    if (start === 20) throw new Error("Unreadable segment");
    yield* audioSamples(start);
  });
  const levels = await scanHlsAudio(source, windows, undefined, undefined, loadMedia);

  assert.deepEqual(levels, [10.25, 30.25].map(time => ({ time, rms: 0.5 })));
  assert.deepEqual(events, [
    ["open", 1], ["scan", 1, 10, 11], ["scan", 1, 20, 21], ["dispose", 1], ["open", 2], ["scan", 2, 30, 31], ["dispose", 2],
  ]);
});

test("aborting HLS audio scanning disposes the active input once and stops scanning", { timeout: 1000 }, async () => {
  const controller = new AbortController();
  const reason = new DOMException("Scan canceled", "AbortError");
  let start, dispose;
  const started = new Promise(resolve => { start = resolve; });
  const disposed = new Promise(resolve => { dispose = resolve; });
  const { events, loadMedia } = audioFixture(async function* () {
    start();
    await disposed;
  }, dispose);

  const result = scanHlsAudio(source, windows, undefined, controller.signal, loadMedia);
  await started;
  controller.abort(reason);

  await assert.rejects(result, error => error === reason);
  assert.deepEqual(events, [["open", 1], ["scan", 1, 10, 11], ["dispose", 1]]);
});
