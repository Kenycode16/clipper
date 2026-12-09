import assert from "node:assert/strict";
import test from "node:test";
import { drawFrame, exportClip, framingAxis } from "./media.mjs";

function render(sourceWidth, sourceHeight, clip) {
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

test("export waits for the media clock to move before recording and stops at the trim end", async t => {
  const video = Object.assign(new EventTarget(), {
    videoWidth: 720, videoHeight: 1280, readyState: 2, play: async () => {}, pause() {},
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

  const result = await exportClip(video, canvas, { start: 2.37, end: 5.12, crop: 50, caption: "" }, () => {});
  assert.equal(result.type, "video/mp4");
  assert.deepEqual(captures, [["draw", 2.37], ["start", 2.38], ["draw", 2.38], ["draw", 5.1], ["stop", 5.12]]);
});
