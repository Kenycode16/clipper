import assert from "node:assert/strict";
import test from "node:test";
import { exportClip } from "./media.mjs";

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
