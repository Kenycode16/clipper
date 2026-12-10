import assert from "node:assert/strict";
import test from "node:test";
import { createLevelMeter } from "./highlights.mjs";
import { AAC_PACKET_FRAMES, isContinuousAacClock, segmentBounds, segmentFrames } from "./scan-segment.mjs";

test("AAC overlap drops the preroll and preserves RMS across a packet cut", () => {
  const rate = 48000;
  const origin = -AAC_PACKET_FRAMES;
  const left = segmentBounds({ start: 0, end: 2 }, rate, origin);
  const right = segmentBounds({ start: 2, end: Infinity }, rate, origin);
  assert.equal(right.packet, 47);
  assert.deepEqual(segmentFrames(95 * 1024 + origin, right.startFrame, right.endFrame), [0, 1024]);
  assert.deepEqual(segmentFrames(94 * 1024 + origin, right.startFrame, right.endFrame), [768, 1024]);

  const full = createLevelMeter();
  const meters = [createLevelMeter(), createLevelMeter()];
  for (let packet = 0; packet < 110; packet++) {
    const frame = origin + packet * AAC_PACKET_FRAMES;
    const pcm = Float32Array.from({ length: AAC_PACKET_FRAMES * 2 }, (_, i) => (i + packet) % 17 / 16);
    full.add(frame / rate, rate, 2, AAC_PACKET_FRAMES, pcm);
    for (const [i, bounds] of [left, right].entries()) {
      if (packet < bounds.packet) continue;
      const [from, to] = segmentFrames(frame, bounds.startFrame, bounds.endFrame);
      if (from < to) meters[i].add(frame / rate, rate, 2, to, pcm, from);
    }
  }
  assert.deepEqual(meters.flatMap(meter => meter.levels()), full.levels());
});

test("AAC clock validation accepts small mux drift but rejects timeline gaps", () => {
  const first = { startIndex: 0, startDecodeTimestamp: 0, count: 100, delta: 1024 };
  const second = { startIndex: 100, startDecodeTimestamp: 102401, count: 50, delta: 1024 };
  assert.equal(isContinuousAacClock([first, second]), true);
  assert.equal(isContinuousAacClock([first, { ...second, startDecodeTimestamp: 104448 }]), false);
  assert.equal(isContinuousAacClock([first, { ...second, delta: 1048 }]), false);
});
