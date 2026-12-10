import { captionManifest, encodeArgs, height, primaryAudioIndex, width } from "./export.mjs";

self.onmessage = async ({ data: { file, clip, caption, timedCaptions, sourceSize, frameRate } }) => {
  try {
    if (typeof VideoEncoder === "function" && typeof VideoDecoder === "function" && typeof OffscreenCanvas === "function") {
      try {
        const { encodeWithWebCodecs } = await import("./export-fast.mjs");
        const buffer = await encodeWithWebCodecs(file, clip, caption, timedCaptions, reportProgress, frameRate);
        self.postMessage({ bytes: buffer }, [buffer]);
        return;
      } catch {
        // Source codec support and available encoders vary by browser.
      }
    }
    self.postMessage({ fallback: true });
    const { default: createFFmpegCore } = await import("./vendor/ffmpeg/ffmpeg-core.js");
    const ffmpeg = await createFFmpegCore();
    const { FS } = ffmpeg;
    FS.mkdir("/input");
    FS.mount(FS.filesystems.WORKERFS, { blobs: [{ name: "source", data: file }] }, "/input");
    const metadata = [];
    let diagnostic;
    ffmpeg.setLogger(({ type, message }) => {
      if (type === "stdout") metadata.push(message);
      if (type === "stderr" && message.trim()) diagnostic = message.trim();
    });
    ffmpeg.ffprobe("-v", "error", "-select_streams", "a", "-show_entries", "stream=index:stream_disposition=default",
      "-of", "json", "/input/source");
    if (diagnostic) throw new Error(diagnostic);
    const audioIndex = primaryAudioIndex(JSON.parse(metadata.join("\n")).streams);
    ffmpeg.reset();
    if (caption) FS.writeFile("/caption.png", new Uint8Array(await caption.arrayBuffer()));
    if (timedCaptions.length) {
      FS.mkdir("/captions");
      // Use a transparent PNG of the same dimensions for every gap in the caption track.
      if (ffmpeg.exec("-loglevel", "error", "-f", "lavfi", "-i",
        `color=black@0:s=${width}x${height},format=rgba`, "-frames:v", "1", "/captions/blank.png") !== 0) {
        throw new Error(diagnostic || "Could not prepare the timed captions.");
      }
      ffmpeg.reset();
      for (const [index, { image }] of timedCaptions.entries()) {
        FS.writeFile(`/captions/${index}.png`, new Uint8Array(await image.arrayBuffer()));
      }
      FS.writeFile("/captions/timeline.ffconcat", captionManifest(timedCaptions));
    }
    const duration = clip.end - clip.start;
    ffmpeg.setProgress(({ time }) => {
      if (time >= 0) reportProgress(Math.min(1, time / 1e6 / duration));
    });
    diagnostic = "";
    if (ffmpeg.exec("-loglevel", "error", ...encodeArgs(clip, Boolean(caption), audioIndex, sourceSize, timedCaptions.length > 0, frameRate)) !== 0) {
      throw new Error(diagnostic || "Could not encode the source recording.");
    }
    const bytes = FS.readFile("/clip.mp4");
    self.postMessage({ bytes }, [bytes.buffer]);
  } catch (error) {
    self.postMessage({ error: error.message });
  }
};

function reportProgress(progress) {
  self.postMessage({ progress });
}
