import assert from "node:assert/strict";
import test from "node:test";
import { cornerZoom, dragCaptionPosition, drawCaption, drawFrame, fitSplitCrop, framingAxis, moveCropRect, panRegion, panSplitCrop, resizeCropRect, resolveVideoDuration, splitFrame, splitPanes, splitRegionRect, zoomCropRect, zoomRegion, zoomSplitCrop } from "./media.mjs";

function render(sourceWidth, sourceHeight, clip, currentTime = 0) {
  const calls = [];
  const ctx = {
    drawImage: (_, ...args) => calls.push(["image", ...args]),
    measureText: text => ({ width: [...text].length * 40 }),
    fillRect: (...args) => calls.push(["box", ...args]),
    strokeText: (...args) => calls.push(["stroke", ...args]),
    fillText: (...args) => calls.push(["text", ...args]),
  };
  const canvas = { width: 720, height: 1280, getContext: () => ctx };
  const video = { videoWidth: sourceWidth, videoHeight: sourceHeight, readyState: 2, currentTime };
  drawFrame(canvas, video, { crop: 50, caption: "", ...clip });
  return calls;
}

test("framing moves along the cropped axis and leaves exact aspect sources alone", () => {
  assert.equal(framingAxis(1440, 1280, 720, 1280), "horizontal");
  assert.equal(framingAxis(720, 1600, 720, 1280), "vertical");
  assert.equal(framingAxis(360, 640, 720, 1280), null);
  assert.deepEqual(render(1440, 1280, { crop: 100 }), [["image", -720, 0, 1440, 1280]]);
  assert.deepEqual(render(720, 1600, { crop: 75 }), [["image", 0, -240, 720, 1600]]);
  assert.deepEqual(render(360, 640, { crop: 0 }), [["image", 0, 0, 720, 1280]]);
});

test("single crop zooms and can be dragged along both axes without exposing empty canvas", () => {
  const canvas = { width: 720, height: 1280 };
  const initial = { zoom: 200, x: 50, y: 50 };
  const single = panRegion(canvas, 360, 640, initial, 180, -320);
  assert.deepEqual(single, { zoom: 200, x: 25, y: 75 });
  assert.deepEqual(render(360, 640, { single }), [["image", -180, -960, 1440, 2560]]);
  assert.deepEqual(panRegion(canvas, 360, 640, initial, 900, -1600), { zoom: 200, x: 0, y: 100 });
  assert.deepEqual(panRegion(canvas, 360, 640, { ...initial, zoom: 100 }, 180, -320), { ...initial, zoom: 100 });
});

test("dragging the facecam uses that pane's overflow rather than the full portrait canvas", () => {
  const canvas = { width: 1080, height: 1920 };
  const { facecam: pane } = splitPanes(canvas);
  const facecam = panRegion(pane, 1080, 640, { zoom: 200, x: 50, y: 50 }, 270, -160);
  const gameplay = { zoom: 100, x: 50, y: 50 };
  const [top, bottom] = splitFrame(canvas, 1080, 640, { facecam, gameplay });
  assert.deepEqual(top.source, [135, 240, 540, 320]);
  assert.deepEqual(bottom, splitFrame(canvas, 1080, 640, { facecam: gameplay, gameplay })[1]);
});

test("wheel zoom preserves the source point under the pointer, with per-pane limits", () => {
  const pane = { width: 720, height: 1280 };
  const base = { zoom: 100, x: 50, y: 50 };
  const anchor = { x: 180, y: 960 };
  const single = zoomRegion(pane, 360, 640, base, 200, 400, anchor);
  assert.deepEqual(single, { zoom: 200, x: 25, y: 75 });
  assert.deepEqual(render(360, 640, { single }), [["image", -180, -960, 1440, 2560]]);
  assert.equal(zoomRegion(pane, 360, 640, single, 800, 400, anchor).zoom, 400);
  assert.equal(zoomRegion(pane, 360, 640, single, 50, 400, anchor).zoom, 100);
  const { facecam } = splitPanes({ width: 1080, height: 1920 });
  assert.deepEqual(
    zoomRegion(facecam, 1080, 640, base, 2000, 1600, { x: 810, y: 320 }),
    { zoom: 1600, x: 75, y: 50 },
  );
});

