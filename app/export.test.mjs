import assert from "node:assert/strict";
import test from "node:test";
import { readPreferredAudioTrack } from "./audio-track.mjs";
import { captionManifest, captionTimeline, encodeArgs, exportClip, primaryAudioIndex } from "./export.mjs";
import { toI420 } from "./video-pixels.mjs";

const clip = { start: 2.5, end: 8, crop: 75 };
const option = (args, key) => args[args.indexOf(key) + 1];
const mappings = args => args.flatMap((arg, index) => arg === "-map" ? [args[index + 1]] : []);

test("converts RGBA to limited-range I420 with averaged 2 × 2 chroma", () => {
  const black = [0, 0, 0, 255];
  const white = [255, 255, 255, 255];
  const blue = [0, 0, 255, 255];
  const planes = new Uint8Array(6);
  toI420(Uint8Array.from([...black, ...white, ...blue, ...blue]), 2, 2, planes);
  assert.deepEqual([...planes], [16, 235, 32, 32, 184, 123]);
});

test("converts all I420 planes from an offset canvas byte view", () => {
  const red = [255, 0, 0, 1], green = [0, 255, 0, 2];
  const blue = [0, 0, 255, 3], white = [255, 255, 255, 4];
  const top = [...red, ...red, ...green, ...green];
  const bottom = [...blue, ...blue, ...white, ...white];
  const rgba = Uint8ClampedArray.from([0, ...top, ...top, ...bottom, ...bottom]).subarray(1);
  const planes = new Uint8Array(24);
  toI420(rgba, 4, 4, planes);
  assert.deepEqual([...planes], [
    63, 63, 172, 172, 63, 63, 172, 172,
    32, 32, 235, 235, 32, 32, 235, 235,
    102, 41, 241, 128, 240, 26, 118, 128,
  ]);
});

