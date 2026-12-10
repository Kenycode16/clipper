import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  canStreamDirect, channelVodThumbnail, exportFrameRate, fetchClipWindow, normalizeVodApi, openVodStream, parseVodLink, vodSourceUrl, windowClip,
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

const playlist = "https://cdn.example/vod/480p30/index-dvr.m3u8";
const proxy = "/v1/hls/token/index-dvr.m3u8";
const streamReply = (extra = {}) => Response.json({
  id, url: twitch, filename: "twitch-12345.mp4", title: "Big stream", duration: 3600,
  preview: { url: playlist, proxy, height: 480, fps: 30 }, scan: { url: playlist, proxy }, usage: { daily_imports_used: 1 },
  ...extra,
}, { status: 201 });

test("opens a VOD as a direct 480p stream without downloading a recording", async () => {
  const calls = [];
  const stream = await openVodStream(parseVodLink(twitch), api, "test-key", {
    signal: new AbortController().signal,
    probe: async url => url === playlist,
    fetcher: async (url, options) => {
      assert.equal(options.headers.Authorization, "Bearer test-key");
      assert.equal(options.redirect, "error");
      calls.push([url, options.method, options.body]);
      return streamReply();
    },
  });
  assert.deepEqual(calls, [[`${api}/v1/streams`, "POST", JSON.stringify({ url: twitch })]]);
  assert.equal(stream.playlistUrl, playlist);
  assert.equal(stream.proxyUrl, `${api}${proxy}`);
  assert.equal(stream.scanPlaylistUrl, undefined);
  assert.equal(stream.direct, true);
  assert.equal(stream.height, 480);
  assert.equal(stream.url, twitch);
  assert.equal(stream.api, api);
});

test("keeps a separate scan rendition without replacing the direct or proxied preview", async () => {
  const scan = { url: "https://cdn.example/vod/audio/index.m3u8", proxy: "/v1/hls/audio-token/index.m3u8" };
  for (const direct of [true, false]) {
    const stream = await openVodStream(parseVodLink(twitch), api, "test-key", {
      signal: new AbortController().signal,
      probe: async url => {
        assert.equal(url, playlist);
        return direct;
      },
      fetcher: async () => streamReply({ scan }),
    });
    assert.equal(stream.playlistUrl, direct ? playlist : `${api}${proxy}`);
    assert.equal(stream.scanPlaylistUrl, direct ? scan.url : `${api}${scan.proxy}`);
  }
});

test("opens the preview when scan metadata is missing or unusable", async () => {
  for (const scan of [undefined, { url: "http://cdn.example/audio.m3u8", proxy: "https://other.example/audio.m3u8" }]) {
    const stream = await openVodStream(parseVodLink(twitch), api, "test-key", {
      signal: new AbortController().signal, probe: async () => true, fetcher: async () => streamReply({ scan }),
    });
    assert.equal(stream.playlistUrl, playlist);
    assert.equal(stream.scanPlaylistUrl, undefined);
  }
});

test("falls back to the stateless proxy when the host blocks the browser and reopens library VODs by id", async () => {
  const bodies = [];
  const stream = await openVodStream(parseVodLink(twitch), api, "test-key", {
    signal: new AbortController().signal, importId: id, probe: async () => false,
    fetcher: async (url, options) => {
      bodies.push(options.body);
      return streamReply();
    },
  });
  assert.deepEqual(bodies, [JSON.stringify({ import_id: id })]);
  assert.equal(stream.direct, false);
  assert.equal(stream.playlistUrl, `${api}${proxy}`);
});

test("rejects stream replies with unsafe or missing playlist addresses", async () => {
  for (const preview of [
    { url: "http://cdn.example/a.m3u8", proxy }, { url: playlist, proxy: "https://evil.example/v1/hls/x/a.m3u8" },
    { url: playlist }, null,
  ]) {
    await assert.rejects(openVodStream(parseVodLink(twitch), api, "k", {
      signal: new AbortController().signal, probe: async () => true, fetcher: async () => streamReply({ preview }),
    }), /invalid stream/);
  }
});