test("corner resize follows the outward diagonal in that pane and preserves its aspect ratio", () => {
  const canvas = { width: 1080, height: 1920 };
  const { facecam: pane } = splitPanes(canvas);
  const initial = { zoom: 200, x: 50, y: 50 };
  assert.equal(cornerZoom(pane, 200, "nw", -270, -160), 300);
  assert.equal(cornerZoom(pane, 200, "ne", 270, -160), 300);
  assert.equal(cornerZoom(pane, 200, "sw", 270, -160), 100);
  assert.equal(cornerZoom(pane, 200, "se", -270, -160), 100);
  const facecam = zoomRegion(pane, 1080, 640, initial, cornerZoom(pane, 200, "se", 270, 160), 1600, { x: 540, y: 320 });
  const gameplay = { zoom: 100, x: 50, y: 50 };
  const [top, bottom] = splitFrame(canvas, 1080, 640, { facecam, gameplay });
  assert.ok(Math.abs(top.source[2] / top.source[3] - pane.width / pane.height) < 1e-12);
  assert.deepEqual(bottom, splitFrame(canvas, 1080, 640, { facecam: initial, gameplay })[1]);
});

test("caption wraps words and keeps boxed or outlined text inside the crop", () => {
  const caption = "Watch this now\n123456789012345678 and go";
  const boxed = render(720, 1280, { caption, captionStyle: "box" });
  const outlined = render(720, 1280, { caption, captionStyle: "outline" });
  const text = boxed.filter(([type]) => type === "text");
  assert.deepEqual(text.map(([, line]) => line), ["Watch this now", "12345678901234", "5678 and go"]);
  assert.equal(outlined.filter(([type]) => type === "stroke").length, text.length);
  assert.ok(!boxed.some(([type]) => type === "stroke"));
  const [, x, y, boxWidth, boxHeight] = boxed.find(([type]) => type === "box");
  assert.ok(x > 720 * 0.08 && x + boxWidth < 720 * 0.92);
  assert.ok(y > 1280 * 0.1 && y + boxHeight < 1280 * 0.8);
});

test("draws the active timed caption in RTL without drawing manual text in gaps", () => {
  const drawn = [];
  const ctx = {
    drawImage() {},
    measureText: () => ({ width: 30 }),
    fillText: text => drawn.push([text, ctx.direction]),
    strokeText() {},
  };
  const canvas = { width: 720, height: 1280, getContext: () => ctx };
  const video = { videoWidth: 720, videoHeight: 1280, readyState: 2, currentTime: 3 };
  const clip = { caption: "Manual", captionCues: [{ start: 3, end: 4, text: "برشة ça va" }] };
  drawFrame(canvas, video, clip);
  video.currentTime = 4;
  drawFrame(canvas, video, clip);
  assert.deepEqual(drawn, [["برشة ça va", "rtl"]]);
});

test("positions captions in portrait coordinates and keeps their full bounds on-screen", () => {
  const clip = { caption: "Hello", captionStyle: "box", captionPosition: { x: 70, y: 30 } };
  assert.deepEqual(render(720, 1280, clip).find(([type]) => type === "text"), ["text", "Hello", 504, 384]);
  const timed = { ...clip, captionCues: [{ start: 1, end: 2, text: "Timed" }] };
  assert.deepEqual(render(720, 1280, timed, 1).find(([type]) => type === "text"), ["text", "Timed", 504, 384]);
  const pinned = { ...clip, caption: "Hello\nAgain", captionPosition: { x: 100, y: 0 } };
  const [, left, top, width, height] = render(720, 1280, pinned).find(([type]) => type === "box");
  assert.equal(top, 0);
  assert.equal(left + width, 720);
  assert.ok(height > 41);
});

