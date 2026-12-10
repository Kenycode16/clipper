import { findHighlights } from "./highlights.mjs";
import { drawFrame, framingAxis, resolveVideoDuration } from "./media.mjs";
import { canExport, exportClip } from "./export.mjs";
import { canScanInMemory, scanAudio } from "./scan.mjs";
import { trimErrors } from "./trim.mjs";
import { importVod, normalizeVodApi, parseVodLink } from "./vod.mjs";

const $ = id => document.getElementById(id);
const video = $("video");
const canvas = $("preview");
const supportsExport = canExport(canvas);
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
let vodController;

function formatTime(seconds) {
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
}

function formatTrimTime(seconds) {
  const hundredths = Math.round(seconds * 100);
  return `${formatTime(Math.floor(hundredths / 100))}.${String(hundredths % 100).padStart(2, "0")}`;
}

function updateControls() {
  const ready = file && Number.isFinite(video.duration) && video.duration > 0 && video.videoWidth > 0 && !video.error;
  const busy = Boolean(operation);
  $("file").disabled = busy;
  for (const id of ["vod-link", "vod-submit", "vod-api-url", "vod-api-key"]) $(id).disabled = busy;
  $("vod-cancel").hidden = !vodController;
  $("scan").disabled = !ready || (busy && operation !== "scan");
  if (operation === "scan") $("scan").setAttribute("aria-disabled", "true");
  else $("scan").removeAttribute("aria-disabled");
  $("cancel-scan").hidden = !scanController;
  $("manual").disabled = !ready || busy;
  $("empty-clips-hint").hidden = Boolean($("scan-status").textContent);
  $("empty-clips-hint").textContent = ready
    ? "Choose Find highlights for suggestions, or Make my own to pick the timing yourself."
    : "Choose a recording to get started.";
  $("length").disabled = busy;
  $("editor").disabled = !selected || busy;
  $("play").disabled = !validTrim || busy;
  $("scrub").disabled = !validTrim || busy;
  $("export").disabled = !validTrim || !supportsExport || (busy && operation !== "export");
  if (operation === "export") $("export").setAttribute("aria-disabled", "true");
  else $("export").removeAttribute("aria-disabled");
  updateDownloadControls();
  $("clips").querySelectorAll("button").forEach(button => { button.disabled = busy; });
}

function paint() {
  if (!selected || !validTrim || video.seeking) return;
  drawFrame(canvas, video, selected);
  $("scrub").value = video.currentTime;
  describeScrubPosition();
  $("position").textContent = formatTrimTime(video.currentTime);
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
    dates.textContent = `${formatTrimTime(clip.start)}–${formatTrimTime(clip.end)}`;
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
  describeScrubPosition();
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
  $("caption-style").value = clip.captionStyle;
  syncFraming();
  showTrimError(false, false);
  $("empty-preview").hidden = true;
  $("playback").hidden = false;
  $("editor").hidden = false;
  canvas.hidden = false;
  syncTrim();
  video.currentTime = clip.start;
  paint();
  renderClips();
}

function updateDownloadControls() {
  const ready = Boolean(downloadUrl);
  $("download").hidden = !ready;
  $("export").hidden = !selected || ready;
  $("export-hint").hidden = ready;
}

function clearDownload(afterEdit = false) {
  if (afterEdit && !downloadUrl) return;
  if (downloadUrl) URL.revokeObjectURL(downloadUrl);
  downloadUrl = null;
  updateDownloadControls();
  $("download").removeAttribute("href");
  $("export-status").textContent = afterEdit
    ? "Clip changed. Prepare a new download to save these edits."
    : "";
  $("export-progress").textContent = "";
}

function loadFile(next) {
  if (operation || !next) return;
  if (next.type && !["application/octet-stream", "application/ogg", "application/x-matroska"].includes(next.type) &&
      !next.type.startsWith("video/")) {
    $("file-error").textContent = "Choose a video file, such as MP4 or WebM.";
    return;
  }
  $("file-error").textContent = "";
  $("vod-status").textContent = "";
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
  showTrimError(false, false);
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
  if (!operation) $("drop").classList.add("drag");
});
$("drop").addEventListener("dragleave", () => $("drop").classList.remove("drag"));
$("drop").addEventListener("drop", event => {
  event.preventDefault();
  $("drop").classList.remove("drag");
  loadFile(event.dataTransfer.files[0]);
});

const vodApiStorageKey = "clipper.vodApiUrl";
try {
  $("vod-api-url").value = localStorage.getItem(vodApiStorageKey) || "";
} catch {}

