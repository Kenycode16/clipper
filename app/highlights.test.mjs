import assert from "node:assert/strict";
import test from "node:test";
import { audioLevels, createLevelMeter, findMoments } from "./highlights.mjs";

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
  assert.deepEqual(findMoments(levels, 100, 20, 2).map(({ start, end }) => ({ start, end })), [{ start: 80, end: 100 }, { start: 0, end: 20 }]);
});

test("short recordings get one full-length clip and silence gets no clip", () => {
  const [clip] = findMoments([{ time: 1, rms: 0.5 }], 5, 15);
  assert.deepEqual({ start: clip.start, end: clip.end }, { start: 0, end: 5 });
  assert.deepEqual(findMoments([{ time: 1, rms: 0 }], 60, 15), []);
});

test("incremental windows preserve stereo energy, late timestamps and gaps", () => {
  const meter = createLevelMeter();
  meter.add(-0.25, 4, 2, 2, [9, 9, 1, -1]);
  meter.add(0.25, 4, 2, 2, [1, -1, 0, 0]);
  meter.add(3599.5, 4, 2, 1, [0.5, -0.5]);
  assert.deepEqual(meter.levels(), [
    { time: 0.25, rms: 1 }, { time: 0.625, rms: 0 }, { time: 3599.625, rms: 0.5 }
  ]);
});

test("incremental energy keeps sample order across packet boundaries", () => {
  const meter = createLevelMeter();
  meter.add(0, 16, 1, 1, Float32Array.of(1));
  meter.add(1 / 16, 16, 1, 7, new Float32Array(7).fill(2 ** -27));
  assert.deepEqual(meter.levels(), [{ time: 0.25, rms: Math.sqrt(1 / 8) }]);
});

test("ranks sustained reactions above steady loud gameplay and short transients", () => {
  const levels = Array.from({ length: 480 }, (_, index) => {
    const time = index / 2 + 0.25;
    const background = time < 80 ? 0.45 : 0.05;
    const reaction = time >= 175 && time < 177;
    const transient = time === 140.25;
    return { time, rms: reaction ? 0.4 : transient ? 0.7 : background };
  });
  const [best] = findMoments(levels, 240, 15);
  assert.ok(best.start <= 175 && best.end >= 177);
  assert.deepEqual(findMoments(levels.slice(0, 100), 50, 15), []);
});
