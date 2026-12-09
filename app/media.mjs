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

export function drawFrame(canvas, video, { crop, caption, captionStyle }) {
  const { width, height } = canvas;
  const ctx = canvas.getContext("2d");
  if (video.readyState < 2) return;
  const scale = Math.max(width / video.videoWidth, height / video.videoHeight);
  const w = video.videoWidth * scale;
  const h = video.videoHeight * scale;
  ctx.drawImage(video, (width - w) * crop / 100, (height - h) * crop / 100, w, h);
  if (!caption.trim()) return;

  const font = Math.round(width * 0.057);
  ctx.font = `800 ${font}px system-ui, sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.lineJoin = "round";
  ctx.lineWidth = font * 0.17;
  ctx.strokeStyle = "#11121a";
  const spacing = font * 1.25;
  const lastBaseline = height * 0.77;
  const fits = text => ctx.measureText(text).width <= width * 0.8;
  let lines = wrapCaption(caption, fits);
  if (lastBaseline - (lines.length - 1) * spacing - font * 0.75 < height * 0.1) {
    lines = wrapCaption(caption.replace(/\n/g, " "), fits);
  }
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
    const startPosition = video.currentTime;
    drawFrame(canvas, video, clip);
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
    let started = false;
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
        if (!started) reject(new Error("The source video did not advance before the end of the clip."));
        else if (recorder.state === "recording") recorder.stop();
      };
      const start = async () => {
        // Rewind after the playback clock has warmed up, before capturing the cut.
        video.currentTime = clip.start;
        if (video.seeking) await waitForVideo(video, "seeked");
        drawFrame(canvas, video, clip);
        recorder.start(250);
        started = true;
        animation = requestAnimationFrame(frame);
      };
      const frame = () => {
        const position = video.currentTime;
        if (position >= clip.end || video.ended) {
          finish();
          return;
        }
        try {
          if (!started && position > startPosition) {
            start().catch(reject);
            return;
          }
          if (started) {
            drawFrame(canvas, video, clip);
            onProgress(Math.max(0, (position - clip.start) / (clip.end - clip.start)));
          }
          animation = requestAnimationFrame(frame);
        } catch (error) {
          reject(error);
        }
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
