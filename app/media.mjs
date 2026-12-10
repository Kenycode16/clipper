import { captionAt, captionDirection } from "./captions.mjs";

export function framingAxis(sourceWidth, sourceHeight, width, height) {
  const difference = sourceWidth * height - sourceHeight * width;
  return difference > 0 ? "horizontal" : difference < 0 ? "vertical" : null;
}

const graphemes = typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
  : null;

function wrapCaption(caption, fits) {
  return caption.trim().split("\n").flatMap(paragraph => {
    const lines = [];
    let line = "";
    for (const word of paragraph.trim().split(/\s+/u)) {
      if (line) {
        if (fits(`${line} ${word}`)) {
          line += ` ${word}`;
          continue;
        }
        lines.push(line);
        line = "";
      }
      if (fits(word)) {
        line = word;
      } else {
        for (const { segment } of graphemes?.segment(word) ?? Array.from(word, segment => ({ segment }))) {
          if (line && !fits(line + segment)) {
            lines.push(line);
            line = "";
          }
          line += segment;
        }
      }
    }
    return [...lines, line];
  });
}

export function coverFrame({ width, height }, sourceWidth, sourceHeight, crop) {
  const scale = Math.max(width / sourceWidth, height / sourceHeight);
  const w = sourceWidth * scale;
  const h = sourceHeight * scale;
  const axis = framingAxis(sourceWidth, sourceHeight, width, height);
  return [
    axis === "horizontal" ? (width - w) * crop / 100 : (width - w) / 2,
    axis === "vertical" ? (height - h) * crop / 100 : (height - h) / 2,
    w,
    h,
  ];
}

export function splitPanes({ width, height }) {
  const boundary = Math.round(height / 3);
  return {
    facecam: { width, height: boundary, top: 0 },
    gameplay: { width, height: height - boundary, top: boundary },
  };
}

export function splitFrame(canvas, sourceWidth, sourceHeight, { facecam, gameplay }) {
  const { width } = canvas;
  const panes = splitPanes(canvas);
  return [[panes.facecam, facecam], [panes.gameplay, gameplay]].map(([{ top, height: paneHeight }, region]) => {
    const scale = Math.max(width / sourceWidth, paneHeight / sourceHeight) * region.zoom / 100;
    const w = Math.min(sourceWidth, width / scale);
    const h = Math.min(sourceHeight, paneHeight / scale);
    return {
      source: [(sourceWidth - w) * region.x / 100, (sourceHeight - h) * region.y / 100, w, h],
      destination: [0, top, width, paneHeight],
    };
  });
}

export function drawLayout(canvas, sourceWidth, sourceHeight, clip, draw) {
  if (clip.layout === "split") {
    for (const { source, destination } of splitFrame(canvas, sourceWidth, sourceHeight, clip)) {
      draw(...source, ...destination);
    }
  } else {
    draw(...coverFrame(canvas, sourceWidth, sourceHeight, clip.crop));
  }
}

export function drawCaption(canvas, caption, captionStyle = "outline") {
  const { width, height } = canvas;
  const ctx = canvas.getContext("2d");
  if (!caption.trim()) return;

  ctx.direction = captionDirection(caption);
  let font = Math.max(1, Math.round(width * 0.057));
  const setFont = () => {
    ctx.font = `800 ${font}px system-ui, "Noto Sans Arabic", "Segoe UI", "DejaVu Sans", Arial, sans-serif`;
  };
  setFont();
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.lineJoin = "round";
  ctx.strokeStyle = "#11121a";
  const lastBaseline = height * 0.77;
  const fits = text => ctx.measureText(text).width <= width * 0.8;
  let lines = wrapCaption(caption, fits);
  const fitsVertically = () => font * ((lines.length - 1) * 1.25 + 0.75) <= lastBaseline - height * 0.1;
  if (!fitsVertically()) {
    const reflowed = caption.replace(/\n/g, " ");
    lines = wrapCaption(reflowed, fits);
    while (!fitsVertically() && font > 1) {
      font = Math.floor(font * 0.9);
      setFont();
      lines = wrapCaption(reflowed, fits);
    }
  }
  ctx.lineWidth = font * 0.17;
  const spacing = font * 1.25;
  const firstBaseline = lastBaseline - (lines.length - 1) * spacing;
  if (captionStyle === "box") {
    const boxWidth = Math.max(...lines.map(text => ctx.measureText(text).width)) + font;
    ctx.fillStyle = "#11121a";
    ctx.fillRect((width - boxWidth) / 2, firstBaseline - font * 0.75, boxWidth, lastBaseline - firstBaseline + font * 1.5);
  }
  ctx.fillStyle = "#fff";
  lines.forEach((text, i) => {
    const y = firstBaseline + i * spacing;
    if (captionStyle !== "box") ctx.strokeText(text, width / 2, y);
    ctx.fillText(text, width / 2, y);
  });
}

export function drawFrame(canvas, video, clip) {
  const ctx = canvas.getContext("2d");
  if (video.readyState < 2) return;
  drawLayout(canvas, video.videoWidth, video.videoHeight, clip, (...rect) => ctx.drawImage(video, ...rect));
  drawCaption(canvas, captionAt(clip, video.currentTime), clip.captionStyle);
}

function waitForVideo(video, event) {
  return new Promise((resolve, reject) => {
    const abort = new AbortController();
    const options = { signal: abort.signal, once: true };
    const fail = () => { abort.abort(); reject(new Error("Could not read the source video.")); };
    video.addEventListener(event, () => { abort.abort(); resolve(); }, options);
    video.addEventListener("error", fail, options);
    video.addEventListener("emptied", fail, options);
  });
}

export async function resolveVideoDuration(video) {
  if (video.duration !== Infinity) return video.duration;
  const { currentSrc, currentTime } = video;
  // WebM recorded without a duration can reveal it once the browser seeks to the end.
  video.currentTime = 1e10;
  try {
    if (video.seeking) await waitForVideo(video, "seeked");
    return video.duration;
  } finally {
    if (video.currentSrc === currentSrc && !video.error) video.currentTime = currentTime;
  }
}
