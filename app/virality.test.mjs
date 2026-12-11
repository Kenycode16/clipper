import assert from "node:assert/strict";
import test from "node:test";
import { openHlsFrameSampler } from "./hls-analysis.mjs";
import { momentScore, rankMoments } from "./moments.mjs";
import { analyzeSpeech, audioCandidates, fetchReplaySpikes, fuseCandidates, refineBounds, replayAnchors, sampleStreamHighlights } from "./virality.mjs";

const audio = [
  { time: 40, start: 28, end: 58, features: { spike: 0.8, sustain: 0.2 } },
  { time: 90, start: 78, end: 108, features: { spike: 0.9, sustain: 0.2 } },
];

test("replay probes prioritize audio peaks but cover other parts of the VOD", () => {
  const anchors = replayAnchors(audio, 180);
  assert.deepEqual(anchors.slice(0, 2), [40, 90]);
  assert.ok(anchors.length <= 8 && anchors.includes(165));
  assert.ok(replayAnchors([], 180).length > 0);
});

test("corroborated audio and chat rise in both shortlist and final score; chat alone can qualify", () => {
  const corroborated = { time: 42, end: 46, strength: 1 };
  const chatOnly = { time: 150, end: 153, strength: 0.9 };
  const fused = fuseCandidates(audio, [chatOnly, corroborated], 180, 30);
  assert.deepEqual(fused.map(({ time }) => time), [40, 90, 150]);
  assert.equal(fused[0].chat, corroborated);
  assert.equal(fused[2].features.spike, 0);
  const scored = rankMoments(fused.map(moment => ({ ...moment, ...momentScore(moment.features) })));
  assert.equal(scored[0].time, 40);
  assert.ok(scored[0].reasons.includes("Chat spike"));
  assert.equal(audio[0].features.chat, undefined);
});

test("uses only cues near the peak and tightens to onset and decay within clip limits", () => {
  const speech = analyzeSpeech([
    { start: 1, end: 2, text: "starting normally" },
    { start: 7, end: 8, text: "Wait, no way!" },
    { start: 8.5, end: 13, text: "that was close" },
    { start: 30, end: 35, text: "outside audio" },
  ], 30, 48, 40);
  assert.deepEqual(speech, { start: 37, end: 43, strength: 0.8 });
  const moment = { ...audio[0], speech, chat: { time: 39, end: 50 } };
  const bounds = refineBounds(moment, [{ time: 38, rms: 0.5 }], 180, 30);
  assert.deepEqual([bounds.start, bounds.end], [35.5, 51.5]);
  assert.equal(refineBounds(audio[0], [], 180, 30), audio[0]);
  assert.deepEqual(
    (({ start, end }) => [start, end])(refineBounds({ time: 4, chat: { time: 4, end: 8 } }, [], 5, 15)),
    [0, 5],
  );
});

test("the final list keeps the highest-ranked non-overlapping refined clips", () => {
  const candidates = fuseCandidates(audio, [{ time: 51, end: 52, strength: 1 }], 120, 30)
    .map(candidate => {
      const trimmed = refineBounds(candidate, [], 120, 30);
      return { ...trimmed, ...momentScore(trimmed.features) };
    });
  assert.deepEqual(candidates.find(({ time }) => time === 51)?.start, 49.5);
  assert.deepEqual(rankMoments(candidates).map(({ time }) => time), [90, 40]);
});

test("trimmed suggestions don't score sustained loudness outside their new bounds", () => {
  const levels = Array.from({ length: 240 }, (_, i) => {
    const time = i / 2 + 0.25;
    return { time, rms: time > 39 && time < 41 ? 0.8 : time > 52 && time < 58 ? 0.15 : 0.02 };
  });
  const [candidate] = audioCandidates(levels, 120, 30);
  const [fused] = fuseCandidates([candidate], [{ time: 40, end: 41, strength: 1 }], 120, 30);
  const trimmed = refineBounds(fused, levels, 120, 30);
  assert.equal(fused.features.sustain, 1);
  assert.ok(trimmed.end < 52);
  assert.equal(trimmed.features.sustain, 1 / 3);
  assert.equal(trimmed.features.chat, 1);
  assert.ok(!momentScore(trimmed.features).reasons.includes("Sustained hype"));
});