test("surfaces daily limits from the stream server", async () => {
  await assert.rejects(openVodStream(parseVodLink(twitch), api, "k", {
    signal: new AbortController().signal,
    fetcher: async () => Response.json({ error: "Daily limit", usage: { daily_imports_used: 5 } }, { status: 429 }),
  }), error => error.status === 429 && error.usage.daily_imports_used === 5);
});

test("direct streaming requires a readable playlist and first chunk", async () => {
  const text = "#EXTM3U\n#EXT-X-MAP:URI=\"init-0.mp4\"\n#EXTINF:10,\n0.mp4\n#EXT-X-ENDLIST\n";
  const seen = [];
  const ok = await canStreamDirect(playlist, {
    fetcher: async (url, options) => {
      seen.push([url, options.headers.Range, options.credentials]);
      return new Response(url === playlist ? text : "chunk");
    },
  });
  assert.equal(ok, true);
  assert.deepEqual(seen, [[playlist, undefined, "omit"], ["https://cdn.example/vod/480p30/0.mp4", "bytes=0-1023", "omit"]]);
  assert.equal(await canStreamDirect(playlist, { fetcher: async () => { throw new TypeError("CORS"); } }), false);
  assert.equal(await canStreamDirect(playlist, {
    fetcher: async url => url === playlist ? new Response(text) : new Response("no", { status: 403 }),
  }), false);
  assert.equal(await canStreamDirect(playlist, {
    fetcher: async () => new Response("#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"k\"\n#EXTINF:10,\n0.ts\n"),
  }), false);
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

test("keeps the mount path of a custom VOD server in proxy links", async () => {
  const mounted = "https://vod.example/clipper";
  const stream = await openVodStream(parseVodLink(twitch), mounted, "k", {
    signal: new AbortController().signal, probe: async () => false, fetcher: async () => streamReply(),
  });
  assert.equal(stream.playlistUrl, `${mounted}${proxy}`);
});

test("waits for a free delivery slot instead of discarding a ready clip", async () => {
  const calls = [];
  const busy = () => Response.json({ code: "delivery_busy", error: "busy" }, { status: 503 });
  const responses = [
    Response.json({ id }, { status: 202 }), Response.json({ state: "ready", offset: 0, width: 1920, height: 1080, fps: 60 }),
    busy(), busy(), new Response("clip", { headers: { "Content-Type": "video/mp4" } }), new Response(null, { status: 204 }),
  ];
  const result = await fetchClipWindow(twitch, { start: 1, end: 5 }, api, "k", {
    signal: new AbortController().signal, pollInterval: 0,
    fetcher: async (url, options) => {
      calls.push([url.slice(api.length), options.method || "GET"]);
      return responses.shift();
    },
  });
  assert.equal(await result.file.text(), "clip");
  assert.deepEqual(calls.map(([url, method]) => `${method} ${url.replace(id, "id")}`), [
    "POST /v1/clips", "GET /v1/clips/id", "GET /v1/clips/id/video", "GET /v1/clips/id/video", "GET /v1/clips/id/video",
    "DELETE /v1/clips/id",
  ]);
});

test("only uses known Twitch and Kick thumbnail origins", () => {
  for (const url of ["https://static-cdn.jtvnw.net/vod.jpg", "https://web.kick.com/thumbnails/vod.jpg"]) {
    assert.equal(channelVodThumbnail(url), url);
  }
  for (const url of [null, "http://web.kick.com/vod.jpg", "https://web.kick.com.example.com/vod.jpg",
    "https://user@web.kick.com/vod.jpg", "data:image/png,thumbnail", "https://127.0.0.1/vod.jpg"]) {
    assert.equal(channelVodThumbnail(url), null);
  }
});