test("exports a trimmed vertical H.264/AAC MP4 with faststart", () => {
  const args = encodeArgs(clip, false, 1);
  assert.deepEqual(args.slice(0, 7), ["-copyts", "-start_at_zero", "-ss", "2.5", "-noaccurate_seek", "-i", "/input/source"]);
  assert.equal(option(args, "-t"), "5.5");
  assert.match(option(args, "-vf"), /crop=min\(iw\\,ih\*9\/\(16\*sar\)\):min\(ih\\,iw\*sar\*16\/9\)/);
  assert.match(option(args, "-vf"), /if\(gt\(dar\\,9\/16\)\\,\(iw-ow\)\*0\.75/);
  assert.match(option(args, "-vf"), /if\(lt\(dar\\,9\/16\)\\,\(ih-oh\)\*0\.75/);
  assert.match(option(args, "-vf"), /^fps=30,trim=start=2\.5,setpts=PTS-STARTPTS,/);
  assert.match(option(encodeArgs(clip, false, 1, false, 60), "-vf"), /^fps=60,trim=start=2\.5,/);
  assert.match(option(args, "-vf"), /scale=1080:1920,setsar=1$/);
  assert.equal(option(args, "-af"), "atrim=start=2.5,asetpts=PTS-2.5/TB,apad");
  assert.deepEqual(mappings(args), ["0:v:0", "0:1"]);
  for (const [key, expected] of Object.entries({
    "-c:v": "libx264", "-pix_fmt": "yuv420p", "-c:a": "aac", "-profile:a": "aac_low",
    "-ar": "48000", "-movflags": "+faststart",
  })) assert.equal(option(args, key), expected);
  assert.equal(args.at(-1), "/clip.mp4");
});

test("compatibility export applies single crop zoom and both saved pan axes", () => {
  const reframed = { ...clip, single: { zoom: 200, x: 25, y: 75 } };
  const crop = "crop=max(1\\,min(iw\\,ih*9/(16*sar))*0.5):max(1\\,min(ih\\,iw*sar*16/9)*0.5):(iw-ow)*0.25:(ih-oh)*0.75:exact=1";
  assert.ok(option(encodeArgs(reframed, false, 1), "-vf").includes(crop));
  assert.ok(option(encodeArgs(reframed, true, 1), "-filter_complex").includes(crop));
});

test("manual and timed caption images are sent to the worker at the saved position", async t => {
  const original = { document: globalThis.document, Worker: globalThis.Worker };
  t.after(() => {
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete globalThis[name];
      else globalThis[name] = value;
    }
  });
  globalThis.document = {
    createElement() {
      const draws = [];
      const ctx = {
        measureText: () => ({ width: 100 }),
        fillText: (...args) => draws.push(args),
        strokeText() {},
      };
      return { getContext: () => ctx, toBlob: callback => callback(new Blob([JSON.stringify(draws)])) };
    },
  };
  const messages = [];
  globalThis.Worker = class {
    postMessage(message) {
      messages.push(message);
      this.onmessage({ data: { bytes: new Uint8Array([1]) } });
    }
    terminate() {}
  };
  const positioned = { ...clip, caption: "Manual", captionPosition: { x: 25, y: 40 } };
  await exportClip(new Blob(), positioned);
  await exportClip(new Blob(), { ...positioned, captionCues: [{ start: 3, end: 4, text: "Timed" }] });
  assert.equal(await messages[0].caption.text(), JSON.stringify([["Manual", 270, 768]]));
  assert.equal(messages[1].caption, null);
  assert.equal(await messages[1].timedCaptions[0].image.text(), JSON.stringify([["Timed", 270, 768]]));
});

test("maps the default audio stream ahead of an earlier non-default stream", () => {
  const index = primaryAudioIndex([
    { index: 1, bit_rate: "192000", disposition: { default: 0 } },
    { index: 3, bit_rate: "96000", disposition: { default: 1 } },
  ]);
  assert.equal(index, 3);
  assert.deepEqual(mappings(encodeArgs(clip, false, index)), ["0:v:0", "0:3"]);
  assert.equal(primaryAudioIndex([]), null);
});

test("caption and export track selection prefer the same first audio track when flags tie", async () => {
  for (const preferred of [true, false]) {
    const streams = [
      { index: 1, bit_rate: "48000", disposition: { default: Number(preferred) } },
      { index: 3, bit_rate: "160000", disposition: { default: Number(preferred) } },
    ];
    const tracks = streams.map(stream => ({ getDisposition: async () => ({ default: preferred }) }));
    assert.equal(primaryAudioIndex(streams), 1);
    assert.equal(await readPreferredAudioTrack({ getAudioTracks: async () => tracks }), tracks[0]);
  }
});

test("burns captions in and adds silent AAC only when audio is absent", () => {
  const captioned = encodeArgs(clip, true, 1);
  assert.ok(captioned.includes("/caption.png"));
  assert.match(option(captioned, "-filter_complex"), /\[portrait\]\[1:v:0\]overlay\[v\]/);
  assert.deepEqual(mappings(captioned), ["[v]", "0:1"]);
  assert.ok(!captioned.includes("anullsrc=r=48000:cl=stereo"));
  const silent = encodeArgs(clip, true, null);
  assert.ok(silent.includes("anullsrc=r=48000:cl=stereo"));
  assert.deepEqual(mappings(silent), ["[v]", "2:a:0"]);
  assert.deepEqual(mappings(encodeArgs(clip, false, null)), ["0:v:0", "1:a:0"]);
});

test("compatibility export stacks the facecam over gameplay before adding captions", () => {
  const split = {
    ...clip,
    layout: "split",
    facecam: { zoom: 200, x: 100, y: 0 },
    gameplay: { zoom: 100, x: 0, y: 100 },
  };
  const captioned = encodeArgs(split, true, 1);
  const graph = option(captioned, "-filter_complex");
  assert.ok(graph.includes(String.raw`[src0]crop=max(1\,min(iw\,ih*(1080/640)/sar)*0.5):max(1\,min(ih\,iw*sar/(1080/640))*0.5):(iw-ow)*1:(ih-oh)*0:exact=1,scale=1080:640,setsar=1[pane0]`));
  assert.ok(graph.includes(String.raw`[src1]crop=max(1\,min(iw\,ih*(1080/1280)/sar)*1):max(1\,min(ih\,iw*sar/(1080/1280))*1):(iw-ow)*0:(ih-oh)*1:exact=1,scale=1080:1280,setsar=1[pane1]`));
  assert.ok(graph.endsWith("[pane0][pane1]vstack[portrait];[portrait][1:v:0]overlay[v]"));
  assert.deepEqual(mappings(captioned), ["[v]", "0:1"]);
  assert.deepEqual(mappings(encodeArgs(split, false, null)), ["[portrait]", "1:a:0"]);
});

test("compatibility export rounds a tight edited crop only after scaling the surrounding pixels", () => {
  const split = {
    ...clip,
    layout: "split",
    facecam: { rect: { x: 100.49 / 960, y: 10 / 540, w: 0.01, h: 10 / 540 } },
    gameplay: { rect: { x: 0, y: 0.5, w: 0.25, h: 0.5 } },
  };
  const graph = option(encodeArgs(split, false, null, false, 30, { width: 960, height: 540 }), "-filter_complex");
  assert.ok(graph.includes("[src0]scale=960:540,format=yuv444p,crop=22:14:94:8:exact=1,scale=1408:896,crop=1080:640:183:128:exact=1"));
  assert.ok(graph.includes("[src1]scale=960:540,format=yuv444p,crop=242:287:0:253:exact=1,scale=1089:1292,crop=1080:1280:0:12:exact=1"));
  assert.ok(!graph.includes(",pad="));
});

test("compatibility export letterboxes when a split crop cannot expand to the pane aspect", () => {
  const split = {
    ...clip,
    layout: "split",
    facecam: { zoom: 100, x: 50, y: 50 },
    gameplay: { rect: { x: 0, y: 0.25, w: 1, h: 0.5 } },
  };
  const graph = option(encodeArgs(split, false, null, false, 30, { width: 960, height: 540 }), "-filter_complex");
  assert.match(graph, /\[src1\].*crop=1080:608:0:0:exact=1,pad=1080:1280:0:336:color=0x121a0e/);
});

test("compatibility export overlays one caption track with clip-relative timings and transparent gaps", () => {
  const cues = captionTimeline({ ...clip, captionCues: [
    { start: 3, end: 4, text: "برشة" },
    { start: 5.125, end: 9, text: "Deux" },
  ] });
  assert.deepEqual(cues, [
    { start: 0.5, end: 1.5, text: "برشة" },
    { start: 2.625, end: 5.5, text: "Deux" },
  ]);
  assert.equal(captionManifest(cues), [
    "ffconcat version 1.0",
    "file 'blank.png'", "option framerate 1000", "duration 0.500",
    "file '0.png'", "option framerate 1000", "duration 1.000",
    "file 'blank.png'", "option framerate 1000", "duration 1.125",
    "file '1.png'", "option framerate 1000", "duration 2.875",
    "file 'blank.png'", "option framerate 1000", "",
  ].join("\n"));
  const args = encodeArgs(clip, false, null, true);
  assert.ok(args.includes("/captions/timeline.ffconcat"));
  assert.match(option(args, "-filter_complex"), /\[portrait\]\[1:v:0\]overlay\[v\]/);
  assert.deepEqual(mappings(args), ["[v]", "2:a:0"]);
});
