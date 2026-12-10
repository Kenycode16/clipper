import assert from "node:assert/strict";
import test from "node:test";
import { hlsAudioWindows } from "./hls-analysis.mjs";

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