test("dragging a wide cue past the edge does not move the shared anchor for narrower cues", () => {
  const ctx = { measureText: text => ({ width: text.length * 40 }), fillRect() {}, fillText() {} };
  const canvas = { width: 720, height: 1280, getContext: () => ctx };
  const initial = { x: 50, y: 77 };
  const wide = drawCaption(canvas, "12345678901234", "box", initial);
  const edge = dragCaptionPosition(canvas, wide, initial, 72, 0);
  const overshoot = dragCaptionPosition(canvas, wide, initial, 360, 0);
  assert.deepEqual(overshoot, edge);
  const edgeAnchor = drawCaption(canvas, "12345678901234", "box", overshoot);
  const narrow = drawCaption(canvas, "Hi", "box", overshoot);
  assert.equal(edgeAnchor.left + edgeAnchor.width, canvas.width);
  assert.equal(narrow.x, edgeAnchor.x);
  assert.equal(narrow.y, wide.y);

  const multiLine = drawCaption(canvas, "Hello\nAgain", "box", initial);
  const top = dragCaptionPosition(canvas, multiLine, initial, 0, -940);
  const pastTop = dragCaptionPosition(canvas, multiLine, initial, 0, -1500);
  assert.deepEqual(pastTop, top);
  const pinned = drawCaption(canvas, "Hello\nAgain", "box", pastTop);
  assert.equal(pinned.top, 0);
  assert.equal(drawCaption(canvas, "Hi", "box", pastTop).y, pinned.y);
});

test("nudging or dragging an already pinned cue outward never moves the shared anchor backward", () => {
  const ctx = { measureText: text => ({ width: text.length * 40 }), fillRect() {}, fillText() {} };
  const canvas = { width: 720, height: 1280, getContext: () => ctx };
  const saved = { x: 90, y: 3 };
  const text = "12345678901234\nSecond line";
  const pinned = drawCaption(canvas, text, "box", saved);
  assert.equal(pinned.left + pinned.width, canvas.width);
  assert.equal(pinned.top, 0);
  const narrow = drawCaption(canvas, "Hi", "box", saved);
  for (const [dx, dy] of [[canvas.width / 100, 0], [0, -canvas.height / 100], [360, -640]]) {
    const next = dragCaptionPosition(canvas, pinned, saved, dx, dy);
    assert.deepEqual(next, saved);
    assert.deepEqual(drawCaption(canvas, "Hi", "box", next), narrow);
  }
  const inward = dragCaptionPosition(canvas, pinned, saved, -20, 20);
  assert.ok(inward.x < saved.x && inward.y > saved.y);
});

test("Latin words on a wrapped Arabic caption line keep the paragraph's RTL direction", () => {
  const drawn = [];
  const ctx = {
    drawImage() {},
    measureText: text => ({ width: [...text].length * 40 }),
    fillText: text => drawn.push([text, ctx.direction]),
    strokeText() {},
  };
  const canvas = { width: 720, height: 1280, getContext: () => ctx };
  const video = { videoWidth: 720, videoHeight: 1280, readyState: 2 };
  drawFrame(canvas, video, { caption: "الكلام بالتونسي gaming اليوم" });
  assert.deepEqual(drawn, [["الكلام", "rtl"], ["بالتونسي", "rtl"], ["gaming اليوم", "rtl"]]);
});

const split = {
  layout: "split",
  facecam: { zoom: 300, x: 100, y: 0 },
  gameplay: { zoom: 200, x: 0, y: 100 },
};

test("split covers 1080 × 1920 with independently positioned, aspect-preserving crops", () => {
  assert.deepEqual(splitFrame({ width: 1080, height: 1920 }, 1920, 1080, split), [
    { source: [1312.5, 0, 607.5, 360], destination: [0, 0, 1080, 640] },
    { source: [0, 540, 455.625, 540], destination: [0, 640, 1080, 1280] },
  ]);
});

