import { preferredAudioTrack } from "./audio-track.mjs";
import { drawCaption, fitSplitCrop, paneBackground, splitPanes } from "./media.mjs";

export const width = 1080;
export const height = 1920;

export function canExport(canvas) {
  return typeof Worker === "function" && typeof WebAssembly === "object" && typeof canvas.toBlob === "function";
}

export function primaryAudioIndex(streams) {
  return preferredAudioTrack(streams, stream => stream.disposition?.default)?.index ?? null;
}

function scaleBeforeCrop(start, size, sourceSize, outputSize) {
  // Retain two neighboring samples for the bicubic scaler.
  const from = Math.max(0, Math.floor(start) - 2);
  const extent = Math.min(sourceSize, Math.ceil(start + size) + 2) - from;
  const scaled = Math.ceil(extent * outputSize / size);
  const offset = Math.round((start - from) * scaled / extent);
  return { from, extent, scaled, offset };
}

function splitFilters(clip, timing, sourceSize) {
  const { facecam, gameplay } = splitPanes({ width, height });
  const filters = [[facecam, clip.facecam], [gameplay, clip.gameplay]].map(([pane, region], i) => {
    if (region.rect) {
      const { width: sourceWidth, height: sourceHeight } = sourceSize;
      const { source: [x, y, w, h], destination: [left, top, drawWidth, drawHeight], background } =
        fitSplitCrop(pane, sourceWidth, sourceHeight, region.rect);
      const horizontal = scaleBeforeCrop(x, w, sourceWidth, drawWidth);
      const vertical = scaleBeforeCrop(y, h, sourceHeight, drawHeight);
      const pad = background ? `,pad=${pane.width}:${pane.height}:${left}:${top - pane.top}:color=0x${paneBackground.slice(1)}` : "";
      return `[src${i}]scale=${sourceWidth}:${sourceHeight},format=yuv444p,crop=${horizontal.extent}:${vertical.extent}:${horizontal.from}:${vertical.from}:exact=1,scale=${horizontal.scaled}:${vertical.scaled},crop=${drawWidth}:${drawHeight}:${horizontal.offset}:${vertical.offset}:exact=1${pad},format=yuv420p,setsar=1[pane${i}]`;
    }
    const aspect = `${pane.width}/${pane.height}`;
    const zoom = 100 / region.zoom;
    const w = `max(1\\,min(iw\\,ih*(${aspect})/sar)*${zoom})`;
    const h = `max(1\\,min(ih\\,iw*sar/(${aspect}))*${zoom})`;
    return `[src${i}]crop=${w}:${h}:(iw-ow)*${region.x / 100}:(ih-oh)*${region.y / 100}:exact=1,scale=${pane.width}:${pane.height},setsar=1[pane${i}]`;
  });
  return `[0:v:0]${timing},split[src0][src1];${filters.join(";")};[pane0][pane1]vstack[portrait]`;
}

export function encodeArgs(clip, hasCaption, audioIndex, hasTimedCaptions = false, frameRate = 30, sourceSize) {
  const { start, end, crop, layout, single } = clip;
  const hasAudio = audioIndex !== null;
  const position = String(crop / 100);
  const cropWidth = "min(iw\\,ih*9/(16*sar))";
  const cropHeight = "min(ih\\,iw*sar*16/9)";
  const framing = single
    ? `crop=max(1\\,${cropWidth}*${100 / single.zoom}):max(1\\,${cropHeight}*${100 / single.zoom}):(iw-ow)*${single.x / 100}:(ih-oh)*${single.y / 100}:exact=1`
    : `crop=${cropWidth}:${cropHeight}:if(gt(dar\\,9/16)\\,(iw-ow)*${position}\\,(iw-ow)/2):if(lt(dar\\,9/16)\\,(ih-oh)*${position}\\,(ih-oh)/2)`;
  const timing = `fps=${frameRate},trim=start=${start},setpts=PTS-STARTPTS`;
  const portrait = `${timing},${framing},scale=${width}:${height},setsar=1`;
  const split = layout === "split";
  const graph = split ? splitFilters(clip, timing, sourceSize) : `[0:v:0]${portrait}[portrait]`;
  const hasOverlay = hasCaption || hasTimedCaptions;
  return [
    "-copyts", "-start_at_zero", "-ss", String(start), "-noaccurate_seek", "-i", "/input/source",
    ...(hasCaption ? ["-i", "/caption.png"] : []),
    ...(hasTimedCaptions ? ["-f", "concat", "-safe", "0", "-i", "/captions/timeline.ffconcat"] : []),
    ...(!hasAudio ? ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"] : []),
    ...(split || hasOverlay
      ? ["-filter_complex_threads", "1", "-filter_complex", hasOverlay ? `${graph};[portrait][1:v:0]overlay[v]` : graph,
        "-map", hasOverlay ? "[v]" : "[portrait]"]
      : ["-vf", portrait, "-map", "0:v:0"]),
    "-map", hasAudio ? `0:${audioIndex}` : hasOverlay ? "2:a:0" : "1:a:0",
    ...(hasAudio ? ["-af", `atrim=start=${start},asetpts=PTS-${start}/TB,apad`] : []),
    "-t", String(end - start),
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "20", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-profile:a", "aac_low", "-ar", "48000", "-ac", "2", "-b:a", "160k",
    "-movflags", "+faststart", "/clip.mp4",
  ];
}

async function captionImage(caption, clip) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  drawCaption(canvas, caption, clip.captionStyle, clip.captionPosition);
  const png = await new Promise(resolve => canvas.toBlob(resolve));
  if (!png) throw new Error("Could not render the caption.");
  return png;
}

export function captionTimeline(clip) {
  return (clip.captionCues ?? []).flatMap(cue => {
    const start = Math.max(clip.start, cue.start) - clip.start;
    const end = Math.min(clip.end, cue.end) - clip.start;
    return start < end ? [{ start, end, text: cue.text }] : [];
  });
}

export function captionManifest(cues) {
  const lines = ["ffconcat version 1.0"];
  let previous = 0;
  const append = (name, duration) => {
    lines.push(`file '${name}.png'`, "option framerate 1000");
    if (duration !== undefined) lines.push(`duration ${(duration / 1000).toFixed(3)}`);
  };
  for (const [index, cue] of cues.entries()) {
    const start = Math.round(cue.start * 1000), end = Math.round(cue.end * 1000);
    if (end <= start) continue;
    if (start > previous) append("blank", start - previous);
    append(index, end - start);
    previous = end;
  }
  append("blank");
  return `${lines.join("\n")}\n`;
}

export async function exportClip(file, clip, onProgress, onFallback, frameRate = 30, sourceSize) {
  const timedCaptions = [];
  for (const { text, ...timing } of captionTimeline(clip)) {
    timedCaptions.push({ ...timing, image: await captionImage(text, clip) });
  }
  const caption = !clip.captionCues?.length && clip.caption.trim()
    ? await captionImage(clip.caption, clip) : null;
  const worker = new Worker(new URL("./export-worker.mjs", import.meta.url), { type: "module" });
  try {
    const bytes = await new Promise((resolve, reject) => {
      worker.onmessage = ({ data }) => {
        if (data.error) reject(new Error(data.error));
        else if (data.bytes) resolve(data.bytes);
        else if (data.fallback) onFallback();
        else onProgress(data.progress);
      };
      worker.onerror = event => reject(new Error(event.message || "Could not start the export worker."));
      worker.postMessage({ file, clip, caption, timedCaptions, frameRate, sourceSize });
    });
    return new Blob([bytes], { type: "video/mp4" });
  } finally {
    worker.terminate();
  }
}
