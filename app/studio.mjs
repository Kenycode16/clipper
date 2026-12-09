import { audioLevels, canScanRecording, findHighlights } from "./highlights.mjs";
import { drawFrame, exportClip, resolveVideoDuration } from "./media.mjs";

const $ = id => document.getElementById(id);
const video = $("video");
const canvas = $("preview");
const supportsExport = Boolean(globalThis.MediaRecorder && canvas.captureStream);
const clips = [];
let selected;
let file;
let sourceUrl;
let downloadUrl;
let busy = false;
let validTrim = false;
let animation;
let levels;

function formatTime(seconds) {
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
}

function updateControls() {
  const ready = file && Number.isFinite(video.duration) && video.duration > 0 && video.videoWidth > 0 && !video.error;
  const canScan = ready && canScanRecording(file.size, video.duration);
  $("file").disabled = busy;
  $("scan").disabled = !canScan || busy;
  $("manual").disabled = !ready || busy;
  $("empty-clips-hint").hidden = Boolean($("scan-status").textContent);
  $("empty-clips-hint").textContent = ready
    ? "Choose Find highlights for suggestions, or Make my own to pick the timing yourself."
    : "Choose a recording to get started.";
  $("length").disabled = busy;
  $("editor").disabled = !selected || busy;
  $("play").disabled = !validTrim || busy;
  $("scrub").disabled = !validTrim || busy;
  $("export").disabled = !validTrim || !supportsExport;
  $("clips").querySelectorAll("button").forEach(button => { button.disabled = busy; });
}

function paint() {
  if (!selected || !validTrim) return;
  drawFrame(canvas, video, selected.crop, selected.caption);
  $("scrub").value = video.currentTime;
  $("position").textContent = formatTime(video.currentTime);
}

function animate() {
  if (video.paused || !selected) return;
  if (video.currentTime >= selected.end) {
    video.pause();
    video.currentTime = selected.end;
    return;
  }
  paint();
  animation = requestAnimationFrame(animate);
}

function renderClips() {
  const rows = clips.map((clip, i) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "button clip";
    button.setAttribute("aria-pressed", String(clip === selected));
    const number = document.createElement("span");
    number.textContent = String(i + 1).padStart(2, "0");
    const title = document.createElement("strong");
    title.textContent = clip.title.trim() || "Untitled clip";
    const dates = document.createElement("small");
    dates.textContent = `${formatTime(clip.start)}–${formatTime(clip.end)}`;
    button.append(number, title, dates);
    button.addEventListener("click", () => {
      selectClip(clip);
      $("clips").children[i].focus();
    });
    return button;
  });
  $("clips").replaceChildren(...rows);
  $("empty-clips").hidden = clips.length > 0;
  updateControls();
}

function syncTrim() {
  $("scrub").min = selected.start;
  $("scrub").max = selected.end;
  $("scrub").value = selected.start;
}

function selectClip(clip) {
  video.pause();
  if (selected !== clip) clearDownload();
  selected = clip;
  validTrim = true;
  $("start").value = clip.start;
  $("end").value = clip.end;
  $("title").value = clip.title;
  $("caption").value = clip.caption;
  $("crop").value = clip.crop;
  $("crop-value").textContent = `${clip.crop}%`;
  $("trim-status").textContent = "";
  $("empty-preview").hidden = true;
  $("playback").hidden = false;
  $("editor").hidden = false;
  canvas.hidden = false;
  syncTrim();
  video.currentTime = clip.start;
  paint();
  renderClips();
}

function showDownload(ready) {
  $("download").hidden = !ready;
  $("export").hidden = ready;
  $("export-hint").hidden = ready;
}

function clearDownload(afterEdit = false) {
  if (afterEdit && !downloadUrl) return;
  if (downloadUrl) URL.revokeObjectURL(downloadUrl);
  downloadUrl = null;
  showDownload(false);
  $("download").removeAttribute("href");
  $("export-status").textContent = afterEdit
    ? "Clip changed. Prepare a new download to save these edits."
    : "";
}

