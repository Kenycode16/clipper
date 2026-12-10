import assert from "node:assert/strict";
import test from "node:test";
import { findMoments } from "./highlights.mjs";
import { audioFeatures, momentScore, rankMoments, visualFeatures } from "./moments.mjs";

const levels = Array.from({ length: 480 }, (_, index) => {
  const time = index / 2 + 0.25;
  return { time, rms: time >= 175 && time < 181 ? 0.4 : time >= 60 && time < 61 ? 0.15 : 0.05 };
});

test("audio features grade loudness gain and how long it lasts", () => {
  const [big, small] = findMoments(levels, 240, 15, 2);
  const loud = audioFeatures(levels, big);
  const quiet = audioFeatures(levels, small);
  assert.ok(loud.gainDb > 10 && loud.spike > 0.9 && loud.sustain === 1);
  assert.ok(quiet.spike < loud.spike && quiet.sustain < loud.sustain);
});

test("scores stay within 0–100, explain themselves and fall back to audio only", () => {
  const full = momentScore({ gainDb: 14, spike: 1, sustain: 1, ...visualFeatures({ gameplay: 30, facecam: 20 }) });
  assert.deepEqual(full, { score: 100, reasons: ["Loud spike +14 dB", "Sustained hype", "Fast action", "Facecam reaction"] });
  assert.equal(momentScore({ gainDb: 6, spike: 0.5, sustain: 0 }).score, 38);
  assert.deepEqual(momentScore({ gainDb: 1, spike: 0.1, sustain: 0, ...visualFeatures({ gameplay: 0, facecam: null }) }),
    { score: 6, reasons: [] });
});

test("gaps between sampled audio windows don't count as loud time", () => {
  const levels = [
    { time: 0.25, rms: 0.4 }, { time: 0.75, rms: 0.4 },
    { time: 20.25, rms: 0.4 }, { time: 20.75, rms: 0.4 },
  ];
  assert.equal(audioFeatures(levels, { start: 0, end: 21, sustained: 0.4, background: 0.1 }).sustain, 1 / 3);
});

test("ranking orders by score and keeps scan order on ties", () => {
  const moments = [{ id: "a", score: 40 }, { id: "b", score: 90 }, { id: "c", score: 40 }];
  assert.deepEqual(rankMoments(moments, 2).map(({ id }) => id), ["b", "a"]);
});
