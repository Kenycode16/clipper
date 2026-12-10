import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  exportFrameRate, fetchClipWindow, importVod, normalizeVodApi, openImportedVod, parseVodLink, vodSourceUrl, windowClip,
} from "./vod.mjs";

const twitch = "https://www.twitch.tv/videos/12345";
const kickId = "ccc6eadf-b085-439b-8a69-9897830a348d";
const api = "https://vod.example";
const imports = `${api}/v1/imports`;
const id = "a".repeat(32);
const job = `${imports}/${id}`;

test("Studio permits VOD connections without allowing remote media or arbitrary HTTP", () => {
  const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
  const [, policy] = html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/);
  const directives = new Map(policy.split(";").map(directive => {
    const [name, ...sources] = directive.trim().split(/\s+/);
    return [name, sources];
  }));
  assert.deepEqual(new Set(directives.get("connect-src")), new Set(["https:", "http://localhost:*", "http://127.0.0.1:*"]));
  assert.deepEqual(directives.get("media-src"), ["blob:"]);
});

test("recognizes and canonicalizes Twitch and Kick VOD URLs only", () => {
  assert.deepEqual(parseVodLink(" HTTP://TWITCH.TV/videos/12345/?t=1h#foo "), {
    url: twitch, filename: "twitch-12345.mp4",
  });
  assert.deepEqual(parseVodLink(`https://www.kick.com/XqC/videos/${kickId.toUpperCase()}`), {
    url: `https://kick.com/xqc/videos/${kickId}`, filename: `kick-${kickId}.mp4`,
  });
  for (const bad of ["", "https://twitch.tv/somechannel", "https://twitch.tv/clips/12345",
    "https://twitch.tv.evil.example/videos/12345", "https://a@twitch.tv/videos/12345",
    "https://twitch.tv:8080/videos/12345", "https://www.twitch.tv/videos/12345\n6",
    "https://kick.com/user", "https://kick.com/xqc/videos/not-a-uuid"]) {
    assert.equal(parseVodLink(bad), null, bad);
  }
});

test("requires HTTPS for hosted import servers and accepts HTTP loopback for development", () => {
  assert.equal(normalizeVodApi("  https://vod.example/base/ "), "https://vod.example/base");
  assert.equal(normalizeVodApi("http://127.0.0.1:8080/"), "http://127.0.0.1:8080");
  assert.equal(normalizeVodApi("http://[::1]:8080/"), "http://[::1]:8080");
  for (const bad of ["", "http://vod.example", "https://u:p@vod.example", "https://vod.example/?key=1",
    "https://vod.example/#foo", "file:///tmp/file", "//vod.example/"]) {
    assert.equal(normalizeVodApi(bad), null, bad);
  }
});

test("polls for a VOD preview, returns a File, and releases the server job", async () => {
  const stages = [];
  const calls = [];
  const responses = [
    Response.json({ id }, { status: 202 }), Response.json({ state: "fetching" }),
    Response.json({ state: "ready" }), new Response("whole mp4", { headers: { "Content-Type": "video/mp4" } }),
    new Response(null, { status: 204 }),
  ];
  const file = await importVod(parseVodLink(twitch), api, "test-key", {
    signal: new AbortController().signal,
    onStage: stage => stages.push(stage),
    pollInterval: 0,
    fetcher: async (url, options) => {
      assert.equal(options.headers.Authorization, "Bearer test-key");
      assert.equal(options.redirect, "error");
      calls.push([url, options.method || "GET", options.body]);
      return responses.shift();
    },
  });
  assert.deepEqual(stages, ["starting", "fetching", "downloading"]);
  assert.deepEqual(calls, [
    [imports, "POST", JSON.stringify({ url: twitch })], [job, "GET", undefined],
    [job, "GET", undefined], [`${job}/video`, "GET", undefined], [job, "DELETE", undefined],
  ]);
  assert.ok(file instanceof File);
  assert.equal(file.name, "twitch-12345.mp4");
  assert.equal(file.type, "video/mp4");
  assert.equal(await file.text(), "whole mp4");
});

test("surfaces a server failure and cleans it up without requesting video", async () => {
  const calls = [];
  await assert.rejects(importVod(parseVodLink(twitch), api, "test-key", {
    signal: new AbortController().signal,
    onStage: () => {},
    fetcher: async (url, options) => {
      calls.push([url, options.method]);
      if (options.method === "POST") return Response.json({ id }, { status: 202 });
      if (options.method === "DELETE") return new Response(null, { status: 204 });
      return Response.json({ state: "failed", error: "This VOD is unavailable." });
    },
  }), /This VOD is unavailable/);
  assert.deepEqual(calls, [[imports, "POST"], [job, undefined], [job, "DELETE"]]);
});

