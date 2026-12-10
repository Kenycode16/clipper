import assert from "node:assert/strict";
import test from "node:test";
import { analyzeFrames, autoFraming, bestWindow, describeCorner, fitRegion, motionStats } from "./vision.mjs";
import { splitFrame, splitPanes } from "./media.mjs";

const W = 256, H = 144;

function random(seed) {
  return () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
}

function frame(index, { cam, hud, bars = 0, action = [0, W], tone = [210, 150, 120] } = {}) {
  const rand = random(index + 1);
  const pixels = new Uint8ClampedArray(W * H * 4);
  const blocks = Array.from({ length: (W / 8 + 1) * (H / 8 + 1) }, () => [rand() * 200, rand() * 200, rand() * 200]);
  const ox = Math.floor(rand() * 8), oy = Math.floor(rand() * 8);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const p = (y * W + x) * 4;
      let color = x >= action[0] && x < action[1] ? blocks[((y + oy) >> 3) * (W / 8 + 1) + ((x + ox) >> 3)] : [60, 70, 80];
      if (y < bars || y >= H - bars) color = [0, 0, 0];
      if (hud && x >= hud.x && x < hud.x + hud.width && y >= hud.y && y < hud.y + hud.height) {
        const border = x < hud.x + 3 || x >= hud.x + hud.width - 3 || y < hud.y + 3 || y >= hud.y + hud.height - 3;
        color = border ? [255, 255, 255] : [20, 20, 30];
      }
      if (cam && x >= cam.x && x < cam.x + cam.width && y >= cam.y && y < cam.y + cam.height) {
        const border = x < cam.x + 2 || x >= cam.x + cam.width - 2 || y < cam.y + 2 || y >= cam.y + cam.height - 2;
        const head = Math.hypot(x - (cam.x + cam.width / 2 + (index % 5) * 2 - 4), y - (cam.y + cam.height / 2)) < cam.height / 3;
        color = border ? [250, 250, 250] : head ? tone : [40 + index * 3, 40, 50];
      }
      pixels.set([...color, 255], p);
    }
  }
  return pixels;
}

const frames = options => Array.from({ length: 10 }, (_, i) => frame(i, options));

test("finds a bordered facecam overlay over changing gameplay", () => {
  const cam = { x: 186, y: 8, width: 62, height: 46 };
  const analysis = analyzeFrames(frames({ cam }), W, H);
  assert.equal(analysis.facecam.method, "border");
  assert.ok(analysis.facecam.confidence >= 0.6);
  const { rect } = analysis.facecam;
  assert.ok(Math.abs(rect.x * W - cam.x) <= 3 && Math.abs(rect.y * H - cam.y) <= 3);
  assert.ok(Math.abs(rect.width * W - cam.width) <= 6 && Math.abs(rect.height * H - cam.height) <= 6);
  assert.ok(rect.x * W >= cam.x && (rect.x + rect.width) * W <= cam.x + cam.width);
  assert.equal(describeCorner(rect), "top-right");
});

test("finds a facecam in the bottom-left and ignores letterbox bars", () => {
  const cam = { x: 6, y: 80, width: 70, height: 50 };
  const analysis = analyzeFrames(frames({ cam, bars: 10 }), W, H);
  assert.ok(Math.abs(analysis.bounds.y * H - 10) <= 1 && Math.abs(analysis.bounds.height * H - 124) <= 1);
  assert.equal(describeCorner(analysis.facecam.rect), "bottom-left");
});

test("skips a static bordered HUD panel and finds the live facecam", () => {
  const hud = { x: 200, y: 6, width: 44, height: 34 };
  const cam = { x: 8, y: 86, width: 62, height: 46 };
  const { facecam } = analyzeFrames(frames({ cam, hud }), W, H);
  assert.equal(facecam.method, "border");
  assert.equal(describeCorner(facecam.rect), "bottom-left");
});

test("finds a bordered facecam with a darker skin tone", () => {
  const cam = { x: 8, y: 80, width: 64, height: 56 };
  const { facecam } = analyzeFrames(frames({ cam, tone: [80, 50, 35] }), W, H);
  assert.equal(facecam?.method, "border");
  assert.ok(facecam.confidence >= 0.6);
});

test("ignores a bordered box with changing content but no person", () => {
  const hud = { x: 168, y: 92, width: 50, height: 22 };
  const counter = Array.from({ length: 10 }, (_, i) => {
    const pixels = frame(i, { hud });
    for (let y = hud.y + 6; y < hud.y + hud.height - 6; y++) {
      for (let x = hud.x + 6 + i * 3; x < hud.x + 14 + i * 3; x++) pixels.set([240, 240, 240, 255], (y * W + x) * 4);
    }
    return pixels;
  });
  assert.equal(analyzeFrames(counter, W, H).facecam, null);
});

