import { findHighlights } from "./highlights.mjs";
import { drawFrame, exportClip, resolveVideoDuration } from "./media.mjs";
import { scanAudio } from "./scan.mjs";
import { trimErrors } from "./trim.mjs";

const $ = id => document.getElementById(id);
const video = $("video");
const canvas = $("preview");
const clips = [];
let selected;
let file;
let sourceUrl;
let downloadUrl;
let operation;
let validTrim = false;
let animation;
let levels;
let scanController;

function formatTime(seconds) {
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
}

function updateControls() {
  const ready = file && Number.isFinite(video.duration) && video.duration > 0 && video.videoWidth > 0 && !video.error;
  const busy = Boolean(operation);
  $("file").disabled = busy;
  $("scan").disabled = !ready || operation === "export";
  if (operation === "scan") $("scan").setAttribute("aria-disabled", "true");
  else $("scan").removeAttribute("aria-disabled");
  $("cancel-scan").hidden = !scanController;
  $("manual").disabled = !ready || busy;
  $("length").disabled = busy;
  $("editor").disabled = !selected || busy;
  $("play").disabled = !validTrim || busy;
  $("scrub").disabled = !validTrim || busy;
  $("export").disabled = !validTrim || !globalThis.MediaRecorder || !canvas.captureStream || operation === "scan";
  if (operation === "export") $("export").setAttribute("aria-disabled", "true");
  else $("export").removeAttribute("aria-disabled");
  $("clips").querySelectorAll("button").forEach(button => { button.disabled = busy; });
}

function paint() {
  if (!selected || !validTrim) return;
  drawFrame(canvas, video, selected.crop, selected.caption);
  $("scrub").value = video.currentTime;
  describeScrubPosition();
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

function describeScrubPosition() {
  const scrub = $("scrub");
  const valueText = `${scrub.valueAsNumber} ${scrub.valueAsNumber === 1 ? "second" : "seconds"}`;
  if (scrub.getAttribute("aria-valuetext") !== valueText) scrub.setAttribute("aria-valuetext", valueText);
}

function syncTrim() {
  $("scrub").min = selected.start;
  $("scrub").max = selected.end;
  $("scrub").value = selected.start;
  describeScrubPosition();
}

function selectClip(clip) {
  video.pause();
  if (clip !== selected) clearDownload();
  selected = clip;
  validTrim = true;
  $("start").value = clip.start;
  $("end").value = clip.end;
  $("title").value = clip.title;
  $("caption").value = clip.caption;
  syncCrop();
  showTrimError(false, false);
  $("empty-preview").hidden = true;
  $("playback").hidden = false;
  canvas.hidden = false;
  syncTrim();
  video.currentTime = clip.start;
  paint();
  renderClips();
}

function clearDownload() {
  if (downloadUrl) URL.revokeObjectURL(downloadUrl);
  downloadUrl = null;
  $("download").hidden = true;
  $("download").removeAttribute("href");
  $("export-status").textContent = "";
  $("export-progress").textContent = "";
}

function loadFile(next) {
  if (operation || !next) return;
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
  showTrimError(false, false);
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
  if (!operation) $("drop").classList.add("drag");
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
    ? `${formatTime(duration)} · ${video.videoWidth} × ${video.videoHeight} · Ready to clip`
    : "Choose a playable video with a known duration.";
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
  $("source-status").textContent = "This browser could not open the video. Try a different file or format.";
  updateControls();
});

$("scan").addEventListener("click", async () => {
  if (operation) return;
  scanController = new AbortController();
  operation = "scan";
  video.pause();
  updateControls();
  $("source-status").textContent = "Reading audio track…";
  try {
    if (!levels) {
      levels = await scanAudio(file, video.duration, percent => {
        $("source-status").textContent = percent === null
          ? "Decoding audio with the browser…"
          : `Scanning audio for peaks… ${percent}%`;
      }, scanController.signal);
    }
    const highlights = findHighlights(levels, video.duration, Number($("length").value));
    if (!highlights.length) {
      $("source-status").textContent = "No audio peaks found. Use Manual clip to create a cut.";
      return;
    }
    const found = highlights.map((clip, i) => ({ ...clip, title: `Highlight ${i + 1}`, crop: 50, caption: "", kind: "suggested" }));
    clips.splice(0, clips.length, ...found, ...clips.filter(clip => clip.kind === "manual" || clip.edited));
    $("source-status").textContent = `Found ${highlights.length} highlight${highlights.length === 1 ? "" : "s"} based on audio spikes.`;
    selectClip(found[0]);
  } catch {
    $("source-status").textContent = scanController.signal.aborted
      ? "Scan canceled. Find highlights again or create a manual clip."
      : "This browser couldn't scan the audio. Use Manual clip to create a cut.";
  } finally {
    scanController = null;
    operation = undefined;
    updateControls();
  }
});

