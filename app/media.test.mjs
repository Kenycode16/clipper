import assert from "node:assert/strict";
import test from "node:test";
import { drawFrame, exportClip, framingAxis, resolveVideoDuration } from "./media.mjs";

function render(sourceWidth, sourceHeight, clip, renderFrame = drawFrame) {
  const calls = [];
  const ctx = {
    drawImage: (_, ...args) => calls.push(["image", ...args]),
    measureText: text => ({ width: [...text].length * 40 }),
    fillRect: (...args) => calls.push(["box", ...args]),
    strokeText: (...args) => calls.push(["stroke", ...args]),
    fillText: (...args) => calls.push(["text", ...args]),
  };
  const canvas = { width: 720, height: 1280, getContext: () => ctx };
  const video = { videoWidth: sourceWidth, videoHeight: sourceHeight, readyState: 2 };
  renderFrame(canvas, video, { crop: 50, caption: "", ...clip });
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

test("caption wraps on words, splits long words, and keeps the boxed or outlined text inside the crop", () => {
  const caption = "Watch this now\n123456789012345678 and go";
  const boxed = render(720, 1280, { caption, captionStyle: "box" });
  const outlined = render(720, 1280, { caption, captionStyle: "outline" });
  const text = boxed.filter(([type]) => type === "text");
  assert.deepEqual(text.map(([, line]) => line), ["Watch this now", "12345678901234", "5678 and go"]);
  assert.deepEqual(outlined.filter(([type]) => type === "text"), text);
  assert.equal(outlined.filter(([type]) => type === "stroke").length, text.length);
  assert.ok(!boxed.some(([type]) => type === "stroke"));
  const [, x, y, width, height] = boxed.find(([type]) => type === "box");
  assert.ok(x > 720 * 0.08 && x + width < 720 * 0.92);
  assert.ok(y > 1280 * 0.1 && y + height < 1280 * 0.8);
});

test("excessive line breaks reflow rather than placing captions above the video", () => {
  const calls = render(720, 1280, { caption: Array(60).fill("A").join("\n") });
  const text = calls.filter(([type]) => type === "text");
  assert.equal(text.map(([, line]) => line).join(" "), Array(60).fill("A").join(" "));
  assert.ok(text.every(([, , , y]) => y >= 1280 * 0.1));
});

test("caption rendering still works without Intl.Segmenter", async t => {
  const segmenter = Intl.Segmenter;
  t.after(() => { Intl.Segmenter = segmenter; });
  Intl.Segmenter = undefined;
  const { drawFrame: fallback } = await import("./media.mjs?no-segmenter");
  const calls = render(720, 1280, { caption: "1234567890123😀678" }, fallback);
  assert.deepEqual(calls.filter(([type]) => type === "text").map(([, line]) => line), ["1234567890123😀", "678"]);
});

test("export waits for the media clock to move before recording and stops at the trim end", async t => {
  const video = Object.assign(new EventTarget(), {
    videoWidth: 720, videoHeight: 1280, readyState: 2, play: async () => {}, pause() {},
    seeking: true,
  });
  const track = { stop() {} };
  const stream = { addTrack() {}, getTracks: () => [track] };
  const frames = [2.37, 2.37, 2.37, 2.38, 5.1, 5.12];
  const captures = [];
  const canvas = {
    width: 720, height: 1280, captureStream: () => stream,
    getContext: () => ({ drawImage: () => captures.push(["draw", video.currentTime]) }),
  };
  const globals = {
    AudioContext: class {
      async resume() {}
      async close() {}
      createMediaElementSource() { return { connect() {} }; }
      createMediaStreamDestination() { return { stream: { getAudioTracks: () => [track] } }; }
    },
    MediaRecorder: class {
      static isTypeSupported() { return true; }
      mimeType = "video/mp4";
      state = "inactive";
      start() {
        this.state = "recording";
        captures.push(["start", video.currentTime]);
      }
      stop() {
        this.state = "inactive";
        captures.push(["stop", video.currentTime]);
        this.ondataavailable({ data: new Blob(["video"]) });
        this.onstop();
      }
    },
    requestAnimationFrame: frame => setImmediate(() => {
      assert.ok(frames.length, "export should not request frames after the trim end");
      video.currentTime = frames.shift();
      frame();
    }),
    cancelAnimationFrame: clearImmediate,
  };
  for (const [name, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else delete globalThis[name];
    });
  }

  const exported = exportClip(video, canvas, { start: 2.36, end: 5.12, crop: 50, caption: "" }, () => {});
  await new Promise(setImmediate);
  video.currentTime = 2.37;
  video.seeking = false;
  video.dispatchEvent(new Event("seeked"));
  const result = await exported;
  assert.equal(result.type, "video/mp4");
  assert.deepEqual(captures, [["draw", 2.37], ["draw", 2.36], ["start", 2.36], ["draw", 5.1], ["stop", 5.12]]);
});