function loadFile(next) {
  if (busy || !next) return;
  if (next.type && !["application/octet-stream", "application/ogg", "application/x-matroska"].includes(next.type) &&
      !next.type.startsWith("video/")) {
    $("file-error").textContent = "Choose a video file, such as MP4 or WebM.";
    return;
  }
  $("file-error").textContent = "";
  video.pause();
  video.removeAttribute("src");
  if (sourceUrl) URL.revokeObjectURL(sourceUrl);
  clearDownload();
  file = next;
  sourceUrl = URL.createObjectURL(next);
  levels = null;
  selected = null;
  validTrim = false;
  clips.length = 0;
  canvas.hidden = true;
  $("empty-preview").hidden = false;
  $("playback").hidden = true;
  $("editor").hidden = true;
  $("trim-status").textContent = "";
  $("scan-status").textContent = "";
  $("filename").textContent = file.name;
  $("file-info").textContent = `${(file.size / 1024 ** 2).toFixed(1)} MiB · Click to replace`;
  $("source-status").textContent = "Opening video…";
  video.src = sourceUrl;
  video.load();
  renderClips();
}

$("file").addEventListener("change", event => {
  loadFile(event.target.files[0]);
  event.target.value = "";
});
$("drop").addEventListener("dragover", event => {
  event.preventDefault();
  if (!busy) $("drop").classList.add("drag");
});
$("drop").addEventListener("dragleave", () => $("drop").classList.remove("drag"));
$("drop").addEventListener("drop", event => {
  event.preventDefault();
  $("drop").classList.remove("drag");
  loadFile(event.dataTransfer.files[0]);
});

video.addEventListener("loadedmetadata", async () => {
  const openingUrl = sourceUrl;
  const duration = await resolveVideoDuration(video).catch(() => NaN);
  if (sourceUrl !== openingUrl || video.error) return;
  const supported = Number.isFinite(duration) && duration > 0 && video.videoWidth > 0;
  $("start").max = supported ? duration : "";
  $("end").max = supported ? duration : "";
  $("source-status").textContent = supported
    ? `Recording ready · ${formatTime(duration)}`
    : "This recording can’t be played here. Try an MP4 or WebM video.";
  $("scan-status").textContent = supported && !canScanRecording(file.size, duration)
    ? "This recording is too large or long for automatic highlights (up to 256 MiB and 30 minutes). You can still make your own clip."
    : "";
  updateControls();
});
video.addEventListener("loadeddata", paint);
video.addEventListener("seeked", paint);
video.addEventListener("play", () => {
  $("play").textContent = "❚❚ Pause";
  animate();
});
video.addEventListener("pause", () => {
  cancelAnimationFrame(animation);
  $("play").textContent = "▶ Play";
});
video.addEventListener("error", () => {
  $("source-status").textContent = "This video couldn’t open in your browser. Try another MP4 or WebM video.";
  $("scan-status").textContent = "";
  updateControls();
});

$("scan").addEventListener("click", async () => {
  if ($("scan").disabled) return;
  busy = true;
  video.pause();
  $("scan-status").textContent = "Listening for loud moments…";
  updateControls();
  try {
    if (!levels) {
      const audio = new OfflineAudioContext(1, 1, 16000);
      levels = audioLevels(await audio.decodeAudioData(await file.arrayBuffer()));
    }
    const highlights = findHighlights(levels, video.duration, Number($("length").value));
    if (!highlights.length) {
      $("scan-status").textContent = "No loud moments found. Choose Make my own to set the clip’s start and end.";
      return;
    }
    const found = highlights.map((clip, i) => ({ ...clip, title: `Highlight ${i + 1}`, crop: 50, caption: "", kind: "suggested" }));
    clips.splice(0, clips.length, ...found, ...clips.filter(clip => clip.kind === "manual" || clip.edited));
    $("scan-status").textContent = `Found ${highlights.length} highlight${highlights.length === 1 ? "" : "s"}. Pick one to preview and edit.`;
    selectClip(found[0]);
  } catch {
    $("scan-status").textContent = "Couldn’t read the sound in this recording. Choose Make my own to make a clip anyway.";
  } finally {
    busy = false;
    updateControls();
  }
});