test("split crop edges and corners resize independently while keeping the opposite sides fixed", () => {
  const rect = { x: 0.25, y: 0.25, w: 0.5, h: 0.5 };
  assert.deepEqual(resizeCropRect(rect, "e", -0.125, 0.25), { ...rect, w: 0.375 });
  assert.deepEqual(resizeCropRect(rect, "n", 0.25, 0.125), { ...rect, y: 0.375, h: 0.375 });
  assert.deepEqual(resizeCropRect(rect, "sw", 0.25, -0.125), { x: 0.5, y: 0.25, w: 0.25, h: 0.375 });
  assert.deepEqual(resizeCropRect(rect, "nw", -1, -1), { x: 0, y: 0, w: 0.75, h: 0.75 });
  assert.deepEqual(resizeCropRect(rect, "se", -1, -1), { ...rect, w: 0.01, h: 0.01 });
  assert.deepEqual(resizeCropRect(rect, "se", 1, 1), { ...rect, w: 0.75, h: 0.75 });
  assert.deepEqual(moveCropRect(rect, 1, -1), { ...rect, x: 0.5, y: 0 });
});

test("split crop zoom preserves proportions and the anchored source point", () => {
  const rect = { x: 0.25, y: 0.25, w: 0.5, h: 0.25 };
  assert.deepEqual(zoomCropRect(rect, 2, { x: 0.75, y: 0.25 }), { x: 0.4375, y: 0.28125, w: 0.25, h: 0.125 });
  assert.deepEqual(zoomCropRect(rect, 0.25), { x: 0, y: 0.125, w: 1, h: 0.5 });
  const minimum = zoomCropRect(rect, 1000);
  assert.equal(minimum.w, 0.02);
  assert.equal(minimum.h, 0.01);
});

test("explicit split crops expand around the selection and scale with the source resolution", () => {
  const clip = {
    ...split,
    facecam: { rect: { x: 0.75, y: 0.125, w: 0.125, h: 0.0625 } },
    gameplay: { rect: { x: 0.25, y: 0.5, w: 0.375, h: 0.25 } },
  };
  const canvas = { width: 1080, height: 1920 };
  const panes = splitPanes(canvas);
  assert.deepEqual(splitRegionRect(panes.facecam, 1080, 640, { zoom: 200, x: 100, y: 0 }), {
    x: 0.5, y: 0, w: 0.5, h: 0.5,
  });
  assert.deepEqual(
    splitFrame(canvas, 2560, 1440, clip).map(({ source }) => source),
    [[1920, 225 - 320 * 640 / 1080 / 2, 320, 320 / (1080 / 640)], [640, 1440 - 960 / (1080 / 1280), 960, 960 / (1080 / 1280)]],
  );
  const rendered = render(1280, 720, clip);
  assert.deepEqual(rendered.map(([, ...args]) => args), splitFrame({ width: 720, height: 1280 }, 1280, 720, clip)
    .map(({ source, destination }) => [...source, ...destination]));
});

test("split crop expands the gameplay selection and shifts inside the source at an edge", () => {
  const canvas = { width: 1080, height: 1920 };
  const gameplay = { rect: { x: 0.25, y: 0, w: 392 / 1280, h: 326 / 720 } };
  const [, bottom] = splitFrame(canvas, 1280, 720, { ...split, gameplay });
  assert.deepEqual(bottom, {
    source: [320, 0, 392, 392 / (1080 / 1280)],
    destination: [0, 640, 1080, 1280],
  });
});