test("finds a facecam that has a bordered nameplate inside it", () => {
  const cam = { x: 8, y: 70, width: 72, height: 66 };
  const hud = { x: 14, y: 118, width: 60, height: 14 };
  const plated = Array.from({ length: 10 }, (_, i) => {
    const pixels = frame(i, { cam });
    for (let y = hud.y; y < hud.y + hud.height; y++) {
      for (let x = hud.x; x < hud.x + hud.width; x++) {
        const border = x < hud.x + 2 || x >= hud.x + hud.width - 2 || y < hud.y + 2 || y >= hud.y + hud.height - 2;
        pixels.set(border ? [255, 255, 255, 255] : [20, 20, 30, 255], (y * W + x) * 4);
      }
    }
    return pixels;
  });
  const { facecam } = analyzeFrames(plated, W, H);
  assert.equal(facecam?.method, "border");
  assert.ok(facecam.rect.height * H > 50, "the whole camera, not the nameplate");
});

test("fitRegion keeps a small facecam crop inside the camera", () => {
  const pane = { width: 1080, height: 640 };
  const rect = { x: 1700, y: 40, width: 150, height: 110 };
  const region = fitRegion(rect, 1920, 1080, pane);
  const [{ source: [sx, sy, sw, sh] }] = splitFrame({ width: 1080, height: 1920 }, 1920, 1080,
    { facecam: region, gameplay: { zoom: 100, x: 50, y: 50 } });
  assert.ok(sx >= rect.x - 1 && sx + sw <= rect.x + rect.width + 1);
  assert.ok(sy >= rect.y - 1 && sy + sh <= rect.y + rect.height + 1);
});

test("reports no facecam for plain gameplay", () => {
  assert.equal(analyzeFrames(frames(), W, H).facecam, null);
});

test("split framing crops inside the facecam and follows gameplay action", () => {
  const cam = { x: 186, y: 8, width: 62, height: 46 };
  const analysis = analyzeFrames(frames({ cam, action: [0, 110] }), W, H);
  const canvas = { width: 1080, height: 1920 };
  const framing = autoFraming(analysis, 1920, 1080, splitPanes(canvas), canvas, 0.5);
  assert.equal(framing.layout, "split");
  const [face, game] = splitFrame(canvas, 1920, 1080, framing);
  const [sx, sy, sw, sh] = face.source;
  assert.ok(sx >= cam.x / W * 1920 && sx + sw <= (cam.x + cam.width) / W * 1920 + 1);
  assert.ok(sy >= cam.y / H * 1080 && sy + sh <= (cam.y + cam.height) / H * 1080 + 1);
  assert.ok(sw > 0.6 * cam.width / W * 1920 || sh > 0.6 * cam.height / H * 1080);
  assert.ok(game.source[0] + game.source[2] / 2 < 960, "gameplay crop moves toward the action");
  const single = autoFraming(analyzeFrames(frames({ action: [150, 256] }), W, H), 1920, 1080, splitPanes(canvas), canvas, 0.5);
  assert.deepEqual(single.layout, "single");
  assert.ok(single.crop > 50);
});

test("split gameplay pane keeps the facecam out of frame when there is room", () => {
  const cam = { x: 6, y: 92, width: 54, height: 44 };
  const analysis = analyzeFrames(frames({ cam, action: [0, 120] }), W, H);
  const canvas = { width: 1080, height: 1920 };
  const framing = autoFraming(analysis, 1920, 1080, splitPanes(canvas), canvas, 0.5);
  assert.equal(framing.layout, "split");
  const [, game] = splitFrame(canvas, 1920, 1080, framing);
  assert.ok(game.source[0] >= (cam.x + cam.width) / W * 1920 - 1, "gameplay crop starts right of the facecam");
});

test("fitRegion zooms past letterbox bars and keeps zoom on the slider", () => {
  const pane = { width: 1080, height: 1280 };
  const region = fitRegion({ x: 0, y: 140, width: 1920, height: 800 }, 1920, 1080, pane);
  assert.equal(region.zoom % 5, 0);
  const [{ source }] = splitFrame({ width: 1080, height: 1920 }, 1920, 1080,
    { facecam: region, gameplay: region }).slice(1);
  assert.ok(source[1] >= 139.9 && source[1] + source[3] <= 940.1);
});

test("bestWindow prefers the busiest span and the center on ties", () => {
  assert.equal(bestWindow([0, 0, 5, 5, 0, 0], 0, 6, 2), 2);
  assert.equal(bestWindow([0, 0, 0, 0, 0, 0], 0, 6, 2), 2);
  assert.equal(bestWindow([1, 1], 0, 2, 4), -1);
});

test("motion separates gameplay change from facecam change", () => {
  const a = new Uint8ClampedArray(4 * 4 * 4);
  const b = a.slice();
  for (let i = 0; i < 16; i++) b.set(i % 4 >= 2 && i < 8 ? [100, 100, 100, 255] : [10, 10, 10, 255], i * 4);
  const analysis = { bounds: { x: 0, y: 0, width: 1, height: 1 }, facecam: { rect: { x: 0.5, y: 0, width: 0.5, height: 0.5 } } };
  const { gameplay, facecam } = motionStats(a, b, 4, 4, analysis);
  assert.ok(Math.abs(facecam - 100) < 1 && Math.abs(gameplay - 10) < 1);
  assert.equal(motionStats(a, b, 4, 4, null).facecam, null);
});
