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

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

export const defaultCaptionPosition = { x: 50, y: 77 };

export function dragCaptionPosition(canvas, bounds, initial, dx, dy) {
  const move = (anchor, start, size, length, saved, delta) => {
    if (!delta) return saved;
    const min = anchor - start;
    const max = length - size + min;
    const percent = pixels => pixels * 100 / length;
    const next = clamp(Math.round(percent(anchor + delta)), percent(min), percent(max));
    return delta > 0 ? Math.max(saved, next) : Math.min(saved, next);
  };
  return {
    x: move(bounds.x, bounds.left, bounds.width, canvas.width, initial.x, dx),
    y: move(bounds.y, bounds.top, bounds.height, canvas.height, initial.y, dy),
  };
}

export function singleRegion(canvas, sourceWidth, sourceHeight, clip) {
  if (clip.single) return clip.single;
  const axis = framingAxis(sourceWidth, sourceHeight, canvas.width, canvas.height);
  return {
    zoom: 100,
    x: axis === "horizontal" ? clip.crop : 50,
    y: axis === "vertical" ? clip.crop : 50,
  };
}

function scaledSize({ width, height }, sourceWidth, sourceHeight, zoom) {
  const scale = Math.max(width / sourceWidth, height / sourceHeight) * zoom / 100;
  return [sourceWidth * scale, sourceHeight * scale];
}

export function panRegion(pane, sourceWidth, sourceHeight, region, dx, dy) {
  const [w, h] = scaledSize(pane, sourceWidth, sourceHeight, region.zoom);
  const pan = (position, delta, overflow) => overflow > 1e-6
    ? clamp(position - delta * 100 / overflow, 0, 100)
    : position;
  return {
    ...region,
    x: pan(region.x, dx, w - pane.width),
    y: pan(region.y, dy, h - pane.height),
  };
}

export function zoomRegion(pane, sourceWidth, sourceHeight, region, requestedZoom, maxZoom, anchor) {
  const zoom = clamp(requestedZoom, 100, maxZoom);
  if (zoom === region.zoom) return region;
  const [w, h] = scaledSize(pane, sourceWidth, sourceHeight, region.zoom);
  const ratio = zoom / region.zoom;
  const place = (position, point, size, viewport) => {
    const overflow = size * ratio - viewport;
    if (overflow <= 1e-6) return position;
    const offset = Math.max(0, size - viewport) * position / 100;
    return clamp(((offset + point) * ratio - point) * 100 / overflow, 0, 100);
  };
  return {
    zoom,
    x: place(region.x, anchor.x, w, pane.width),
    y: place(region.y, anchor.y, h, pane.height),
  };
}

export function cornerZoom(pane, zoom, corner, dx, dy) {
  const x = pane.width / 2 * (corner.endsWith("e") ? 1 : -1);
  const y = pane.height / 2 * (corner.startsWith("s") ? 1 : -1);
  return zoom * (1 + (x * dx + y * dy) / (x * x + y * y));
}

