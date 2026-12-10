const EDGE_THRESHOLD = 14;
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

function toLuma(rgba, width, height) {
  const luma = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < luma.length; i++, p += 4) {
    luma[i] = (54 * rgba[p] + 183 * rgba[p + 1] + 19 * rgba[p + 2]) >> 8;
  }
  return luma;
}

function isSkin(r, g, b) {
  return r > 95 && g > 40 && b > 20 && r > g && r > b && r - Math.min(g, b) > 15 && r - g > 15;
}

// Letterbox and pillarbox bars stay near black in every sampled frame.
function contentBounds(lumas, width, height) {
  const rowMax = new Float32Array(height);
  const colMax = new Float32Array(width);
  for (const luma of lumas) {
    const rows = new Float32Array(height);
    const cols = new Float32Array(width);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const value = luma[y * width + x];
        rows[y] += value;
        cols[x] += value;
      }
    }
    for (let y = 0; y < height; y++) rowMax[y] = Math.max(rowMax[y], rows[y] / width);
    for (let x = 0; x < width; x++) colMax[x] = Math.max(colMax[x], cols[x] / height);
  }
  const dark = value => value < 28;
  let top = 0, bottom = height, left = 0, right = width;
  while (top < height && dark(rowMax[top])) top++;
  while (bottom > top && dark(rowMax[bottom - 1])) bottom--;
  while (left < width && dark(colMax[left])) left++;
  while (right > left && dark(colMax[right - 1])) right--;
  if (bottom - top < height / 2 || right - left < width / 2) return { x: 0, y: 0, width, height };
  return { x: left, y: top, width: right - left, height: bottom - top };
}

function temporalActivity(lumas, size) {
  const mean = new Float32Array(size);
  for (const luma of lumas) for (let i = 0; i < size; i++) mean[i] += luma[i] / lumas.length;
  const activity = new Float32Array(size);
  for (const luma of lumas) for (let i = 0; i < size; i++) activity[i] += Math.abs(luma[i] - mean[i]) / lumas.length;
  return activity;
}

// Share of frames with a strong edge at each pixel: overlay borders persist while gameplay moves.
function edgePersistence(lumas, width, height) {
  const vertical = new Float32Array(width * height);
  const horizontal = new Float32Array(width * height);
  const step = 1 / lumas.length;
  for (const luma of lumas) {
    for (let y = 1; y < height - 1; y++) {
      for (let x = 1; x < width - 1; x++) {
        const i = y * width + x;
        if (Math.abs(luma[i + 1] - luma[i - 1]) > EDGE_THRESHOLD) vertical[i] += step;
        if (Math.abs(luma[i + width] - luma[i - width]) > EDGE_THRESHOLD) horizontal[i] += step;
      }
    }
  }
  return { vertical, horizontal };
}

function prefixAlong(map, width, height, alongRows) {
  const lines = alongRows ? height : width;
  const length = alongRows ? width : height;
  const sums = Array.from({ length: lines }, () => new Float32Array(length + 1));
  for (let line = 0; line < lines; line++) {
    const sum = sums[line];
    for (let i = 0; i < length; i++) {
      sum[i + 1] = sum[i] + map[alongRows ? line * width + i : i * width + line];
    }
  }
  return sums;
}

function candidateLines(sums, span, minLength, limit) {
  const strength = sums.map(sum => {
    let best = 0;
    for (let start = span.start; start + minLength <= span.end; start++) {
      best = Math.max(best, (sum[start + minLength] - sum[start]) / minLength);
    }
    return best;
  });
  return strength
    .map((value, index) => ({ value, index }))
    .filter(({ value, index }) => value >= 0.45
      && (strength[index - 1] ?? 0) <= value && (strength[index + 1] ?? 0) < value)
    .sort((a, b) => b.value - a.value)
    .slice(0, limit)
    .map(({ index }) => index);
}

function coverage(sums, line, from, to) {
  let best = 0;
  for (const nearby of [line - 1, line, line + 1]) {
    const sum = sums[nearby];
    if (sum) best = Math.max(best, (sum[to] - sum[from]) / (to - from));
  }
  return best;
}

