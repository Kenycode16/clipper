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

export async function exportClip(video, canvas, clip, onProgress) {
  const audio = new AudioContext();
  let stream;
  let recorder;
  let animation;
  let finish;
  const stopAtEnd = () => finish?.();
  try {
    const source = audio.createMediaElementSource(video);
    const destination = audio.createMediaStreamDestination();
    source.connect(destination);

    video.currentTime = clip.start;
    // Safari requires both calls before the export click's activation is lost.
    await Promise.all([audio.resume(), video.play()]);
    if (video.seeking) await waitForVideo(video, "seeked");
    drawFrame(canvas, video, clip.crop, clip.caption);
    stream = canvas.captureStream(30);
    stream.addTrack(destination.stream.getAudioTracks()[0]);
    // Chromium's Opus-in-MP4 export skips opening audio; prefer AAC or WebM.
    const mimeType = [
      "video/mp4;codecs=avc1,mp4a.40.2",
      "video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm",
      "video/mp4"
    ]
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
        cancelAnimationFrame(animation);
        if (recorder.state === "recording") recorder.stop();
        else reject(new Error("The source video ended before recording started."));
      };
      const start = async () => {
        // Rewind after the playback clock has warmed up, before capturing the cut.
        video.currentTime = clip.start;
        if (video.seeking) await waitForVideo(video, "seeked");
        drawFrame(canvas, video, clip.crop, clip.caption);
        recorder.start(250);
        animation = requestAnimationFrame(frame);
      };
      const frame = () => {
        if (video.currentTime >= clip.end || video.ended) {
          finish();
          return;
        }
        if (video.currentTime > clip.start) {
          if (recorder.state === "inactive") {
            start().catch(reject);
            return;
          }
          drawFrame(canvas, video, clip.crop, clip.caption);
          onProgress((video.currentTime - clip.start) / (clip.end - clip.start));
        }
        animation = requestAnimationFrame(frame);
      };
      animation = requestAnimationFrame(frame);
    });
    video.addEventListener("ended", stopAtEnd);
    video.addEventListener("error", stopAtEnd);
    const blob = await recorded;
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
