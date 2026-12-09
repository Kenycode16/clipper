import assert from "node:assert/strict";
import test from "node:test";
import { audioLevels, canScanRecording, findHighlights } from "./highlights.mjs";

test("automatic scanning allows recordings up to both limits", () => {
  const maxBytes = 256 * 1024 ** 2;
  assert.equal(canScanRecording(maxBytes, 1800), true);
  assert.equal(canScanRecording(maxBytes + 1, 1), false);
  assert.equal(canScanRecording(1, 1800.01), false);
});

test("measures energy across channels without canceling opposite waveforms", () => {
  const buffer = {
    length: 5, sampleRate: 4, numberOfChannels: 2,
    getChannelData: i => [[1, -1, 0, 0, 0.5], [-1, 1, 0, 0, -0.5]][i]
  };
  assert.deepEqual(audioLevels(buffer), [
    { time: 0.25, rms: 1 }, { time: 0.75, rms: 0 }, { time: 1.125, rms: 0.5 }
  ]);
});

test("prioritizes louder clips, rejecting overlap and keeping clips inside the recording", () => {
  const levels = [
    { time: 60, rms: 0.2 }, { time: 2, rms: 0.8 }, { time: 98, rms: 0.9 }, { time: 95, rms: 0.85 }
  ];
  assert.deepEqual(findHighlights(levels, 100, 20, 2), [{ start: 80, end: 100 }, { start: 0, end: 20 }]);
});

test("short recordings get one full-length clip and silence gets no clip", () => {
  assert.deepEqual(findHighlights([{ time: 1, rms: 0.5 }], 5, 15), [{ start: 0, end: 5 }]);
  assert.deepEqual(findHighlights([{ time: 1, rms: 0 }], 60, 15), []);
});