function regionStats(rect, width, frames, activity) {
  let skin = 0, motion = 0;
  const count = rect.width * rect.height;
  for (let y = rect.y; y < rect.y + rect.height; y++) {
    for (let x = rect.x; x < rect.x + rect.width; x++) {
      const i = y * width + x;
      motion += activity[i];
      for (const frame of frames) {
        if (isSkin(frame[i * 4], frame[i * 4 + 1], frame[i * 4 + 2])) skin++;
      }
    }
  }
  return { skin: skin / (count * frames.length), motion: motion / count };
}

function findBorderedFacecam(frames, lumas, width, height, bounds, activity) {
  const { vertical, horizontal } = edgePersistence(lumas, width, height);
  const columnSums = prefixAlong(vertical, width, height, false);
  const rowSums = prefixAlong(horizontal, width, height, true);
  const columns = candidateLines(columnSums, { start: bounds.y, end: bounds.y + bounds.height },
    Math.max(3, Math.round(bounds.height * 0.1)), 14);
  const rows = candidateLines(rowSums, { start: bounds.x, end: bounds.x + bounds.width },
    Math.max(3, Math.round(bounds.width * 0.08)), 14);
  const left = bounds.x, right = bounds.x + bounds.width, top = bounds.y, bottom = bounds.y + bounds.height;
  const xs = [...new Set([left, ...columns, right])].sort((a, b) => a - b);
  const ys = [...new Set([top, ...rows, bottom])].sort((a, b) => a - b);
  const contentArea = bounds.width * bounds.height;
  const found = [];
  for (let a = 0; a < xs.length; a++) {
    for (let b = a + 1; b < xs.length; b++) {
      const x0 = xs[a], x1 = xs[b];
      const w = x1 - x0;
      if (w < bounds.width * 0.08 || w > bounds.width * 0.6) continue;
      for (let c = 0; c < ys.length; c++) {
        for (let d = c + 1; d < ys.length; d++) {
          const y0 = ys[c], y1 = ys[d];
          const h = y1 - y0;
          const area = w * h / contentArea;
          if (h < bounds.height * 0.1 || h > bounds.height * 0.65 || area < 0.012 || area > 0.3) continue;
          if (w / h < 0.5 || w / h > 2.8) continue;
          const sides = [
            x0 === left ? null : coverage(columnSums, x0, y0, y1),
            x1 === right ? null : coverage(columnSums, x1, y0, y1),
            y0 === top ? null : coverage(rowSums, y0, x0, x1),
            y1 === bottom ? null : coverage(rowSums, y1, x0, x1),
          ].filter(value => value !== null);
          if (sides.length < 2 || sides.some(value => value < 0.45)) continue;
          const edge = sides.reduce((sum, value) => sum + value, 0) / sides.length;
          const score = edge * (sides.length === 4 ? 1 : sides.length === 3 ? 0.95 : 0.85) - area * 0.3;
          found.push({ score, rect: { x: x0, y: y0, width: w, height: h } });
        }
      }
    }
  }
  // HUD panels and score counters have borders too, so take the best-framed box with
  // changing content and some skin tones, skipping boxes that mostly contain a panel already ruled out.
  found.sort((a, b) => b.score - a.score);
  const ruledOut = [];
  for (const { score, rect } of found.slice(0, 8)) {
    if (ruledOut.some(panel => overlap(panel, rect) > 0.5 * panel.width * panel.height)) continue;
    const inner = insetRect(rect, 1);
    const { skin, motion } = regionStats(inner, width, frames, activity);
    if (motion >= 0.5 && skin >= MIN_CAM_SKIN) return { rect: inner, confidence: clamp(score + Math.min(0.2, skin * 1.5), 0, 1), method: "border" };
    ruledOut.push(rect);
  }
  return null;
}