const vodStages = {
  starting: "Starting import…",
  fetching: "Fetching the full VOD on the server. Long recordings may take a while…",
  downloading: "Downloading the full recording into this browser…",
  canceled: "VOD import canceled.",
};

$("vod-import").addEventListener("submit", async event => {
  event.preventDefault();
  if (operation) return;
  const status = $("vod-status");
  const vod = parseVodLink($("vod-link").value);
  if (!vod) {
    status.textContent = "Paste a public Twitch or Kick VOD link, not a channel, clip, or live stream.";
    $("vod-link").focus();
    return;
  }
  const api = normalizeVodApi($("vod-api-url").value);
  const key = $("vod-api-key").value.trim();
  if (!api || !key) {
    $("vod-settings").open = true;
    status.textContent = !api
      ? "Set your VOD server URL in VOD server settings. Use HTTPS for a hosted server."
      : "Enter your VOD server access key.";
    $(!api ? "vod-api-url" : "vod-api-key").focus();
    return;
  }
  try {
    localStorage.setItem(vodApiStorageKey, api);
  } catch {}
  $("file-error").textContent = "";
  video.pause();
  vodController = new AbortController();
  operation = "import";
  updateControls();
  let recording;
  try {
    recording = await importVod(vod, api, key, {
      signal: vodController.signal,
      onStage: stage => { status.textContent = vodStages[stage]; },
    });
  } catch (error) {
    if (!vodController.signal.aborted) status.textContent = error.message;
  } finally {
    const canceled = document.activeElement === $("vod-cancel");
    vodController = null;
    operation = undefined;
    updateControls();
    if (canceled) $("vod-submit").focus();
  }
  if (recording) {
    loadFile(recording);
    status.textContent = "VOD imported.";
  }
});

$("vod-cancel").addEventListener("click", () => vodController?.abort());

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
  if (operation || $("scan").disabled) return;
  scanController = new AbortController();
  operation = "scan";
  video.pause();
  $("scan-status").textContent = "Listening for loud moments…";
  updateControls();
  try {
    if (!levels) {
      levels = await scanAudio(file, video.duration, percent => {
        $("scan-status").textContent = percent === null
          ? "Trying another way to read the sound…"
          : `Listening for loud moments… ${percent}%`;
      }, scanController.signal);
    }
    const highlights = findHighlights(levels, video.duration, Number($("length").value));
    if (!highlights.length) {
      $("scan-status").textContent = "No loud moments found. Choose Make my own to set the clip’s start and end.";
      return;
    }
    const found = highlights.map((clip, i) => ({ ...clip, ...defaultFraming(), title: `Highlight ${i + 1}`, caption: "", captionStyle: "outline", kind: "suggested" }));
    clips.splice(0, clips.length, ...found, ...clips.filter(clip => clip.kind === "manual" || clip.edited));
    $("scan-status").textContent = `Found ${highlights.length} highlight${highlights.length === 1 ? "" : "s"}. Pick one to preview and edit.`;
    selectClip(found[0]);
  } catch {
    if (scanController.signal.aborted) {
      $("scan-status").textContent = "Scan canceled. Choose Find highlights to try again, or Make my own.";
    } else {
      $("scan-status").textContent = canScanInMemory(file.size, video.duration)
        ? "Couldn’t read the sound in this recording. Choose Make my own to make a clip anyway."
        : "Couldn’t scan this recording, and it’s too large or long for the backup scanner. Choose Make my own to make a clip anyway.";
    }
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
  const clip = { start, end: start + length, ...defaultFraming(), title: `Manual clip ${clips.filter(item => item.kind === "manual").length + 1}`, caption: "", captionStyle: "outline", kind: "manual" };
  clips.push(clip);
  selectClip(clip);
});

function showTrimError(startInvalid, endInvalid) {
  for (const [id, invalid] of [["start", startInvalid], ["end", endInvalid]]) {
    const input = $(id);
    if (invalid) {
      input.setAttribute("aria-invalid", "true");
      input.setAttribute("aria-describedby", "trim-status trim-hint");
    } else {
      input.removeAttribute("aria-invalid");
      input.setAttribute("aria-describedby", "trim-hint");
    }
  }
  const message = startInvalid || endInvalid
    ? "Choose start and end times within the recording, at least a quarter second apart (or use the entire recording if shorter)."
    : "";
  if ($("trim-status").textContent !== message) $("trim-status").textContent = message;
}