$("cancel-scan").addEventListener("click", () => scanController?.abort());

$("manual").addEventListener("click", () => {
  const length = Math.min(video.duration, Number($("length").value));
  const start = Math.min(video.currentTime, video.duration - length);
  const clip = { start, end: start + length, title: `Manual clip ${clips.filter(item => item.kind === "manual").length + 1}`, caption: "", crop: 50, kind: "manual" };
  clips.push(clip);
  selectClip(clip);
});

function showTrimError(startInvalid, endInvalid) {
  for (const [id, invalid] of [["start", startInvalid], ["end", endInvalid]]) {
    const input = $(id);
    if (invalid) {
      input.setAttribute("aria-invalid", "true");
      input.setAttribute("aria-describedby", "trim-status");
    } else {
      input.removeAttribute("aria-invalid");
      input.removeAttribute("aria-describedby");
    }
  }
  const message = startInvalid || endInvalid
    ? "Choose start and end times within the recording, at least a quarter second apart (or use the entire recording if shorter)."
    : "";
  if ($("trim-status").textContent !== message) $("trim-status").textContent = message;
}

function updateTrim() {
  video.pause();
  clearDownload();
  const start = $("start").valueAsNumber;
  const end = $("end").valueAsNumber;
  const { startInvalid, endInvalid } = trimErrors(start, end, video.duration);
  validTrim = !startInvalid && !endInvalid;
  showTrimError(startInvalid, endInvalid);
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
  clearDownload();
  selected.title = $("title").value;
  selected.edited = true;
  renderClips();
});
$("caption").addEventListener("input", () => {
  clearDownload();
  selected.caption = $("caption").value;
  selected.edited = true;
  paint();
});
function syncCrop() {
  $("crop").value = selected.crop;
  $("crop").setAttribute("aria-valuetext", `${selected.crop} percent`);
  $("crop-value").textContent = `${selected.crop}%`;
}

$("crop").addEventListener("input", () => {
  clearDownload();
  selected.crop = Number($("crop").value);
  selected.edited = true;
  syncCrop();
  paint();
});
$("scrub").addEventListener("input", () => {
  describeScrubPosition();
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
  if (operation || !validTrim) return;
  operation = "export";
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
  $("export-status").textContent = "Preparing export… Keep this tab visible until it finishes.";
  let previousPercent = -1;
  try {
    const blob = await exportClip(workVideo, workCanvas, selected, progress => {
      const percent = Math.floor(progress * 100);
      if (percent === previousPercent) return;
      previousPercent = percent;
      if ($("export-status").textContent !== "Exporting… Keep this tab visible.") {
        $("export-status").textContent = "Exporting… Keep this tab visible.";
      }
      $("export-progress").textContent = ` · ${percent}%`;
    });
    const extension = blob.type.startsWith("video/mp4") ? "mp4" : "webm";
    const name = selected.title.trim().replace(/[<>:"/\\|?*]/g, "_") || "clip";
    downloadUrl = URL.createObjectURL(blob);
    $("download").href = downloadUrl;
    $("download").download = `${name}.${extension}`;
    $("download").textContent = `Download ${extension.toUpperCase()} clip`;
    $("download").hidden = false;
    $("export-status").textContent = "Export finished. Your clip is ready to download.";
  } catch {
    $("export-status").textContent = "Export failed. Try a shorter clip or open the studio in a current desktop browser.";
  } finally {
    workVideo.removeAttribute("src");
    workVideo.load();
    $("export-progress").textContent = "";
    operation = undefined;
    updateControls();
  }
});
if (!globalThis.MediaRecorder || !canvas.captureStream) {
  $("export-status").textContent = "This browser does not support video export. Try a current desktop browser.";
}