function overlap(a, b) {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

function insetRect(rect, pixels) {
  const dx = Math.min(pixels, Math.floor((rect.width - 1) / 2));
  const dy = Math.min(pixels, Math.floor((rect.height - 1) / 2));
  return { x: rect.x + dx, y: rect.y + dy, width: rect.width - 2 * dx, height: rect.height - 2 * dy };
}

// Borderless or keyed cameras: the corner with the most skin-toned pixels.
function findCornerFacecam(frames, width, bounds, activity) {
  const w = Math.round(bounds.width * 0.26);
  const h = Math.round(Math.min(bounds.height * 0.4, w * 0.75));
  const corners = [
    [bounds.x, bounds.y], [bounds.x + bounds.width - w, bounds.y],
    [bounds.x, bounds.y + bounds.height - h], [bounds.x + bounds.width - w, bounds.y + bounds.height - h],
  ].map(([x, y]) => ({ x, y, width: w, height: h }));
  const whole = regionStats(bounds, width, frames, activity).skin;
  const ranked = corners.map(rect => ({ rect, ...regionStats(rect, width, frames, activity) }))
    .sort((a, b) => b.skin - a.skin);
  const [best] = ranked;
  if (best.skin < 0.08 || best.skin < whole * 1.8 || best.motion < 0.5) return null;
  return { rect: best.rect, confidence: clamp(0.25 + best.skin, 0, 0.45), method: "skin" };
}

function normalize(rect, width, height) {
  return { x: rect.x / width, y: rect.y / height, width: rect.width / width, height: rect.height / height };
}

// frames: RGBA pixel arrays of the same small size, sampled across the recording.
export function analyzeFrames(frames, width, height) {
  if (!frames.length) return null;
  const lumas = frames.map(frame => toLuma(frame, width, height));
  const bounds = contentBounds(lumas, width, height);
  const activity = temporalActivity(lumas, width * height);
  const found = findBorderedFacecam(frames, lumas, width, height, bounds, activity)
    ?? findCornerFacecam(frames, width, bounds, activity);
  const columns = new Float32Array(width);
  for (let y = bounds.y; y < bounds.y + bounds.height; y++) {
    for (let x = bounds.x; x < bounds.x + bounds.width; x++) {
      const inside = found && x >= found.rect.x && x < found.rect.x + found.rect.width
        && y >= found.rect.y && y < found.rect.y + found.rect.height;
      if (!inside) columns[x] += activity[y * width + x];
    }
  }
  return {
    bounds: normalize(bounds, width, height),
    facecam: found && { ...found, rect: normalize(found.rect, width, height) },
    activity: Array.from(columns, value => value / bounds.height),
  };
}

export function motionStats(before, after, width, height, analysis) {
  const bounds = analysis?.bounds ?? { x: 0, y: 0, width: 1, height: 1 };
  const face = analysis?.facecam?.rect;
  const box = rect => rect && {
    x0: Math.floor(rect.x * width), x1: Math.ceil((rect.x + rect.width) * width),
    y0: Math.floor(rect.y * height), y1: Math.ceil((rect.y + rect.height) * height),
  };
  const content = box(bounds), cam = box(face);
  let game = 0, gameCount = 0, faceDiff = 0, faceCount = 0;
  for (let y = content.y0; y < content.y1; y++) {
    for (let x = content.x0; x < content.x1; x++) {
      const p = (y * width + x) * 4;
      const diff = (Math.abs(before[p] - after[p]) * 54 + Math.abs(before[p + 1] - after[p + 1]) * 183
        + Math.abs(before[p + 2] - after[p + 2]) * 19) / 256;
      if (cam && x >= cam.x0 && x < cam.x1 && y >= cam.y0 && y < cam.y1) {
        faceDiff += diff;
        faceCount++;
      } else {
        game += diff;
        gameCount++;
      }
    }
  }
  return { gameplay: gameCount ? game / gameCount : 0, facecam: faceCount ? faceDiff / faceCount : null };
}

// Start of the window of `size` cells with the most weight, preferring the middle on ties.
export function bestWindow(weights, from, to, size) {
  const span = to - from;
  if (size >= span) return from + (span - size) / 2;
  const center = from + (span - size) / 2;
  const cells = Math.floor(size);
  let sum = 0;
  for (let i = from; i < from + cells; i++) sum += weights[i] ?? 0;
  let best = { start: center, sum: -1 };
  for (let start = from; start + cells <= to; start++) {
    if (start > from) sum += (weights[start + cells - 1] ?? 0) - (weights[start - 1] ?? 0);
    if (sum > best.sum + 1e-6 || (Math.abs(sum - best.sum) <= 1e-6 && Math.abs(start - center) < Math.abs(best.start - center))) {
      best = { start, sum };
    }
  }
  return best.sum > 1e-6 || weights.some(weight => weight < 0) ? best.start : center;
}

// Smallest split-pane zoom whose crop fits inside `rect` (source pixels), positioned around the focus point.
export const MAX_ZOOM = 1600;
const MIN_CAM_SKIN = 0.02;

export function fitRegion(rect, sourceWidth, sourceHeight, pane, focus = {}) {
  const aspect = pane.width / pane.height;
  const base = Math.max(pane.width / sourceWidth, pane.height / sourceHeight);
  const wanted = Math.min(rect.width, rect.height * aspect);
  const zoom = clamp(Math.ceil(100 * pane.width / (base * wanted) / 5 - 1e-9) * 5, 100, MAX_ZOOM);
  const scale = base * zoom / 100;
  const w = Math.min(sourceWidth, pane.width / scale);
  const h = Math.min(sourceHeight, pane.height / scale);
  const place = (target, start, length, crop, total) => {
    const offset = clamp(clamp(target - crop / 2, start, start + length - crop), 0, total - crop);
    return total > crop + 1e-6 ? Math.round(offset / (total - crop) * 100) : 50;
  };
  return {
    zoom,
    x: place(focus.x ?? rect.x + rect.width / 2, rect.x, rect.width, w, sourceWidth),
    y: place(focus.y ?? rect.y + rect.height / 2, rect.y, rect.height, h, sourceHeight),
  };
}

function toSource(rect, sourceWidth, sourceHeight) {
  return { x: rect.x * sourceWidth, y: rect.y * sourceHeight, width: rect.width * sourceWidth, height: rect.height * sourceHeight };
}

// Columns under `avoid` get a negative weight, so the window keeps it out of frame when there is room.
function activityFocus(analysis, crop, sourceWidth, avoid) {
  const cells = analysis.activity.length;
  const bounds = analysis.bounds;
  const from = Math.round(bounds.x * cells);
  const to = Math.round((bounds.x + bounds.width) * cells);
  const size = crop / sourceWidth * cells;
  let weights = analysis.activity;
  if (avoid) {
    const penalty = -1 - weights.reduce((sum, weight) => sum + Math.max(0, weight), 0);
    const margin = Math.ceil(cells * 0.01);
    const start = Math.floor(avoid.x * cells) - margin, end = Math.ceil((avoid.x + avoid.width) * cells) + margin;
    weights = weights.map((weight, i) => i >= start && i < end ? penalty : weight);
  }
  return (bestWindow(weights, from, to, size) + size / 2) / cells * sourceWidth;
}

// Framing for a 9:16 canvas: split layout when a facecam was found, otherwise a crop that follows the action.
export function autoFraming(analysis, sourceWidth, sourceHeight, panes, canvas, minConfidence = 0) {
  if (!analysis) return null;
  const content = toSource(analysis.bounds, sourceWidth, sourceHeight);
  const visible = Math.min(sourceWidth, sourceHeight * canvas.width / canvas.height);
  const singleFocus = activityFocus(analysis, visible, sourceWidth);
  const crop = sourceWidth > visible + 1e-6
    ? Math.round(clamp((singleFocus - visible / 2) / (sourceWidth - visible), 0, 1) * 100)
    : 50;
  const facecam = analysis.facecam && analysis.facecam.confidence >= minConfidence ? analysis.facecam : null;
  if (!facecam) return { layout: "single", crop };
  const gameplayBase = fitRegion(content, sourceWidth, sourceHeight, panes.gameplay);
  const scale = Math.max(panes.gameplay.width / sourceWidth, panes.gameplay.height / sourceHeight) * gameplayBase.zoom / 100;
  const gameplayFocus = activityFocus(analysis, Math.min(sourceWidth, panes.gameplay.width / scale), sourceWidth, facecam.rect);
  return {
    layout: "split",
    crop,
    facecam: fitRegion(toSource(facecam.rect, sourceWidth, sourceHeight), sourceWidth, sourceHeight, panes.facecam),
    gameplay: fitRegion(content, sourceWidth, sourceHeight, panes.gameplay, { x: gameplayFocus }),
  };
}

export function describeCorner(rect) {
  const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
  const vertical = y < 1 / 3 ? "top" : y > 2 / 3 ? "bottom" : "middle";
  const horizontal = x < 1 / 3 ? "left" : x > 2 / 3 ? "right" : "center";
  return vertical === "middle" && horizontal === "center" ? "center" : `${vertical}-${horizontal}`.replace("middle-", "").replace("-center", "");
}