function updateTrim() {
  const start = $("start").valueAsNumber;
  const end = $("end").valueAsNumber;
  if (validTrim && start === selected.start && end === selected.end) return;
  video.pause();
  clearDownload(true);
  const { startInvalid, endInvalid } = trimErrors(start, end, video.duration);
  validTrim = !startInvalid && !endInvalid;
  showTrimError(startInvalid, endInvalid);
  if (validTrim) {
    Object.assign(selected, { start, end, edited: true });
    syncTrim();
    const position = Math.max(start, Math.min(end, video.currentTime));
    if (position !== video.currentTime) video.currentTime = position;
    paint();
    renderClips();
  }
  updateControls();
}

for (const id of ["start", "end"]) {
  const input = $(id);
  input.addEventListener("input", updateTrim);
  input.addEventListener("keydown", event => {
    if (!["ArrowUp", "ArrowDown"].includes(event.key) || !Number.isFinite(input.valueAsNumber)) return;
    event.preventDefault();
    const delta = event.key === "ArrowUp" ? 0.1 : -0.1;
    input.value = Math.max(0, Math.min(video.duration, Number((input.valueAsNumber + delta).toFixed(12))));
    updateTrim();
  });
}
$("title").addEventListener("input", () => {
  selected.title = $("title").value;
  selected.edited = true;
  clearDownload(true);
  renderClips();
});
for (const [id, property] of [["caption", "caption"], ["caption-style", "captionStyle"]]) {
  $(id).addEventListener("input", event => {
    selected[property] = event.target.value;
    selected.edited = true;
    clearDownload(true);
    paint();
  });
}

function defaultFraming() {
  return {
    layout: "single",
    crop: 50,
    facecam: { zoom: 300, x: 100, y: 0 },
    gameplay: { zoom: 100, x: 50, y: 50 },
  };
}

const splitControls = ["facecam", "gameplay"].flatMap(region =>
  ["zoom", "x", "y"].map(property => ({ region, property, id: `${region}-${property}` })));

function syncRange(id, value) {
  $(id).value = value;
  $(id).setAttribute("aria-valuetext", `${value} percent`);
  $(`${id}-value`).textContent = `${value}%`;
}

function syncFraming() {
  const split = selected.layout === "split";
  const axis = framingAxis(video.videoWidth, video.videoHeight, canvas.width, canvas.height);
  $("layout").value = selected.layout;
  $("split-framing").hidden = !split;
  $("framing").hidden = split || !axis;
  $("crop-axis").textContent = axis === "vertical" ? "Shift the frame up or down" : "Shift the frame left or right";
  $("crop-min").textContent = axis === "vertical" ? "Top" : "Left";
  $("crop-max").textContent = axis === "vertical" ? "Bottom" : "Right";
  syncRange("crop", selected.crop);
  for (const { region, property, id } of splitControls) syncRange(id, selected[region][property]);
}

function framingEdited() {
  selected.edited = true;
  clearDownload(true);
  syncFraming();
  paint();
}

$("layout").addEventListener("input", event => {
  selected.layout = event.target.value;
  framingEdited();
});
$("crop").addEventListener("input", event => {
  selected.crop = event.target.valueAsNumber;
  framingEdited();
});
for (const { region, property, id } of splitControls) {
  $(id).addEventListener("input", event => {
    selected[region][property] = event.target.valueAsNumber;
    framingEdited();
  });
}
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
  if (operation || $("export").disabled) return;
  operation = "export";
  video.pause();
  clearDownload();
  updateControls();
  $("export-status").textContent = "Preparing your clip… Keep this tab visible.";
  let previousPercent = -1;
  try {
    const sourceSize = { width: video.videoWidth, height: video.videoHeight };
    const blob = await exportClip(file, selected, sourceSize, progress => {
      const percent = Math.floor(progress * 100);
      if (percent === previousPercent) return;
      previousPercent = percent;
      $("export-progress").textContent = ` · ${percent}%`;
    }, () => {
      previousPercent = -1;
      $("export-status").textContent = "Loading the compatibility encoder for this recording…";
    });
    const name = selected.title.trim().replace(/[<>:"/\\|?*]/g, "_") || "clip";
    downloadUrl = URL.createObjectURL(blob);
    $("download").href = downloadUrl;
    $("download").download = `${name}.mp4`;
    $("download").textContent = "Download MP4 clip";
    const moveFocus = [document.body, $("export")].includes(document.activeElement);
    updateDownloadControls();
    $("export-status").textContent = "Your clip is ready. Download it to save a copy.";
    if (moveFocus) $("download").focus();
  } catch {
    $("export-status").textContent = "Couldn’t prepare the download. Try a shorter clip or open Clipper in a current desktop browser.";
  } finally {
    $("export-progress").textContent = "";
    operation = undefined;
    updateControls();
  }
});
$("export-support").hidden = supportsExport;