test("export requests audio and video playback before yielding the click gesture", async t => {
  const calls = [];
  const playbackError = new Error("Playback blocked");
  globalThis.cancelAnimationFrame = () => {};
  globalThis.AudioContext = class {
    createMediaElementSource() { return { connect() {} }; }
    createMediaStreamDestination() { return {}; }
    resume() { calls.push("resume"); return Promise.resolve(); }
    close() { return Promise.resolve(); }
  };
  t.after(() => {
    delete globalThis.cancelAnimationFrame;
    delete globalThis.AudioContext;
  });
  const video = new EventTarget();
  video.play = () => {
    calls.push(`play at ${video.currentTime}`);
    return Promise.reject(playbackError);
  };
  video.pause = () => {};
  const exported = exportClip(video, {}, { start: 5 });
  assert.deepEqual(calls, ["resume", "play at 5"]);
  await assert.rejects(exported, playbackError);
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

test("recording excludes a stalled startup and stops at the trim end", async t => {
  const calls = [];
  let nextFrame;
  const track = { stop() {} };
  const globals = {
    requestAnimationFrame: callback => { nextFrame = callback; return 1; },
    cancelAnimationFrame: () => {},
    AudioContext: class {
      createMediaElementSource() { return { connect() {} }; }
      createMediaStreamDestination() { return { stream: { getAudioTracks: () => [track] } }; }
      resume() { return Promise.resolve(); }
      close() { return Promise.resolve(); }
    },
    MediaRecorder: class {
      static isTypeSupported(type) { return !type.includes("mp4a"); }
      constructor(_stream, { mimeType }) { this.mimeType = mimeType; }
      state = "inactive";
      start() { this.state = "recording"; calls.push(`start at ${video.currentTime}`); }
      stop() {
        this.state = "inactive";
        calls.push("stop");
        this.ondataavailable({ data: new Blob(["recorded data"]) });
        this.onstop();
      }
    }
  };
  Object.assign(globalThis, globals);
  t.after(() => { for (const key of Object.keys(globals)) delete globalThis[key]; });
  const video = Object.assign(new EventTarget(), { readyState: 0, play: async () => {}, pause() {} });
  const canvas = { getContext() {}, captureStream: () => ({ addTrack() {}, getTracks: () => [track] }) };
  const exported = exportClip(video, canvas, { start: 35, end: 39 }, () => {});
  await new Promise(setImmediate);
  nextFrame();
  nextFrame();
  assert.deepEqual(calls, []);
  video.currentTime = 35.01;
  video.seeking = true;
  nextFrame();
  assert.equal(video.currentTime, 35);
  assert.deepEqual(calls, []);
  video.seeking = false;
  video.dispatchEvent(new Event("seeked"));
  await new Promise(setImmediate);
  video.currentTime = 38.99;
  nextFrame();
  assert.deepEqual(calls, ["start at 35"]);
  video.currentTime = 39;
  nextFrame();
  assert.deepEqual(calls, ["start at 35", "stop"]);
  assert.equal((await exported).type, "video/webm;codecs=vp9,opus");
});
