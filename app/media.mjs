export function drawFrame(canvas, video, crop, caption) {
  const ctx = canvas.getContext("2d");
  if (video.readyState < 2) return;
  ctx.drawImage(video, ...coverFrame(canvas, video.videoWidth, video.videoHeight, crop));
  drawCaption(canvas, caption);
}

export function coverFrame({ width, height }, sourceWidth, sourceHeight, crop) {
  const scale = Math.max(width / sourceWidth, height / sourceHeight);
  const w = sourceWidth * scale;
  const h = sourceHeight * scale;
  return [(width - w) * crop / 100, (height - h) / 2, w, h];
}

export function drawCaption(canvas, caption) {
  if (!caption.trim()) return;

  const { width, height } = canvas;
  const ctx = canvas.getContext("2d");
  const font = Math.round(width * 0.057);
  ctx.font = `800 ${font}px system-ui, sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.lineJoin = "round";
  ctx.lineWidth = font * 0.17;
  ctx.strokeStyle = "#11121a";
  ctx.fillStyle = "#fff";
  const lines = [];
  let line = "";
  for (const char of caption.trim()) {
    if (char === "\n" || ctx.measureText(line + char).width > width * 0.84) {
      if (char !== "\n" && line.includes(" ") && char !== " ") {
        const space = line.lastIndexOf(" ");
        lines.push(line.slice(0, space));
        line = line.slice(space + 1) + char;
      } else {
        lines.push(line.trim());
        line = char.trimStart();
      }
    } else {
      line += char;
    }
  }
  lines.push(line.trim());
  lines.forEach((text, i) => {
    const y = height * 0.82 - (lines.length - 1 - i) * font * 1.25;
    ctx.strokeText(text, width / 2, y);
    ctx.fillText(text, width / 2, y);
  });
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