test("opens an automatic recording without creating or releasing its import job", async () => {
  const calls = [];
  const file = await openImportedVod({ id, filename: "twitch-12345.mp4" }, api, "test-key", {
    signal: new AbortController().signal,
    onStage: () => {},
    fetcher: async (url, options) => {
      calls.push([url, options.method, options.headers.Authorization]);
      return new Response("whole mp4", { headers: { "Content-Type": "video/mp4" } });
    },
  });
  assert.deepEqual(calls, [[`${job}/video`, undefined, "Bearer test-key"]]);
  assert.equal(file.name, "twitch-12345.mp4");
  assert.equal(await file.text(), "whole mp4");
});

test("waits for a server delivery slot without releasing the recording", async () => {
  const calls = [];
  const stages = [];
  const responses = [
    Response.json({ id }, { status: 202 }), Response.json({ state: "ready" }),
    Response.json({ code: "delivery_busy" }, { status: 503 }),
    new Response("whole mp4", { headers: { "Content-Type": "video/mp4" } }),
    new Response(null, { status: 204 }),
  ];
  const file = await importVod(parseVodLink(twitch), api, "test-key", {
    signal: new AbortController().signal,
    onStage: stage => stages.push(stage),
    pollInterval: 0,
    fetcher: async (url, options) => {
      calls.push([url, options.method || "GET"]);
      return responses.shift();
    },
  });
  assert.deepEqual(calls, [[imports, "POST"], [job, "GET"], [`${job}/video`, "GET"],
    [`${job}/video`, "GET"], [job, "DELETE"]]);
  assert.deepEqual(stages, ["starting", "fetching", "waitingForDelivery", "downloading"]);
  assert.equal(await file.text(), "whole mp4");
});

test("reports increasing server download progress and surfaces a stalled import", async () => {
  const stages = [];
  const responses = [
    Response.json({ id }, { status: 202 }),
    Response.json({ state: "fetching", received_bytes: 2 * 1024 ** 2 + 12 }),
    Response.json({ state: "fetching", received_bytes: 1024 ** 2 }),
    Response.json({ state: "failed", error: "The VOD stopped downloading on the server." }),
    new Response(null, { status: 204 }),
  ];
  await assert.rejects(importVod(parseVodLink(twitch), api, "test-key", {
    signal: new AbortController().signal,
    onStage: (...args) => stages.push(args),
    pollInterval: 0,
    fetcher: async () => responses.shift(),
  }), /stopped downloading/);
  assert.deepEqual(stages, [["starting"], ["fetching"], ["fetching", 2]]);
});

test("canceling a poll cancels the server job without reusing the aborted signal", async () => {
  const controller = new AbortController();
  const calls = [];
  await assert.rejects(importVod(parseVodLink(twitch), api, "test-key", {
    signal: controller.signal,
    onStage: () => {},
    fetcher: async (url, options) => {
      calls.push([url, options.method]);
      if (options.method === "POST") return Response.json({ id }, { status: 202 });
      if (options.method === "DELETE") {
        assert.equal(options.signal, undefined);
        return new Response(null, { status: 204 });
      }
      controller.abort();
      return Response.json({ state: "fetching" });
    },
  }), { name: "AbortError" });
  assert.deepEqual(calls, [[imports, "POST"], [job, undefined], [job, "DELETE"]]);
});

test("polls faster for the first four seconds, then resumes the regular interval and can cancel the wait", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const controller = new AbortController();
  const calls = [];
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const pending = importVod(parseVodLink(twitch), api, "test-key", {
    signal: controller.signal,
    onStage: () => {},
    fetcher: async (url, options) => {
      calls.push(options.method || "GET");
      if (options.method === "POST") return Response.json({ id }, { status: 202 });
      if (options.method === "DELETE") {
        assert.equal(options.signal, undefined);
        return new Response(null, { status: 204 });
      }
      assert.equal(url, job);
      return Response.json({ state: "fetching" });
    },
  });
  await settle();
  assert.deepEqual(calls, ["POST", "GET"]);
  for (const interval of [750, 750, 750, 750, 1000, 2000, 2000]) {
    const before = calls.length;
    t.mock.timers.tick(interval - 1);
    await settle();
    assert.equal(calls.length, before);
    t.mock.timers.tick(1);
    await settle();
    assert.equal(calls.length, before + 1);
  }
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.deepEqual(calls, ["POST", ...Array(8).fill("GET"), "DELETE"]);
});

