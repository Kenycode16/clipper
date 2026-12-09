export function drawFrame(canvas, video, crop, caption) {
  const { width, height } = canvas;
  const ctx = canvas.getContext("2d");
  if (video.readyState < 2) return;
  const scale = Math.max(width / video.videoWidth, height / video.videoHeight);
  const w = video.videoWidth * scale;
  const h = video.videoHeight * scale;
  ctx.drawImage(video, (width - w) * crop / 100, (height - h) / 2, w, h);
  if (!caption.trim()) return;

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
    video.addEventListener(event, () => { abort.abort(); resolve(); }, options);
    video.addEventListener("error", () => { abort.abort(); reject(new Error("Could not read the source video.")); }, options);
  });
}

export async function exportClip(video, canvas, clip, onProgress) {
  const audio = new AudioContext();
  let stream;
  let recorder;
  let animation;
  let finish;
  const stopAtEnd = () => finish?.();
  try {
    await audio.resume();
    if (video.error) throw new Error("Could not read the source video.");
    if (video.readyState < 2) await waitForVideo(video, "loadeddata");
    const source = audio.createMediaElementSource(video);
    const destination = audio.createMediaStreamDestination();
    source.connect(destination);

    video.currentTime = clip.start;
    if (video.seeking) await waitForVideo(video, "seeked");
    drawFrame(canvas, video, clip.crop, clip.caption);
    stream = canvas.captureStream(30);
    stream.addTrack(destination.stream.getAudioTracks()[0]);
    const mimeType = ["video/mp4", "video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm"]
      .find(type => MediaRecorder.isTypeSupported(type));
    recorder = new MediaRecorder(stream, { ...(mimeType && { mimeType }), videoBitsPerSecond: 5_000_000 });
    const chunks = [];
    const recorded = new Promise((resolve, reject) => {
      recorder.ondataavailable = ({ data }) => { if (data.size) chunks.push(data); };
      recorder.onstop = () => {
        const blob = new Blob(chunks, { type: recorder.mimeType });
        if (blob.size) resolve(blob);
        else reject(new Error("No video data was recorded."));
      };
      recorder.onerror = () => reject(new Error("Recording failed."));
      finish = () => {
        if (recorder.state !== "inactive") recorder.stop();
      };
    });
    recorder.start(250);
    const playback = video.play();
    video.addEventListener("ended", stopAtEnd);
    video.addEventListener("error", stopAtEnd);
    const frame = () => {
      if (video.currentTime >= clip.end || video.ended) {
        finish();
        return;
      }
      drawFrame(canvas, video, clip.crop, clip.caption);
      onProgress(Math.max(0, (video.currentTime - clip.start) / (clip.end - clip.start)));
      animation = requestAnimationFrame(frame);
    };
    animation = requestAnimationFrame(frame);
    const [, blob] = await Promise.all([playback, recorded]);
    if (video.error) throw new Error("The source video could not finish playing.");
    return blob;
  } finally {
    cancelAnimationFrame(animation);
    video.pause();
    video.removeEventListener("ended", stopAtEnd);
    video.removeEventListener("error", stopAtEnd);
    if (recorder?.state === "recording") recorder.stop();
    stream?.getTracks().forEach(track => track.stop());
    await audio.close();
  }
}
