import { drawCaption } from "./media.mjs";

export const width = 1080;
export const height = 1920;

export function canExport(canvas) {
  return typeof Worker === "function" && typeof WebAssembly === "object" && typeof canvas.toBlob === "function";
}

export function primaryAudioIndex(streams) {
  return streams.reduce((primary, stream) => {
    const preferred = stream.disposition?.default ?? 0;
    const current = primary?.disposition?.default ?? 0;
    return !primary || preferred > current ||
      (preferred === current && Number(stream.bit_rate || 0) > Number(primary.bit_rate || 0))
      ? stream : primary;
  }, null)?.index ?? null;
}

export function encodeArgs({ start, end, crop }, hasCaption, audioIndex) {
  const hasAudio = audioIndex !== null;
  const position = String(crop / 100);
  const framing = `crop=min(iw\\,ih*9/(16*sar)):min(ih\\,iw*sar*16/9):if(gt(dar\\,9/16)\\,(iw-ow)*${position}\\,(iw-ow)/2):if(lt(dar\\,9/16)\\,(ih-oh)*${position}\\,(ih-oh)/2)`;
  const portrait = `fps=30,trim=start=${start},setpts=PTS-STARTPTS,${framing},scale=${width}:${height},setsar=1`;
  return [
    "-copyts", "-start_at_zero", "-ss", String(start), "-noaccurate_seek", "-i", "/input/source",
    ...(hasCaption ? ["-i", "/caption.png"] : []),
    ...(!hasAudio ? ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"] : []),
    ...(hasCaption
      ? ["-filter_complex_threads", "1", "-filter_complex", `[0:v:0]${portrait}[portrait];[portrait][1:v:0]overlay[v]`, "-map", "[v]"]
      : ["-vf", portrait, "-map", "0:v:0"]),
    "-map", hasAudio ? `0:${audioIndex}` : hasCaption ? "2:a:0" : "1:a:0",
    ...(hasAudio ? ["-af", `atrim=start=${start},asetpts=PTS-${start}/TB,apad`] : []),
    "-t", String(end - start),
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "20", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-profile:a", "aac_low", "-ar", "48000", "-ac", "2", "-b:a", "160k",
    "-movflags", "+faststart", "/clip.mp4",
  ];
}

async function captionImage(caption, captionStyle) {
  if (!caption.trim()) return null;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  drawCaption(canvas, caption, captionStyle);
  const png = await new Promise(resolve => canvas.toBlob(resolve));
  if (!png) throw new Error("Could not render the caption.");
  return png;
}

export async function exportClip(file, clip, onProgress, onFallback) {
  const caption = await captionImage(clip.caption, clip.captionStyle);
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
      worker.postMessage({ file, clip, caption });
    });
    return new Blob([bytes], { type: "video/mp4" });
  } finally {
    worker.terminate();
  }
}
