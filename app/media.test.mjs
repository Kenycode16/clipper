import assert from "node:assert/strict";
import test from "node:test";
import { exportClip, resolveVideoDuration } from "./media.mjs";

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
      static isTypeSupported() { return true; }
      mimeType = "video/mp4";
      state = "inactive";
      start() { this.state = "recording"; calls.push("start"); }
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
  nextFrame();
  video.currentTime = 38.99;
  nextFrame();
  assert.deepEqual(calls, ["start"]);
  video.currentTime = 39;
  nextFrame();
  assert.deepEqual(calls, ["start", "stop"]);
  assert.equal((await exported).type, "video/mp4");
});
