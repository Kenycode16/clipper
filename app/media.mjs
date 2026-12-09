export function drawFrame(canvas, video, crop, caption) {
  const { width, height } = canvas;
  const ctx = canvas.getContext("2d");
  if (video.readyState < 2) return;
  const scale = Math.max(width / video.videoWidth, height / video.videoHeight);
  const w = video.videoWidth * scale;
  const h = video.videoHeight * scale;
  ctx.drawImage(video, (width - w) * crop / 100, (height - h) / 2, w, h);
  drawCaption(canvas, caption);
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
