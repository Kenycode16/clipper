import { readPreferredAudioTrack } from "./audio-track.mjs";
import { width, height } from "./export.mjs";
import { activeCue } from "./captions.mjs";
import { drawLayout } from "./media.mjs";
import {
  ALL_FORMATS, BlobSource, BufferSource, BufferTarget, Conversion, Input, MP4, Mp4OutputFormat, Output,
  VideoSample, canEncodeVideo,
} from "./vendor/mediabunny/mediabunny.min.mjs";
import { toI420 } from "./video-pixels.mjs";

const audioBitrate = 160_000;

function canvasFramesKeepLimitedRange() {
  const ua = navigator.userAgent;
  return /Edg\//.test(ua) || (/Version\/.*Safari\//.test(ua) && !/Chrome\//.test(ua));
}

export async function encodeWithWebCodecs(file, clip, caption, timedCaptions, onProgress, frameRate = 30) {
  const videoBitrate = frameRate > 30 ? 12_000_000 : 8_000_000;
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  let bitmap;
  let currentCue;
  try {
    const videoTrack = await input.getPrimaryVideoTrack();
    const audioTrack = await readPreferredAudioTrack(input);
    const videoOptions = { width, height, frameRate, bitrate: videoBitrate };
    const hardware = await canEncodeVideo("avc", { ...videoOptions, hardwareAcceleration: "prefer-hardware" });
    if (!videoTrack || !audioTrack || (!hardware && !await canEncodeVideo("avc", videoOptions))) {
      throw new Error("The browser cannot convert this recording directly.");
    }
    globalThis[Symbol.for("@mediabunny/aac-encoder:workerUrl")] =
      new URL("./vendor/mediabunny/mediabunny-aac-encoder.worker.js", import.meta.url);
    const { registerAacEncoder } = await import("./vendor/mediabunny/mediabunny-aac-encoder.min.mjs");
    registerAacEncoder();
    bitmap = caption ? await createImageBitmap(caption) : null;
    const canvas = new OffscreenCanvas(width, height);
    // Chromium can encode RGB canvas frames as full-range H.264 (yuvj420p).
    const directCanvasFrame = canvasFramesKeepLimitedRange();
    const context = canvas.getContext("2d", { alpha: false, willReadFrequently: !directCanvasFrame });
    const pixels = directCanvasFrame ? null : new Uint8Array(width * height * 3 / 2);
    const colorSpace = { matrix: "bt709", primaries: "bt709", transfer: "bt709", fullRange: false };
    const target = new BufferTarget();
    const conversion = await Conversion.init({
      input,
      output: new Output({ format: new Mp4OutputFormat({ fastStart: "in-memory" }), target }),
      tracks: "all",
      trim: { start: clip.start, end: clip.end },
      tags: {},
      video: track => track === videoTrack ? {
        codec: "avc",
        bitrate: videoBitrate,
        frameRate,
        hardwareAcceleration: hardware ? "prefer-hardware" : "no-preference",
        forceTranscode: true,
        processedWidth: width,
        processedHeight: height,
        async process(sample) {
          if (timedCaptions.length) {
            const cue = activeCue(timedCaptions, sample.timestamp);
            if (cue !== currentCue) {
              bitmap?.close();
              bitmap = cue ? await createImageBitmap(cue.image) : null;
              currentCue = cue;
            }
          }
          drawLayout(canvas, sample.displayWidth, sample.displayHeight, clip, (...rect) => sample.draw(context, ...rect));
          if (bitmap) context.drawImage(bitmap, 0, 0);
          const timing = { timestamp: sample.microsecondTimestamp, duration: sample.microsecondDuration };
          if (directCanvasFrame) {
            return new VideoSample(new VideoFrame(canvas, { ...timing, alpha: "discard" }));
          }
          toI420(context.getImageData(0, 0, width, height).data, width, height, pixels);
          return new VideoSample(new VideoFrame(pixels, {
            format: "I420", codedWidth: width, codedHeight: height, colorSpace,
            ...timing,
          }));
        },
      } : { discard: true },
      audio: track => track === audioTrack
        ? { codec: "aac", bitrate: audioBitrate, sampleRate: 48000, numberOfChannels: 2, forceTranscode: true }
        : { discard: true },
      showWarnings: false,
    });
    if (!conversion.isValid || !conversion.utilizedTracks.includes(videoTrack) || !conversion.utilizedTracks.includes(audioTrack)) {
      throw new Error("The browser cannot convert both media tracks directly.");
    }
    conversion.onProgress = onProgress;
    await conversion.execute();
    const encoded = new Input({ source: new BufferSource(target.buffer), formats: [MP4] });
    try {
      if (!await encoded.getPrimaryAudioTrack()) {
        throw new Error("The selected trim contains no encodable audio.");
      }
    } finally {
      encoded.dispose();
    }
    return target.buffer;
  } finally {
    bitmap?.close();
    input.dispose();
  }
}