test("uses authenticated, bounded requests and rejects invalid spike values", async () => {
  const url = "https://www.twitch.tv/videos/123";
  const valid = { time: 30, end: 33, strength: 0.8 };
  const signal = new AbortController().signal;
  const data = await fetchReplaySpikes("https://api.example", "token", url, [30], { signal, fetcher: async (path, request) => {
    assert.equal(path, "https://api.example/v1/chat-replay");
    assert.equal(request.headers.Authorization, "Bearer token");
    assert.equal(request.redirect, "error");
    assert.equal(request.signal, signal);
    assert.deepEqual(JSON.parse(request.body), { url, anchors: [30] });
    return Response.json({ available: true, spikes: [valid, { ...valid, end: 0 }, { ...valid, strength: 2 }] });
  } });
  assert.deepEqual(data, { available: true, spikes: [valid] });
});

test("tries the dedicated rendition first, falls back on failure, and leaves frame sampling on preview", async () => {
  const signal = new AbortController().signal;
  const calls = [];
  const progress = [];
  const playlistUrl = "https://cdn.example/preview.m3u8";
  const scanPlaylistUrl = "https://cdn.example/audio.m3u8";
  const source = { playlistUrl, scanPlaylistUrl, fetcher: async url => {
    calls.push(String(url));
    return new Response(null, { status: 404 });
  } };

  const result = await sampleStreamHighlights(source, 20, 20, async () => null, (...update) => progress.push(update), signal);
  assert.deepEqual(calls, [scanPlaylistUrl, playlistUrl]);
  assert.deepEqual(progress, [[0], [0, true]]);
  assert.ok(result.audioError);
  assert.deepEqual(result.levels, []);

  await assert.rejects(openHlsFrameSampler(source, 20, signal));
  assert.deepEqual(calls, [scanPlaylistUrl, playlistUrl, playlistUrl]);
});

test("reads only preview audio when there is no separate rendition", async () => {
  const signal = new AbortController().signal;
  const calls = [];
  const playlistUrl = "https://cdn.example/preview.m3u8";
  const source = { playlistUrl, fetcher: async url => {
    calls.push(String(url));
    return new Response(null, { status: 404 });
  } };

  const result = await sampleStreamHighlights(source, 20, 20, async () => null, undefined, signal);
  assert.deepEqual(calls, [playlistUrl]);
  assert.ok(result.audioError);
});

test("does not start a preview fallback after an audio scan is canceled", async () => {
  const controller = new AbortController();
  const calls = [];
  const progress = [];
  const scanPlaylistUrl = "https://cdn.example/audio.m3u8";
  const source = { playlistUrl: "https://cdn.example/preview.m3u8", scanPlaylistUrl, fetcher: async url => {
    calls.push(String(url));
    controller.abort();
    return new Response(null, { status: 404 });
  } };

  await assert.rejects(sampleStreamHighlights(source, 20, 20, async () => null, (...update) => progress.push(update), controller.signal), { name: "AbortError" });
  assert.deepEqual(calls, [scanPlaylistUrl]);
  assert.deepEqual(progress, [[0]]);
});

for (const scenario of ["404", "undecodable", "empty", "decodable"]) {
  test(`reports highlight scan progress with a ${scenario} dedicated rendition`, async () => {
    const source = { playlistUrl: "https://cdn.example/preview.m3u8", scanPlaylistUrl: "https://cdn.example/audio.m3u8" };
    const progress = [];
    const urls = [];
    const result = await sampleStreamHighlights(source, 200, 20, async () => null, (...update) => progress.push(update),
      new AbortController().signal, async () => ({
        UrlSource: class {
          constructor(url) { this.url = url; }
        },
        Input: class {
          constructor({ source }) { this.url = source.url; urls.push(this.url); }
          async getPrimaryAudioTrack() {
            const dedicated = this.url === source.scanPlaylistUrl;
            if (dedicated && scenario === "404") throw new Error("404 Not Found");
            return { empty: dedicated && scenario === "empty", canDecode: async () => !dedicated || scenario !== "undecodable" };
          }
          dispose() {}
        },
        AudioSampleSink: class {
          constructor(track) { this.track = track; }
          async *samples(timestamp) {
            if (!this.track.empty) yield {
              timestamp, numberOfFrames: 2, numberOfChannels: 1, sampleRate: 4,
              copyTo(buffer) { buffer.fill(0.5); },
              close() {},
            };
          }
        },
      }));

    assert.equal(result.audioError, undefined);
    assert.equal(result.levels.length, 4);
    if (scenario === "decodable") {
      assert.deepEqual(urls, [source.scanPlaylistUrl]);
      assert.deepEqual(progress, [[0], [25], [50], [75], [100]]);
    } else {
      assert.equal(urls[0], source.scanPlaylistUrl);
      assert.equal(urls.at(-1), source.playlistUrl);
      assert.deepEqual(progress, [[0], [0, true], [25, true], [50, true], [75, true], [100, true]]);
    }
  });
}
