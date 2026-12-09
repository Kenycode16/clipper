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