test("canceling before the job receipt reports it immediately and still releases the server job", async () => {
  const controller = new AbortController();
  const calls = [];
  const stages = [];
  let finishCreate;
  const pending = importVod(parseVodLink(twitch), api, "test-key", {
    signal: controller.signal,
    onStage: stage => stages.push(stage),
    fetcher: async (url, options) => {
      calls.push([url, options.method]);
      if (options.method === "POST") {
        return new Promise((resolve, reject) => {
          finishCreate = () => resolve(Response.json({ id }, { status: 202 }));
          options.signal?.addEventListener("abort", () => reject(options.signal.reason), { once: true });
        });
      }
      assert.equal(options.method, "DELETE");
      assert.equal(options.signal, undefined);
      return new Response(null, { status: 204 });
    },
  });
  assert.deepEqual(calls, [[imports, "POST"]]);
  controller.abort();
  assert.deepEqual(stages, ["starting", "canceled"]);
  assert.deepEqual(calls, [[imports, "POST"]]);
  finishCreate();
  await assert.rejects(pending, { name: "AbortError" });
  assert.deepEqual(stages, ["starting", "canceled"]);
  assert.deepEqual(calls, [[imports, "POST"], [job, "DELETE"]]);
});

test("fetches the native-quality clip window, reports its offset, and releases the clip job", async () => {
  const clips = `${api}/v1/clips`;
  const clipJob = `${clips}/${id}`;
  const calls = [];
  const stages = [];
  const responses = [
    Response.json({ id }, { status: 202 }), Response.json({ state: "fetching" }),
    Response.json({ state: "ready", offset: 3.4, width: 1920, height: 1080, fps: 59.999 }),
    new Response("native window", { headers: { "Content-Type": "video/mp4" } }), new Response(null, { status: 204 }),
  ];
  const result = await fetchClipWindow(twitch, { start: 1003.4, end: 1021 }, api, "test-key", {
    signal: new AbortController().signal,
    onStage: stage => stages.push(stage),
    pollInterval: 0,
    fetcher: async (url, options) => {
      assert.equal(options.headers.Authorization, "Bearer test-key");
      calls.push([url, options.method || "GET", options.body]);
      return responses.shift();
    },
  });
  assert.deepEqual(calls, [
    [clips, "POST", JSON.stringify({ url: twitch, start: 1003.4, end: 1021 })], [clipJob, "GET", undefined],
    [clipJob, "GET", undefined], [`${clipJob}/video`, "GET", undefined], [clipJob, "DELETE", undefined],
  ]);
  assert.deepEqual(stages, ["fetching", "downloading"]);
  assert.equal(await result.file.text(), "native window");
  assert.deepEqual({ ...result, file: undefined }, { file: undefined, offset: 3.4, width: 1920, height: 1080, fps: 59.999 });
  assert.equal(exportFrameRate(result.fps), 60);
  assert.equal(exportFrameRate(30), 30);
  assert.equal(exportFrameRate(null), 30);
});

test("surfaces a clip fetch failure and still releases the clip job", async () => {
  const calls = [];
  const responses = [
    Response.json({ id }, { status: 202 }),
    Response.json({ state: "failed", error: "This clip is outside the VOD's recorded length." }),
    new Response(null, { status: 204 }),
  ];
  await assert.rejects(fetchClipWindow(twitch, { start: 1, end: 5 }, api, "key", {
    signal: new AbortController().signal, pollInterval: 0,
    fetcher: async (url, options) => {
      calls.push(options.method || "GET");
      return responses.shift();
    },
  }), /outside the VOD/);
  assert.deepEqual(calls, ["POST", "GET", "DELETE"]);
});

test("maps a clip and its timed captions into the fetched window", () => {
  const clip = {
    start: 1003.4, end: 1021, title: "Play", captionCues: [{ start: 1004, end: 1006.5, text: "Wow" }],
  };
  const windowed = windowClip(clip, 3.4);
  assert.equal(windowed.start, 3.4);
  assert.ok(Math.abs(windowed.end - 21) < 1e-9);
  assert.ok(Math.abs(windowed.captionCues[0].start - 4) < 1e-9);
  assert.ok(Math.abs(windowed.captionCues[0].end - 6.5) < 1e-9);
  assert.equal(windowed.title, "Play");
  assert.equal(clip.start, 1003.4);
  assert.equal(vodSourceUrl({ vod_url: `https://kick.com/xqc/videos/${kickId}` }), `https://kick.com/xqc/videos/${kickId}`);
  assert.equal(vodSourceUrl({ url: "https://www.twitch.tv/videos/12345" }), twitch);
  assert.equal(vodSourceUrl({ url: "https://example.com/video.mp4" }), null);
});
