import { width, height } from "./export.mjs";
import { coverFrame } from "./media.mjs";
import {
  ALL_FORMATS, BlobSource, BufferTarget, Conversion, Input, Mp4OutputFormat, Output,
  VideoSample, canEncodeVideo,
} from "./vendor/mediabunny/mediabunny.min.mjs";
import { toI420 } from "./video-pixels.mjs";

const frameRate = 30;
const videoBitrate = 8_000_000;
const audioBitrate = 160_000;

export async function encodeWithWebCodecs(file, clip, caption, onProgress) {
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  let bitmap;
  try {
    const videoTrack = await input.getPrimaryVideoTrack();
    const audioTrack = await input.getPrimaryAudioTrack();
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
    const context = canvas.getContext("2d", { alpha: false, willReadFrequently: true });
    const pixels = new Uint8Array(width * height * 3 / 2);
    const colorSpace = { matrix: "bt709", primaries: "bt709", transfer: "bt709", fullRange: false };
    const target = new BufferTarget();
    const conversion = await Conversion.init({
      input,
      output: new Output({ format: new Mp4OutputFormat({ fastStart: "in-memory" }), target }),
      tracks: "primary",
      trim: { start: clip.start, end: clip.end },
      tags: {},
      video: {
        codec: "avc",
        bitrate: videoBitrate,
        frameRate,
        hardwareAcceleration: hardware ? "prefer-hardware" : "no-preference",
        forceTranscode: true,
        processedWidth: width,
        processedHeight: height,
        process(sample) {
          sample.draw(context, ...coverFrame(canvas, sample.displayWidth, sample.displayHeight, clip.crop));
          if (bitmap) context.drawImage(bitmap, 0, 0);
          toI420(context.getImageData(0, 0, width, height).data, width, height, pixels);
          return new VideoSample(new VideoFrame(pixels, {
            format: "I420", codedWidth: width, codedHeight: height, colorSpace,
            timestamp: sample.microsecondTimestamp, duration: sample.microsecondDuration,
          }));
        },
      },
      audio: { codec: "aac", bitrate: audioBitrate, sampleRate: 48000, numberOfChannels: 2, forceTranscode: true },
      showWarnings: false,
    });
    if (!conversion.isValid || !conversion.utilizedTracks.includes(videoTrack) || !conversion.utilizedTracks.includes(audioTrack)) {
      throw new Error("The browser cannot convert both media tracks directly.");
    }
    conversion.onProgress = onProgress;
    await conversion.execute();
    return target.buffer;
  } finally {
    bitmap?.close();
    input.dispose();
  }
}