test("split preview pan follows the fitted image and immediately moves away from a clamped edge", () => {
  const { gameplay: pane } = splitPanes({ width: 1080, height: 1920 });
  const rect = { x: 444 / 1280, y: 0, w: 392 / 1280, h: 326 / 720 };
  const original = fitSplitCrop(pane, 1280, 720, rect);
  assert.equal(original.source[1], 0);
  assert.deepEqual(panSplitCrop(pane, 1280, 720, rect, 0, 60), rect);
  const panned = panSplitCrop(pane, 1280, 720, rect, 0, -60);
  const { source } = fitSplitCrop(pane, 1280, 720, panned);
  assert.ok(Math.abs(source[1] * pane.height / source[3] - 60) < 1e-9);
  assert.deepEqual({ ...panned, y: 0 }, rect);
});

test("split preview zoom keeps the source point under an off-center pointer", () => {
  const { gameplay: pane } = splitPanes({ width: 1080, height: 1920 });
  const rect = { x: 444 / 1280, y: 197 / 720, w: 392 / 1280, h: 326 / 720 };
  const anchor = { x: 400, y: 410 };
  const sourcePoint = selection => {
    const { source: [x, y, w, h] } = fitSplitCrop(pane, 1280, 720, selection);
    return [x + anchor.x * w / pane.width, y + anchor.y * h / pane.height];
  };
  const zoomed = zoomSplitCrop(pane, 1280, 720, rect, 1.25, anchor);
  assert.equal(zoomed.w, rect.w / 1.25);
  assert.equal(zoomed.h, rect.h / 1.25);
  const point = sourcePoint(rect);
  sourcePoint(zoomed).forEach((value, i) => assert.ok(Math.abs(value - point[i]) < 1e-9));
});

test("split preview fills the background only when the source is too small to expand", () => {
  const gameplay = { rect: { x: 0, y: 0.25, w: 1, h: 0.5 } };
  const [, fill, image] = render(640, 360, { ...split, gameplay });
  assert.deepEqual(fill, ["box", 0, 427, 720, 853]);
  assert.deepEqual(image, ["image", 0, 0, 640, 360, 0, 651, 720, 405]);
});

test("portrait source can frame opposite edges without gaps in split preview", () => {
  const calls = render(720, 1280, {
    layout: "split",
    facecam: { zoom: 100, x: 100, y: 0 },
    gameplay: { zoom: 100, x: 0, y: 100 },
    caption: "One clip",
  });
  assert.deepEqual(calls.slice(0, 3).map(([type, ...args]) => type === "image" ? [type, ...args.map(Math.round)] : [type]), [
    ["image", 0, 0, 720, 427, 0, 0, 720, 427],
    ["image", 0, 427, 720, 853, 0, 427, 720, 853],
    ["stroke"],
  ]);
  assert.equal(calls.at(-1)[1], "One clip");
});

test("excessive line breaks reflow rather than placing captions above the video", () => {
  const calls = render(720, 1280, { caption: Array(60).fill("A").join("\n") });
  const text = calls.filter(([type]) => type === "text");
  assert.equal(text.map(([, line]) => line).join(" "), Array(60).fill("A").join(" "));
  assert.ok(text.every(([, , , y]) => y >= 1280 * 0.1));
});

test("an overlong generated cue fits entirely inside the frame without dropping text", () => {
  const caption = Array.from({ length: 40 }, (_, index) => `caption-${index}`).join(" ");
  const calls = render(720, 1280, {
    captionCues: [{ start: 0, end: 2, text: caption }],
    captionStyle: "box",
  }, 1);
  const text = calls.filter(([type]) => type === "text");
  assert.equal(text.map(([, line]) => line).join(" "), caption);
  const [, , top, , height] = calls.find(([type]) => type === "box");
  assert.ok(top >= 1280 * 0.1 && top + height <= 1280 * 0.8);
});

test("duration recovery seeks past the end, then restores the original position", async () => {
  const video = Object.assign(new EventTarget(), { duration: Infinity, currentTime: 0, seeking: true });
  const duration = resolveVideoDuration(video);
  assert.ok(video.currentTime > 0);
  video.duration = 42;
  video.dispatchEvent(new Event("seeked"));
  assert.equal(await duration, 42);
  assert.equal(video.currentTime, 0);
});
