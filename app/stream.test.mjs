import assert from "node:assert/strict";
import { test } from "node:test";
import { prepareHlsPlayer } from "./stream.mjs";

function fakeHls() {
  const players = [];
  class Hls {
    static Events = { ERROR: "error" };
    static ErrorTypes = { NETWORK_ERROR: "network", MEDIA_ERROR: "media" };
    static isSupported() { return true; }
    constructor(config) {
      this.config = config;
      this.handlers = {};
      this.destroyed = false;
      players.push(this);
    }
    on(event, handler) { this.handlers[event] = handler; }
    loadSource(url) { this.url = url; }
    attachMedia(video) { this.video = video; }
    recoverMediaError() { this.recovered = true; }
    destroy() { this.destroyed = true; }
    fail(type) { this.handlers.error(null, { fatal: true, type }); }
  }
  return { Hls, players };
}

const video = () => Object.assign(new EventTarget(), { currentTime: 0 });

test("plays the direct stream without a worker and switches to the proxy when the host blocks it", async () => {
  const { Hls, players } = fakeHls();
  const stream = { playlistUrl: "https://cdn/a.m3u8", proxyUrl: "https://api/v1/hls/t/a.m3u8", direct: true };
  let fellBack = 0;
  const attach = await prepareHlsPlayer(stream, { load: async () => Hls, onFallback: () => fellBack++ });
  const element = video();
  const close = attach(element);
  assert.equal(players[0].url, "https://cdn/a.m3u8");
  assert.equal(players[0].config.enableWorker, false);
  element.currentTime = 42;
  players[0].fail("network");
  assert.equal(players[0].destroyed, true);
  assert.equal(players[1].url, "https://api/v1/hls/t/a.m3u8");
  assert.equal(stream.direct, false);
  assert.equal(stream.playlistUrl, stream.proxyUrl);
  assert.equal(fellBack, 1);
  element.dispatchEvent(new Event("loadedmetadata"));
  assert.equal(element.currentTime, 42);
  close();
  assert.equal(players[1].destroyed, true);
});

test("recovers one media error, then reports a playback error", async () => {
  const { Hls, players } = fakeHls();
  const stream = { playlistUrl: "https://api/v1/hls/t/a.m3u8", proxyUrl: "https://api/v1/hls/t/a.m3u8" };
  const element = video();
  let errors = 0;
  element.addEventListener("error", () => errors++);
  (await prepareHlsPlayer(stream, { load: async () => Hls }))(element);
  players[0].fail("media");
  assert.equal(players[0].recovered, true);
  players[0].fail("network");
  assert.equal(players.length, 1);
  assert.equal(errors, 1);
});

test("refuses browsers without Media Source Extensions", async () => {
  const { Hls } = fakeHls();
  Hls.isSupported = () => false;
  await assert.rejects(prepareHlsPlayer({}, { load: async () => Hls }), /can’t stream/);
});
