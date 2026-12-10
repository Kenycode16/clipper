import assert from "node:assert/strict";
import test from "node:test";
import { captionAt, captionDirection, clipCues } from "./captions.mjs";
import { fetchCaptionCatalog, pcmWav, requestCaptions } from "./transcription.mjs";

test("converts clip-relative cues to source time and keeps gaps and exclusive ends", () => {
  const clip = { start: 10, end: 13, caption: "Manual caption" };
  assert.equal(captionAt(clip, 10), "Manual caption");
  clip.captionCues = clipCues([
    { start: -1, end: 0.5, text: " One " },
    { start: 0.5, end: 1, text: "Two" },
    { start: 2, end: 5, text: "Three" },
    { start: 2, end: 5, text: "overlap outside trim" },
    { start: NaN, end: 2, text: "invalid" },
  ], clip);
  assert.deepEqual(clip.captionCues, [
    { start: 10, end: 10.5, text: "One" },
    { start: 10.5, end: 11, text: "Two" },
    { start: 12, end: 13, text: "Three" },
  ]);
  assert.equal(captionAt(clip, 10.5), "Two");
  assert.equal(captionAt(clip, 11), "");
  assert.equal(captionAt(clip, 12), "Three");
  assert.equal(captionAt(clip, 13), "");
});

test("uses the first strong letter for Arabic and mixed-script captions", () => {
  assert.equal(captionDirection("…١٢ برشة gaming"), "rtl");
  assert.equal(captionDirection("Ça va برشة"), "ltr");
  assert.equal(captionDirection("!?"), "ltr");
});

test("writes a mono 16 kHz PCM WAV and sends it only to the authenticated transcript endpoint", async () => {
  const audio = pcmWav([-1, 0, 1]);
  const bytes = await audio.arrayBuffer();
  const view = new DataView(bytes);
  assert.equal(new TextDecoder().decode(bytes.slice(0, 4)), "RIFF");
  assert.equal(view.getUint16(22, true), 1);
  assert.equal(view.getUint32(24, true), 16000);
  assert.equal(view.getUint32(40, true), 6);
  assert.equal(view.getInt16(44, true), -32768);
  assert.equal(view.getInt16(48, true), 32767);
  const result = await requestCaptions("https://vod.test", "session", audio, "ar-TN", {
    fetcher: async (url, options) => {
      assert.equal(url, "https://vod.test/v1/transcribe?language=ar-TN");
      assert.equal(options.method, "POST");
      assert.equal(options.headers.Authorization, "Bearer session");
      assert.equal(options.headers["Content-Type"], "audio/wav");
      assert.equal(options.redirect, "error");
      assert.equal(options.body, audio);
      return Response.json({ segments: [], language: "ar" });
    },
  });
  assert.equal(result.language, "ar");
});

test("uses the server’s dialect catalog and handles a server without captions", async () => {
  const catalog = {
    available: true,
    max_seconds: 60,
    languages: [{ code: "auto", label: "Auto-detect language" }, { code: "ar-TN", label: "Tunisian Arabic (Derja)" }],
  };
  assert.deepEqual(await fetchCaptionCatalog("https://vod.test", "session", {
    fetcher: async (url, options) => {
      assert.equal(url, "https://vod.test/v1/transcribe/languages");
      assert.equal(options.headers.Authorization, "Bearer session");
      return Response.json(catalog);
    },
  }), catalog);
  await assert.rejects(fetchCaptionCatalog("https://vod.test", "session", {
    fetcher: async () => new Response(null, { status: 404 }),
  }), /does not offer auto-captions/);
});