$("manual").addEventListener("click", () => {
  const length = Math.min(video.duration, Number($("length").value));
  const start = Math.min(video.currentTime, video.duration - length);
  const clip = { start, end: start + length, title: `Manual clip ${clips.filter(item => item.kind === "manual").length + 1}`, caption: "", crop: 50, kind: "manual" };
  clips.push(clip);
  selectClip(clip);
});

function updateTrim() {
  video.pause();
  clearDownload(true);
  const start = $("start").valueAsNumber;
  const end = $("end").valueAsNumber;
  const minimum = Math.min(0.25, video.duration);
  validTrim = start >= 0 && end <= video.duration && end - start >= minimum - 1e-6;
  $("trim-status").textContent = validTrim ? "" : "Choose start and end times within the recording, at least a quarter second apart (or use the entire recording if shorter).";
  if (validTrim) {
    Object.assign(selected, { start, end, edited: true });
    syncTrim();
    video.currentTime = selected.start;
    renderClips();
  }
  updateControls();
}

for (const id of ["start", "end"]) $(id).addEventListener("input", updateTrim);
$("title").addEventListener("input", () => {
  clearDownload(true);
  selected.title = $("title").value;
  selected.edited = true;
  renderClips();
});
$("caption").addEventListener("input", () => {
  clearDownload(true);
  selected.caption = $("caption").value;
  selected.edited = true;
  paint();
});
$("crop").addEventListener("input", () => {
  clearDownload(true);
  selected.crop = Number($("crop").value);
  selected.edited = true;
  $("crop-value").textContent = `${selected.crop}%`;
  paint();
});
$("scrub").addEventListener("input", () => {
  video.pause();
  video.currentTime = Number($("scrub").value);
});
$("play").addEventListener("click", async () => {
  if (!video.paused) {
    video.pause();
    return;
  }
  if (video.currentTime < selected.start || video.currentTime >= selected.end) video.currentTime = selected.start;
  try {
    await video.play();
  } catch {
    $("trim-status").textContent = "The preview could not play. Try opening the source video again.";
  }
});

$("export").addEventListener("click", async () => {
  if (busy || !validTrim) return;
  busy = true;
  video.pause();
  clearDownload();
  updateControls();
  const workVideo = document.createElement("video");
  workVideo.playsInline = true;
  workVideo.preload = "auto";
  workVideo.src = sourceUrl;
  const workCanvas = document.createElement("canvas");
  workCanvas.width = 720;
  workCanvas.height = 1280;
  $("export-status").textContent = "Preparing your clip… Keep this tab visible.";
  let previousPercent = -1;
  try {
    const blob = await exportClip(workVideo, workCanvas, selected, progress => {
      const percent = Math.floor(progress * 100);
      if (percent === previousPercent) return;
      previousPercent = percent;
      $("export-status").textContent = `Preparing your clip… ${percent}% · Keep this tab visible.`;
    });
    const extension = blob.type.startsWith("video/mp4") ? "mp4" : "webm";
    const name = selected.title.trim().replace(/[<>:"/\\|?*]/g, "_") || "clip";
    downloadUrl = URL.createObjectURL(blob);
    $("download").href = downloadUrl;
    $("download").download = `${name}.${extension}`;
    $("download").textContent = `Download ${extension.toUpperCase()} clip`;
    showDownload(true);
    $("export-status").textContent = "Your clip is ready. Download it to save a copy.";
    if (document.activeElement === document.body) $("download").focus();
  } catch {
    $("export-status").textContent = "Couldn’t prepare the download. Try a shorter clip or open Clipper in a current desktop browser.";
  } finally {
    workVideo.removeAttribute("src");
    workVideo.load();
    busy = false;
    updateControls();
  }
});
$("export-support").hidden = supportsExport;