function coverFrame({ width, height }, sourceWidth, sourceHeight, { zoom, x, y }) {
  const [w, h] = scaledSize({ width, height }, sourceWidth, sourceHeight, zoom);
  return [
    (width - w) * x / 100 || 0,
    (height - h) * y / 100 || 0,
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

const minCropSize = 0.01;
export const paneBackground = "#121a0e";

function splitSourceRect(pane, sourceWidth, sourceHeight, region) {
  if (region.rect) {
    const { x, y, w, h } = region.rect;
    return [x * sourceWidth, y * sourceHeight, w * sourceWidth, h * sourceHeight];
  }
  const scale = Math.max(pane.width / sourceWidth, pane.height / sourceHeight) * region.zoom / 100;
  const w = Math.min(sourceWidth, pane.width / scale);
  const h = Math.min(sourceHeight, pane.height / scale);
  return [(sourceWidth - w) * region.x / 100, (sourceHeight - h) * region.y / 100, w, h];
}

export function fitSplitCrop(pane, sourceWidth, sourceHeight, rect) {
  const [x, y, boxWidth, boxHeight] = splitSourceRect(pane, sourceWidth, sourceHeight, { rect });
  const aspect = pane.width / pane.height;
  const w = Math.min(sourceWidth, Math.max(boxWidth, boxHeight * aspect));
  const h = Math.min(sourceHeight, Math.max(boxHeight, boxWidth / aspect));
  const left = clamp(x + (boxWidth - w) / 2, 0, sourceWidth - w);
  const top = clamp(y + (boxHeight - h) / 2, 0, sourceHeight - h);
  const scale = Math.min(pane.width / w, pane.height / h);
  const drawWidth = Math.max(1, Math.round(w * scale));
  const drawHeight = Math.max(1, Math.round(h * scale));
  return {
    source: [left, top, w, h],
    destination: [
      Math.floor((pane.width - drawWidth) / 2),
      pane.top + Math.floor((pane.height - drawHeight) / 2),
      drawWidth, drawHeight,
    ],
    ...(drawWidth !== pane.width || drawHeight !== pane.height
      ? { background: [0, pane.top, pane.width, pane.height] } : {}),
  };
}

export function splitRegionRect(pane, sourceWidth, sourceHeight, region) {
  if (region.rect) return region.rect;
  const [x, y, w, h] = splitSourceRect(pane, sourceWidth, sourceHeight, region);
  return { x: x / sourceWidth, y: y / sourceHeight, w: w / sourceWidth, h: h / sourceHeight };
}

export function moveCropRect(rect, dx, dy) {
  return { ...rect, x: clamp(rect.x + dx, 0, 1 - rect.w), y: clamp(rect.y + dy, 0, 1 - rect.h) };
}

export function resizeCropRect(rect, handle, dx, dy) {
  const right = rect.x + rect.w;
  const bottom = rect.y + rect.h;
  const x = handle.includes("w") && dx ? clamp(rect.x + dx, 0, right - Math.min(minCropSize, rect.w)) : rect.x;
  const y = handle.includes("n") && dy ? clamp(rect.y + dy, 0, bottom - Math.min(minCropSize, rect.h)) : rect.y;
  const w = handle.includes("e") && dx ? clamp(rect.w + dx, Math.min(minCropSize, rect.w), 1 - rect.x) : x === rect.x ? rect.w : right - x;
  const h = handle.includes("s") && dy ? clamp(rect.h + dy, Math.min(minCropSize, rect.h), 1 - rect.y) : y === rect.y ? rect.h : bottom - y;
  return { x, y, w, h };
}

export function zoomCropRect(rect, factor, anchor = { x: 0.5, y: 0.5 }) {
  const scale = clamp(1 / factor, Math.min(1, minCropSize / Math.min(rect.w, rect.h)), 1 / Math.max(rect.w, rect.h));
  const w = rect.w * scale;
  const h = rect.h * scale;
  return moveCropRect({ ...rect, w, h }, (rect.w - w) * anchor.x, (rect.h - h) * anchor.y);
}

function placeSplitCrop(rect, sourceWidth, sourceHeight, [x, y, w, h], left, top) {
  const place = (current, size, length, fittedSize, fittedStart, requested) => {
    const limit = length - fittedSize;
    const start = clamp(requested, 0, limit);
    if (start === fittedStart || !limit) return current;
    const center = (start + (fittedSize - size * length) / 2) / length;
    if (start === 0) return Math.min(current, center);
    if (start === limit) return Math.max(current, center);
    return center;
  };
  return {
    ...rect,
    x: place(rect.x, rect.w, sourceWidth, w, x, left),
    y: place(rect.y, rect.h, sourceHeight, h, y, top),
  };
}

export function panSplitCrop(pane, sourceWidth, sourceHeight, rect, dx, dy) {
  const { source, destination: [, , width, height] } = fitSplitCrop(pane, sourceWidth, sourceHeight, rect);
  const [x, y, w, h] = source;
  return placeSplitCrop(rect, sourceWidth, sourceHeight, source, x - dx * w / width, y - dy * h / height);
}

export function zoomSplitCrop(pane, sourceWidth, sourceHeight, rect, factor, anchor) {
  const next = zoomCropRect(rect, factor);
  if (next.w === rect.w && next.h === rect.h) return rect;
  const before = fitSplitCrop(pane, sourceWidth, sourceHeight, rect);
  const after = fitSplitCrop(pane, sourceWidth, sourceHeight, next);
  const position = ({ source: [x, y, w, h], destination: [left, top, width, height] }) => [
    x + clamp((anchor.x - left) / width, 0, 1) * w,
    y + clamp((anchor.y + pane.top - top) / height, 0, 1) * h,
  ];
  const [fromX, fromY] = position(before);
  const [toX, toY] = position(after);
  return placeSplitCrop(next, sourceWidth, sourceHeight, after.source,
    after.source[0] + fromX - toX, after.source[1] + fromY - toY);
}

export function splitFrame(canvas, sourceWidth, sourceHeight, { facecam, gameplay }) {
  const panes = splitPanes(canvas);
  return [[panes.facecam, facecam], [panes.gameplay, gameplay]].map(([pane, region]) => region.rect
    ? fitSplitCrop(pane, sourceWidth, sourceHeight, region.rect)
    : { source: splitSourceRect(pane, sourceWidth, sourceHeight, region), destination: [0, pane.top, pane.width, pane.height] });
}

export function drawLayout(canvas, sourceWidth, sourceHeight, clip, draw) {
  if (clip.layout === "split") {
    for (const { source, destination, background } of splitFrame(canvas, sourceWidth, sourceHeight, clip)) {
      if (background) {
        const context = canvas.getContext("2d");
        context.fillStyle = paneBackground;
        context.fillRect(...background);
      }
      draw(...source, ...destination);
    }
  } else {
    draw(...coverFrame(canvas, sourceWidth, sourceHeight, singleRegion(canvas, sourceWidth, sourceHeight, clip)));
  }
}

export function drawCaption(canvas, caption, captionStyle = "outline", position = defaultCaptionPosition) {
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
  const fits = text => ctx.measureText(text).width <= width * 0.8;
  let lines = wrapCaption(caption, fits);
  const fitsVertically = () => font * ((lines.length - 1) * 1.25 + 0.75) <= height * 0.67;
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
  const boxWidth = Math.max(...lines.map(text => ctx.measureText(text).width)) + font;
  const boxHeight = (lines.length - 1) * spacing + font * 1.5;
  const x = clamp(width * position.x / 100, boxWidth / 2, width - boxWidth / 2);
  const lastBaseline = clamp(height * position.y / 100, boxHeight - font * 0.75, height - font * 0.75);
  const firstBaseline = lastBaseline - (lines.length - 1) * spacing;
  const left = x - boxWidth / 2;
  const top = firstBaseline - font * 0.75;
  if (captionStyle === "box") {
    ctx.fillStyle = "#11121a";
    ctx.fillRect(left, top, boxWidth, boxHeight);
  }
  ctx.fillStyle = "#fff";
  lines.forEach((text, i) => {
    const y = firstBaseline + i * spacing;
    if (captionStyle !== "box") ctx.strokeText(text, x, y);
    ctx.fillText(text, x, y);
  });
  return { x, y: lastBaseline, left, top, width: boxWidth, height: boxHeight };
}

export function drawFrame(canvas, video, clip) {
  const ctx = canvas.getContext("2d");
  if (video.readyState < 2) return;
  drawLayout(canvas, video.videoWidth, video.videoHeight, clip, (...rect) => ctx.drawImage(video, ...rect));
  return drawCaption(canvas, captionAt(clip, video.currentTime), clip.captionStyle, clip.captionPosition);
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
