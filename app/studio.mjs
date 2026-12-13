import { clipCues } from "./captions.mjs";
import { analyzeLayout, measureMotion, openFrameSampler } from "./frames.mjs";
import { momentScore, rankMoments, visualFeatures } from "./moments.mjs";
import { autoFraming, describeCorner } from "./vision.mjs";
import {
  cornerZoom, defaultCaptionPosition, dragCaptionPosition, drawFrame, moveCropRect, panRegion, panSplitCrop,
  resizeCropRect, resolveVideoDuration, singleRegion, splitPanes, splitRegionRect, zoomCropRect, zoomRegion, zoomSplitCrop,
} from "./media.mjs";
import { canExport, exportClip } from "./export.mjs";
import { canScanInMemory, scanAudio } from "./scan.mjs";
import { trimErrors } from "./trim.mjs";
import { captionLanguage, languageName, offeredLanguage, readSetup, setupFraming, writeSetup } from "./setup.mjs";
import { extractClipAudio, fetchCaptionCatalog, requestCaptions } from "./transcription.mjs";
import {
  channelVodThumbnail, exportFrameRate, fetchClipWindow, normalizeVodApi, openVodStream, parseVodLink, windowClip,
} from "./vod.mjs";
import { prepareHlsPlayer } from "./stream.mjs";
import { analyzeSpeech, audioCandidates, fetchReplaySpikes, fuseCandidates, refineBounds, replayAnchors, sampleStreamHighlights } from "./virality.mjs";
import {
  DEFAULT_VOD_API,
  authErrorMessage,
  buildGoogleStartUrl,
  createOAuthNonce,
  exchangeAuthCode,
  fetchAccount,
  formatUsageSummary,
  parseAuthFragment,
  signOutAccount,
  userInitials,
  vodAccountRequest,
} from "./auth.mjs";

const $ = id => document.getElementById(id);
const video = $("video");
const canvas = $("preview");
const framingPortrait = $("framing-portrait");
const sourceCropCanvas = $("source-crop-canvas");
const cropGrid = $("crop-grid");
const framingRoute = "#framing";
const supportsExport = canExport(canvas);
const clips = [];
let selected;
let file;
let sourceVod;
let sourceUrl;
let downloadUrl;
let operation;
let validTrim = false;
let animation;
let captionBounds;
let previewDrag;
let framingOpen = false;
let cropTarget = "facecam";
let cropDrag;
let levels;
let layoutAnalysis;
let scanController;
let vodController;
let authToken = null;
let authApi = null;
let currentUser = null;
let currentUsage = null;
let captionService;
let vodLibrary;
let recordingVod;
let openingChannelVod = false;
const setupStorageKey = "clipper.highlightSetup";
let setup = readSetup(storage(), setupStorageKey);

function storage() {
  try {
    return localStorage;
  } catch {
    return null;
  }
}

function formatTime(seconds) {
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
}

function formatTrimTime(seconds) {
  const hundredths = Math.round(seconds * 100);
  return `${formatTime(Math.floor(hundredths / 100))}.${String(hundredths % 100).padStart(2, "0")}`;
}

function updateControls() {
  const ready = (file || sourceVod?.hls) && Number.isFinite(video.duration) && video.duration > 0 && video.videoWidth > 0 && !video.error;
  const busy = Boolean(operation);
  $("file").disabled = busy;
  for (const id of ["vod-link", "vod-submit", "vod-api-url", "google-signin", "vod-google-signin", "sign-out"]) {
    $(id).disabled = busy;
  }
  $("vod-cancel").hidden = !vodController || openingChannelVod;
  $("channel-vods-cancel").hidden = !vodController || !openingChannelVod;
  updateVodLibraryControls();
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
  $("setup-layout").disabled = busy;
  $("speech-hooks-option").hidden = !sourceVod || !captionService?.catalog?.available;
  $("speech-hooks").disabled = busy;
  $("editor").disabled = !selected || busy;
  $("open-framing").disabled = !validTrim || busy;
  $("open-framing").hidden = !selected;
  updateCaptionControls();
  $("play").disabled = !validTrim || busy;
  $("scrub").disabled = !validTrim || busy;
  $("export").disabled = !(file || sourceVod?.hls) || !validTrim || !supportsExport || (busy && operation !== "export");
  if (operation === "export") $("export").setAttribute("aria-disabled", "true");
  else $("export").removeAttribute("aria-disabled");
  updateDownloadControls();
  $("clips").querySelectorAll("button").forEach(button => { button.disabled = busy; });
}

function paint() {
  if (!selected || !validTrim || video.seeking) return;
  captionBounds = drawFrame(canvas, video, selected);
  if (framingOpen && selected.layout === "split" && video.readyState >= 2) paintSourceCrop();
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
    const details = document.createElement("span");
    details.className = "clip-details";
    details.append(title);
    if (clip.reasons?.length) {
      const reasons = document.createElement("em");
      reasons.textContent = clip.reasons.join(" · ");
      details.append(reasons);
    }
    button.append(number, details, dates);
    if (Number.isFinite(clip.score)) {
      const score = document.createElement("b");
      score.className = "clip-score";
      score.textContent = String(clip.score);
      score.title = `Moment score ${clip.score} out of 100`;
      button.append(score);
      button.setAttribute("aria-label", `${title.textContent}, score ${clip.score} of 100, ${dates.textContent}`);
    }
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
  $("caption-status").textContent = "";
  $("caption-style").value = clip.captionStyle;
  $("layout").value = clip.layout;
  $("frame-status").textContent = "";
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

function loadFile(next, vod = null, completion = null) {
  if (operation || !next) return;
  if (next.type && !["application/octet-stream", "application/ogg", "application/x-matroska"].includes(next.type) &&
      !next.type.startsWith("video/")) {
    $("file-error").textContent = "Choose a video file, such as MP4 or WebM.";
    return;
  }
  openRecording(next, vod, video => {
    sourceUrl = URL.createObjectURL(next);
    video.src = sourceUrl;
    video.load();
  }, completion);
}

function openStreamingRecording(vod, attach, completion = null) {
  if (operation || !vod?.url || !vod.hls?.playlistUrl) return;
  openRecording(null, vod, attach, completion);
}

let closeRecording;
function openRecording(next, vod, attach, completion = null) {
  $("file-error").textContent = "";
  $("vod-status").textContent = "";
  video.pause();
  closeRecording?.();
  video.removeAttribute("src");
  if (sourceUrl) URL.revokeObjectURL(sourceUrl);
  sourceUrl = null;
  clearDownload();
  file = next;
  sourceVod = vod;
  recordingVod = completion;
  $("speech-hooks").checked = false;
  levels = null;
  layoutAnalysis = null;
  selected = null;
  validTrim = false;
  clips.length = 0;
  canvas.hidden = true;
  $("empty-preview").hidden = false;
  $("playback").hidden = true;
  $("editor").hidden = true;
  showTrimError(false, false);
  $("scan-status").textContent = "";
  $("frame-status").textContent = "";
  $("filename").textContent = next?.name ?? vod.filename ?? "VOD stream";
  $("file-info").textContent = next ? `${(next.size / 1024 ** 2).toFixed(1)} MiB · Click to replace`
    : `Streaming ${vod.height ? `${vod.height}p ` : ""}preview · Exports fetch the clip at up to 1080p60`;
  $("source-status").textContent = "Opening video…";
  closeRecording = attach(video);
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
const authTokenPrefix = "clipper.authToken:";
try {
  $("vod-api-url").value = localStorage.getItem(vodApiStorageKey) || "";
} catch {}

function authTokenStorageKey(api) {
  return `${authTokenPrefix}${api}`;
}

function readStoredToken(api) {
  if (!api) return null;
  try {
    return localStorage.getItem(authTokenStorageKey(api));
  } catch {
    return null;
  }
}

function writeStoredToken(api, token) {
  if (!api) return;
  try {
    if (token) localStorage.setItem(authTokenStorageKey(api), token);
    else localStorage.removeItem(authTokenStorageKey(api));
  } catch {}
}

function resolveVodApi() {
  const custom = $("vod-api-url").value.trim();
  if (!custom) return DEFAULT_VOD_API;
  return normalizeVodApi(custom);
}

function saveCustomVodApi() {
  const custom = $("vod-api-url").value.trim();
  try {
    if (!custom) {
      localStorage.removeItem(vodApiStorageKey);
    } else {
      const normalized = normalizeVodApi(custom);
      if (normalized) localStorage.setItem(vodApiStorageKey, normalized);
    }
  } catch {}
}

function clearSession(removeStored = true) {
  if (removeStored && authApi) writeStoredToken(authApi, null);
  authToken = null;
  authApi = null;
  currentUser = null;
  currentUsage = null;
  renderAccount();
}

function renderAccount() {
  const signedIn = Boolean(currentUser && authToken && authApi === resolveVodApi());
  $("account-signed-out").hidden = signedIn;
  $("account-signed-in").hidden = !signedIn;
  $("vod-auth-gate").hidden = signedIn;
  $("vod-usage-bar").hidden = !signedIn;
  if (signedIn) {
    $("account-initials").textContent = userInitials(currentUser);
    $("account-name").textContent = currentUser.display_name || currentUser.email || "Signed in";
    const used = Number(currentUsage?.daily_vods_used) || 0;
    const limit = Number(currentUsage?.daily_vods_limit) || 0;
    $("account-quota").textContent = limit ? `${used}/${limit} VODs` : "";
    $("vod-usage").textContent = currentUsage
      ? `${formatUsageSummary(currentUsage)} · Private to your account`
      : "Private to your account";
  } else {
    $("account-initials").textContent = "";
    $("account-name").textContent = "";
    $("account-quota").textContent = "";
    $("vod-usage").textContent = "";
  }
  syncCaptionCatalog(signedIn ? authApi : null, signedIn ? authToken : null);
  syncVodLibrary(signedIn ? authApi : null, signedIn ? authToken : null);
  updateControls();
}

function updateVodLibraryControls() {
  const busy = Boolean(operation) || Boolean(vodLibrary?.mutating);
  for (const control of $("vod-library").querySelectorAll("form input, select, button")) {
    control.disabled = busy;
  }
  $("channel-vods-cancel").disabled = !openingChannelVod;
  if (vodLibrary?.catalog?.loading) {
    for (const id of ["channel-vods-more", "vod-channel-picker", "vod-refresh", "channel-link"]) {
      $(id).disabled = true;
    }
  }
  for (const button of $("channel-vod-list").querySelectorAll("[data-unmark]")) {
    if (vodLibrary?.marking.has(button.dataset.unmark)) button.disabled = true;
  }
}

function vodLibraryRow(label, detail, buttonLabel, action) {
  const row = document.createElement("li");
  const text = document.createElement("div");
  const title = document.createElement("strong");
  title.textContent = label;
  const metadata = document.createElement("small");
  metadata.textContent = detail;
  text.append(title, metadata);
  row.append(text);
  if (action) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "button small";
    button.textContent = buttonLabel;
    button.setAttribute("aria-label", `${buttonLabel}: ${label}`);
    button.addEventListener("click", action);
    row.append(button);
  }
  return { row, text };
}

const automaticStatuses = {
  ready: "Ready to stream",
  completed: "Opened",
  failed: "Unavailable",
  canceled: "Canceled",
};

const vodStatuses = { new: "New", opened: "Opened", done: "Done" };

function channelLabel(channel) {
  return `${channel.platform === "twitch" ? "Twitch" : "Kick"} · ${channel.handle}`;
}

function renderChannelVods() {
  const catalog = vodLibrary?.catalog;
  const rows = (catalog?.vods || []).map(vod => {
    const label = vod.title || "Untitled VOD";
    const date = new Date(vod.date * 1000).toLocaleDateString();
    const hours = Math.floor(vod.duration / 3600);
    const duration = hours ? `${hours}:${formatTime(vod.duration % 3600).padStart(5, "0")}` : formatTime(vod.duration);
    const { row, text } = vodLibraryRow(label, `${date} · ${duration}`, "Open VOD",
      () => void loadPrivateVod(parseVodLink(vod.url), false, $("channel-vods-status"), { reuse: true }));
    const state = document.createElement("small");
    state.dataset.vodStatus = vod.status;
    state.textContent = vodStatuses[vod.status];
    text.append(state);
    const info = document.createElement("div");
    info.className = "channel-vod-info";
    row.prepend(info);
    const thumbnail = channelVodThumbnail(vod.thumbnail);
    if (thumbnail) {
      const img = document.createElement("img");
      img.className = "channel-vod-thumb";
      img.alt = "";
      img.loading = "lazy";
      img.referrerPolicy = "no-referrer";
      img.addEventListener("error", () => img.remove(), { once: true });
      img.src = thumbnail;
      info.append(img);
    }
    info.append(text);
    const actions = document.createElement("div");
    actions.className = "channel-vod-actions";
    actions.append(row.querySelector("button"));
    if (vod.status === "done") {
      const undo = document.createElement("button");
      undo.type = "button";
      undo.className = "button small";
      undo.textContent = "Unmark Done";
      undo.setAttribute("aria-label", `Unmark Done: ${label}`);
      undo.dataset.unmark = vod.url;
      undo.addEventListener("click", () => void saveVodCompletion(vodLibrary, vod.url, false, $("channel-vods-status")));
      actions.append(undo);
    }
    row.append(actions);
    return row;
  });
  $("channel-vod-list").replaceChildren(...rows);
  $("channel-vods-more").hidden = !catalog?.cursor;
  updateVodLibraryControls();
}

async function loadChannelVods(more = false) {
  const library = vodLibrary;
  const id = $("vod-channel-picker").value;
  if (!library || !id || (more && (!library.catalog?.cursor || library.catalog.loading))) return;
  const catalog = more ? library.catalog : { id, vods: [], cursor: null };
  library.catalog = catalog;
  catalog.loading = true;
  const status = $("channel-vods-status");
  status.textContent = "Loading channel VODs…";
  if (!more) renderChannelVods();
  else updateVodLibraryControls();
  const query = catalog.cursor ? `?${new URLSearchParams({ cursor: catalog.cursor })}` : "";
  try {
    const page = await vodAccountRequest(library.api, library.token, `channels/${encodeURIComponent(id)}/vods${query}`);
    if (library !== vodLibrary || catalog !== library.catalog) return;
    const existingIds = new Set(catalog.vods.map(vod => vod.id));
    for (const vod of page.vods) {
      if (existingIds.has(vod.id) || !parseVodLink(vod.url)) continue;
      catalog.vods.push(vod);
      existingIds.add(vod.id);
    }
    catalog.cursor = page.next_cursor;
    status.textContent = !catalog.vods.length && !catalog.cursor ? "No public VODs available." : "";
  } catch (error) {
    if (library !== vodLibrary || catalog !== library.catalog) return;
    if (error.status === 401) clearSession();
    else status.textContent = error.message;
  } finally {
    catalog.loading = false;
    if (library === vodLibrary && catalog === library.catalog) renderChannelVods();
  }
}

async function saveVodCompletion(library, url, done, feedback) {
  if (!library || library !== vodLibrary || library.marking.has(url)) return;
  library.marking.add(url);
  updateVodLibraryControls();
  try {
    const result = await vodAccountRequest(library.api, library.token, "vod-completion", {
      method: "POST", body: { url, done },
    });
    if (library !== vodLibrary) return;
    const vod = library.catalog?.vods.find(item => item.url === url);
    if (vod) {
      vod.status = result.status;
      renderChannelVods();
    }
    if (!done) feedback.textContent = "VOD unmarked.";
  } catch (error) {
    if (library !== vodLibrary) return;
    if (error.status === 401) clearSession();
    else feedback.textContent = `Couldn’t update Done status. ${error.message}`;
  } finally {
    library.marking.delete(url);
    updateVodLibraryControls();
  }
}

function syncChannelPicker(channels, preferred) {
  const picker = $("vod-channel-picker");
  const previous = preferred || picker.value;
  picker.replaceChildren(...channels.map(channel => new Option(channelLabel(channel), channel.id)));
  $("channel-vods").hidden = !channels.length;
  if (!channels.length) {
    if (vodLibrary) vodLibrary.catalog = undefined;
    return;
  }
  if (channels.some(channel => channel.id === previous)) picker.value = previous;
  if (vodLibrary?.catalog?.id !== picker.value) void loadChannelVods();
}

function renderVodLibrary(channels, library, preferred) {
  const channelRows = channels.map(channel => {
    const label = channelLabel(channel);
    const state = channel.check_error || ({ live: "Live", offline: "Offline", checking: "Checking…" })[channel.state];
    const checked = channel.last_checked_at
      ? ` · Checked ${new Date(channel.last_checked_at * 1000).toLocaleString()}` : "";
    const { row, text } = vodLibraryRow(label, state + checked, "Unlink", () => {
      void changeVodLibrary(`channels/${channel.id}`, { method: "DELETE" });
    });
    if (channel.latest_status) {
      const latest = document.createElement("small");
      const status = automaticStatuses[channel.latest_status];
      latest.textContent = [channel.latest_title, status, channel.latest_error].filter(Boolean).join(" · ");
      text.append(latest);
    }
    const previous = channel.last_vod_url && parseVodLink(channel.last_vod_url);
    if (previous) {
      const link = document.createElement("a");
      link.href = previous.url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = "Latest channel VOD";
      const line = document.createElement("small");
      line.append(link);
      text.append(line);
    }
    return row;
  });
  const vodRows = library.map(item => {
    const label = item.auto_title || item.filename;
    const status = [automaticStatuses[item.status], item.error].filter(Boolean).join(" · ");
    const action = ["ready", "completed"].includes(item.status)
      ? () => void loadPrivateVod(item, true, $("auto-vod-status")) : null;
    return vodLibraryRow(label, status, "Open VOD", action).row;
  });
  $("channel-list").replaceChildren(...(channelRows.length
    ? channelRows : [vodLibraryRow("No linked channels", "Link a Twitch or Kick channel to get started.").row]));
  $("auto-vod-list").replaceChildren(...(vodRows.length
    ? vodRows : [vodLibraryRow("No new VODs yet", "New public VODs from your linked channels appear here.").row]));
  syncChannelPicker(channels, preferred);
  const openedUrls = new Set(library.filter(item => ["ready", "completed"].includes(item.status)).map(item => item.vod_url));
  const newlyOpened = vodLibrary?.catalog?.vods.filter(vod => vod.status === "new" && openedUrls.has(vod.url)) || [];
  if (newlyOpened.length) {
    for (const vod of newlyOpened) vod.status = "opened";
    renderChannelVods();
  }
  updateVodLibraryControls();
}

function syncVodLibrary(api, token) {
  if (api && token && vodLibrary?.api === api && vodLibrary.token === token) return;
  clearInterval(vodLibrary?.timer);
  vodLibrary = undefined;
  $("vod-library").hidden = !api || !token;
  $("channel-list").replaceChildren();
  $("auto-vod-list").replaceChildren();
  $("channel-vod-list").replaceChildren();
  $("vod-channel-picker").replaceChildren();
  $("channel-vods").hidden = true;
  $("channel-vods-status").textContent = "";
  $("channel-form").reset();
  $("vod-library-status").textContent = "";
  $("auto-vod-status").textContent = "";
  if (!api || !token) return;
  vodLibrary = { api, token, marking: new Set(), timer: setInterval(() => {
    if (!document.hidden && !operation && !vodLibrary?.mutating &&
        !$("vod-library").contains(document.activeElement)) void refreshVodLibrary();
  }, 30000) };
  void refreshVodLibrary();
}

async function refreshVodLibrary(preferred) {
  const library = vodLibrary;
  if (!library) return;
  const sequence = library.sequence = (library.sequence || 0) + 1;
  try {
    const [channelData, libraryData] = await Promise.all(["channels", "library?automatic=1"].map(path =>
      vodAccountRequest(library.api, library.token, path)));
    if (library !== vodLibrary || sequence !== library.sequence) return;
    renderVodLibrary(channelData.channels, libraryData.library.filter(item => item.auto_title != null), preferred);
    $("vod-library-status").textContent = "";
  } catch (error) {
    if (library !== vodLibrary || sequence !== library.sequence) return;
    if (error.status === 401) clearSession();
    else $("vod-library-status").textContent = error.status === 404
      ? "Linked channels are not supported by this VOD server." : error.message;
  }
}

async function changeVodLibrary(path, options) {
  const library = vodLibrary;
  if (!library || operation || library.mutating) return;
  library.sequence = (library.sequence || 0) + 1;
  library.mutating = true;
  updateVodLibraryControls();
  try {
    const result = await vodAccountRequest(library.api, library.token, path, options);
    if (library !== vodLibrary) return;
    if (options.method === "POST") $("channel-input").value = "";
    await refreshVodLibrary(result?.id);
  } catch (error) {
    if (library !== vodLibrary) return;
    if (error.status === 401) clearSession();
    else $("vod-library-status").textContent = error.message;
  } finally {
    library.mutating = false;
    updateVodLibraryControls();
  }
}

$("channel-form").addEventListener("submit", event => {
  event.preventDefault();
  void changeVodLibrary("channels", {
    method: "POST", body: { channel: $("channel-input").value.trim(), platform: $("channel-platform").value },
  });
});
$("vod-refresh").addEventListener("click", async () => {
  const library = vodLibrary;
  await refreshVodLibrary();
  if (library && library === vodLibrary && !library.catalog?.loading) void loadChannelVods();
});
$("vod-channel-picker").addEventListener("change", () => void loadChannelVods());
$("channel-vods-more").addEventListener("click", () => void loadChannelVods(true));

function syncCaptionCatalog(api, token) {
  if (!api || !token) {
    captionService = undefined;
    return;
  }
  if (captionService?.api === api && captionService.token === token) return;
  const service = { api, token };
  captionService = service;
  void (async () => {
    try {
      service.catalog = await fetchCaptionCatalog(api, token);
    } catch (error) {
      service.error = error.message;
    } finally {
      if (captionService === service) updateControls();
    }
  })();
}

function updateCaptionControls() {
  const { catalog, error } = captionService ?? {};
  const setupPicker = $("setup-language");
  const picker = $("caption-language");
  for (const [select, value] of [[setupPicker, setup.language], [picker, captionLanguage(selected, setup)]]) {
    if (select.catalog !== catalog) {
      const languages = catalog?.languages ?? [{ code: "auto", label: "Auto-detect language" }];
      select.replaceChildren(...languages.map(({ code, label }) => new Option(label, code)));
      select.catalog = catalog;
    }
    select.value = value;
    if (select.selectedIndex < 0) select.value = "auto";
    select.disabled = !catalog?.available;
  }
  setupPicker.disabled ||= Boolean(operation);
  const generated = Boolean(selected?.captionCues?.length);
  $("clear-auto-caption").hidden = !generated;
  $("caption").readOnly = generated;
  const reason = !resolveVodApi() ? "Configure a valid VOD server URL to generate captions."
    : !captionService ? "Sign in with Google to generate captions."
    : error || (!catalog ? "Checking caption server availability…"
    : !catalog.available ? "This VOD server does not offer auto-captions."
    : !validTrim ? "Choose a valid clip trim to generate captions."
    : selected.end - selected.start > catalog.max_seconds + 1e-6
      ? `Shorten the clip to ${catalog.max_seconds} seconds or less to generate captions.`
      : !globalThis.OfflineAudioContext || !globalThis.AudioDecoder ? "This browser does not support audio extraction."
      : "");
  $("auto-caption").disabled = Boolean(reason);
  $("caption-help").textContent = reason ||
    "Generating sends only this clip’s audio to your VOD server, which may use Groq or OpenAI. Auto-captions replace the manual caption until removed.";
}

async function refreshAccount() {
  const api = resolveVodApi();
  if (!api || !authToken || authApi !== api) return;
  const token = authToken;
  try {
    const data = await fetchAccount(api, token);
    if (resolveVodApi() !== api || authToken !== token) return;
    currentUser = data.user;
    currentUsage = data.usage;
    renderAccount();
  } catch (error) {
    if (error.status === 401 && authApi === api && authToken === token) clearSession(true);
  }
}

const oauthNonceStorageKey = "clipper.oauthNonce";
const oauthApiStorageKey = "clipper.oauthApi";

function startGoogleSignIn() {
  if (operation) return;
  const api = resolveVodApi();
  if (!api) {
    $("vod-settings").open = true;
    $("vod-status").textContent = "Enter a valid HTTPS URL in Custom VOD server, or leave it blank for Clipper’s server.";
    $("vod-api-url").focus();
    return;
  }
  saveCustomVodApi();
  const nonce = createOAuthNonce();
  try {
    sessionStorage.setItem(oauthNonceStorageKey, nonce);
    sessionStorage.setItem(oauthApiStorageKey, api);
  } catch {
    $("vod-status").textContent = "Sign-in requires browser session storage to be enabled.";
    return;
  }
  const returnTo = `${window.location.origin}${window.location.pathname}${window.location.search}`;
  window.location.assign(buildGoogleStartUrl(api, returnTo, nonce));
}

async function initAccount() {
  const api = resolveVodApi();
  const fragment = parseAuthFragment(window.location.hash);
  if (fragment) {
    window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
  }
  let expectedNonce = null;
  let expectedApi = null;
  if (fragment) {
    try {
      expectedNonce = sessionStorage.getItem(oauthNonceStorageKey);
      expectedApi = sessionStorage.getItem(oauthApiStorageKey);
      sessionStorage.removeItem(oauthNonceStorageKey);
      sessionStorage.removeItem(oauthApiStorageKey);
    } catch {}
  }
  if (fragment?.error) {
    $("vod-status").textContent = authErrorMessage(fragment.error);
    renderAccount();
    return;
  }
  if (fragment?.code) {
    const exchangeApi = expectedApi || api;
    if (!exchangeApi || !expectedNonce || (api && expectedApi && expectedApi !== api)) {
      $("vod-status").textContent = "Sign-in link expired or started in another browser. Try signing in again.";
      renderAccount();
      return;
    }
    $("vod-status").textContent = "Signing in…";
    try {
      const data = await exchangeAuthCode(exchangeApi, fragment.code, expectedNonce);
      authToken = data.token;
      authApi = exchangeApi;
      currentUser = data.user;
      currentUsage = data.usage;
      writeStoredToken(exchangeApi, authToken);
      $("vod-status").textContent = `Signed in as ${currentUser.display_name || currentUser.email || "your account"}.`;
    } catch (error) {
      clearSession(true);
      $("vod-status").textContent = error.message;
      return;
    }
    renderAccount();
    return;
  }
  const savedToken = readStoredToken(api);
  if (savedToken && api) {
    authToken = savedToken;
    authApi = api;
    await refreshAccount();
  } else {
    renderAccount();
  }
}

$("google-signin").addEventListener("click", startGoogleSignIn);
$("vod-google-signin").addEventListener("click", startGoogleSignIn);
$("sign-out").addEventListener("click", async () => {
  if (operation) return;
  const api = authApi || resolveVodApi();
  const token = authToken;
  clearSession(true);
  $("vod-status").textContent = "Signed out.";
  if (api && token) {
    await signOutAccount(api, token).catch(() => {});
  }
});
$("vod-api-url").addEventListener("change", () => {
  saveCustomVodApi();
  const nextApi = resolveVodApi();
  if (nextApi !== authApi) {
    clearSession(false);
    const savedToken = readStoredToken(nextApi);
    if (savedToken && nextApi) {
      authToken = savedToken;
      authApi = nextApi;
      void refreshAccount();
    }
  }
});

$("vod-stream").addEventListener("submit", async event => {
  event.preventDefault();
  if (operation) return;
  const status = $("vod-status");
  if (!authToken || !currentUser) {
    status.textContent = "Sign in with Google to stream Twitch or Kick VODs.";
    $("vod-google-signin").focus();
    return;
  }
  const vod = parseVodLink($("vod-link").value);
  if (!vod) {
    status.textContent = "Paste a public Twitch or Kick VOD link, not a channel, clip, or live stream.";
    $("vod-link").focus();
    return;
  }
  const api = resolveVodApi();
  if (!api) {
    $("vod-settings").open = true;
    status.textContent = "Enter a valid HTTPS URL in Custom VOD server, or leave it blank for Clipper’s server.";
    $("vod-api-url").focus();
    return;
  }
  saveCustomVodApi();
  void loadPrivateVod(vod, false, status);
});

async function loadPrivateVod(vod, automatic, status, { reuse = false } = {}) {
  const api = resolveVodApi();
  if (!vod || operation || !currentUser || !authToken || authApi !== api) return;
  const library = vodLibrary;
  if (automatic) $("vod-status").textContent = "";
  else $("auto-vod-status").textContent = "";
  $("file-error").textContent = "";
  video.pause();
  vodController = new AbortController();
  openingChannelVod = reuse;
  operation = "stream";
  updateControls();
  status.textContent = "Finding the VOD’s 480p stream…";
  let stream;
  let attach;
  try {
    stream = await openVodStream(automatic ? parseVodLink(vod.vod_url ?? "") : vod, api, authToken, {
      signal: vodController.signal, libraryId: automatic ? vod.id : undefined,
    });
    attach = await prepareHlsPlayer(stream, {
      onFallback: () => {
        if (sourceVod?.hls === stream) $("source-status").textContent = "Streaming through Clipper’s VOD server…";
      },
    });
  } catch (error) {
    stream = null;
    if (error.status === 401) {
      clearSession();
      $("vod-status").textContent = "Your session expired. Sign in with Google to open VODs.";
    } else if (vodController.signal.aborted) {
      status.textContent = "Opening the VOD was canceled.";
    } else {
      if (error.usage) {
        currentUsage = error.usage;
        renderAccount();
      }
      status.textContent = error.message;
    }
  } finally {
    const canceled = document.activeElement === $(reuse ? "channel-vods-cancel" : "vod-cancel");
    vodController = null;
    openingChannelVod = false;
    operation = undefined;
    updateControls();
    if (canceled) $(reuse ? "vod-channel-picker" : automatic ? "vod-refresh" : "vod-submit").focus();
  }
  if (stream) {
    if (stream.usage) currentUsage = stream.usage;
    openStreamingRecording({ url: stream.url, filename: stream.title || stream.filename, height: stream.height, api, hls: stream }, attach,
      { library, url: stream.url, status, catalogOpen: reuse });
    status.textContent = reuse ? "Opening VOD for clipping…" : `${stream.direct ? "Streaming directly from" : "Streaming through Clipper’s server from"} ${stream.url.includes("kick.com") ? "Kick" : "Twitch"}.`;
  }
  if (authToken) void refreshAccount();
}

void initAccount();

$("vod-cancel").addEventListener("click", () => vodController?.abort());
$("channel-vods-cancel").addEventListener("click", () => vodController?.abort());

video.addEventListener("loadedmetadata", async () => {
  const openingSource = file ?? sourceVod;
  const duration = await resolveVideoDuration(video).catch(() => NaN);
  if ((file ?? sourceVod) !== openingSource || video.error) return;
  const supported = Number.isFinite(duration) && duration > 0 && video.videoWidth > 0;
  $("start").max = supported ? duration : "";
  $("end").max = supported ? duration : "";
  $("source-status").textContent = supported
    ? `Recording ready · ${formatTime(duration)}`
    : "This recording can’t be played here. Try an MP4 or WebM video.";
  updateControls();
  if (recordingVod) {
    const { library, url, status, catalogOpen } = recordingVod;
    recordingVod = null;
    if (catalogOpen) status.textContent = supported ? "VOD opened for clipping." : $("source-status").textContent;
    if (supported) void saveVodCompletion(library, url, true, status);
  }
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
  if (recordingVod?.catalogOpen) recordingVod.status.textContent = $("source-status").textContent;
  recordingVod = null;
  $("scan-status").textContent = "";
  updateControls();
});

$("scan").addEventListener("click", async () => {
  if (operation || $("scan").disabled) return;
  scanController = new AbortController();
  const { signal } = scanController;
  operation = "scan";
  video.pause();
  $("scan-status").textContent = "Listening for loud moments…";
  updateControls();
  try {
    const duration = video.duration;
    const length = Number($("length").value);
    const session = authToken && authApi === resolveVodApi() ? { api: authApi, token: authToken } : null;
    const stream = sourceVod?.hls;
    let scanLevels = levels;
    let audioError;
    let replay;
    let candidates;
    const getReplay = async anchors => {
      if (!sourceVod || !session) return null;
      $("scan-status").textContent = "Checking VOD replay chat around likely moments…";
      return fetchReplaySpikes(session.api, session.token, sourceVod.url, anchors, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
      }).catch(() => {
        signal.throwIfAborted();
        return null;
      });
    };
    if (stream) {
      ({ replay, levels: scanLevels, audioError, candidates } = await sampleStreamHighlights(
        stream, duration, length, getReplay, (percent, usingPreviewFallback) => {
          $("scan-status").textContent = usingPreviewFallback
            ? `Reading audio from the preview stream instead… ${percent}%`
            : `Reading short audio windows… ${percent}%`;
        }, signal,
      ));
    } else {
      if (!levels) {
        levels = await scanAudio(file, duration, percent => {
          $("scan-status").textContent = percent === null
            ? "Trying another way to read the sound…"
            : `Listening for loud moments… ${percent}%`;
        }, signal).catch(error => {
          if (signal.aborted || !sourceVod || !session) throw error;
          audioError = error;
          return null;
        });
      }
      scanLevels = levels;
      const audio = audioCandidates(scanLevels ?? [], duration, length);
      replay = await getReplay(replayAnchors(audio, duration));
      candidates = replay?.spikes.length ? fuseCandidates(audio, replay.spikes, duration, length) : audio;
    }
    if (!candidates.length) {
      if (audioError && !replay?.available) throw audioError;
      $("scan-status").textContent = (sourceVod ? "No audio or replay chat spikes found." : "No loud moments found.")
        + " Choose Make my own to set the clip’s start and end.";
      return;
    }
    const spoken = sourceVod && session && captionService?.catalog?.available && $("speech-hooks").checked
      ? await scoreSpokenHooks(candidates, session, duration, captionService.catalog.max_seconds, offeredLanguage(setup.language, captionService.catalog.languages), signal) : null;
    if (sourceVod) candidates = candidates.map(moment => refineBounds(moment, scanLevels ?? [], duration, length));
    const watched = await watchMoments(candidates, signal);
    const highlights = rankMoments(candidates.map(moment => ({ ...moment, ...momentScore(moment.features) })), 5);
    const found = highlights.map(({ start, end, score, reasons }, i) => ({
      start, end, score, reasons, ...newClipFraming(),
      title: `Highlight ${i + 1}`, caption: "", captionStyle: "outline", kind: "suggested",
    }));
    clips.splice(0, clips.length, ...found, ...clips.filter(clip => clip.kind === "manual" || clip.edited));
    $("scan-status").textContent = `Found ${highlights.length} highlight${highlights.length === 1 ? "" : "s"}, best first.`
      + (sourceVod ? (replay?.available ? " Checked replay chat." : " Replay chat unavailable.") : "")
      + (spoken === null ? "" : spoken ? " Checked spoken hooks." : " Spoken hook analysis unavailable.")
      + (watched ? (stream && !layoutAnalysis ? " Checked candidate frames." : ` ${framingSummary(found[0])}`)
        : " The video frames couldn’t be read.")
      + " Pick one to preview and edit.";
    selectClip(found[0]);
  } catch {
    if (scanController.signal.aborted) {
      $("scan-status").textContent = "Scan canceled. Choose Find highlights to try again, or Make my own.";
    } else {
      $("scan-status").textContent = sourceVod?.hls
        ? "Couldn’t scan this stream. Choose Make my own to make a clip anyway."
        : canScanInMemory(file.size, video.duration)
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

async function readClipAudio(bounds, signal) {
  if (sourceVod?.hls) {
    const { extractHlsAudio } = await import("./hls-analysis.mjs");
    return extractHlsAudio(sourceVod.hls, bounds, signal);
  }
  return extractClipAudio(file, bounds, signal);
}

async function scoreSpokenHooks(candidates, { api, token }, duration, maxSeconds, language, signal) {
  let checked = 0;
  const shortlist = candidates.slice(0, 3);
  for (const [i, candidate] of shortlist.entries()) {
    $("scan-status").textContent = `Checking spoken hooks… ${i + 1}/${shortlist.length}`;
    const start = Math.max(candidate.start, candidate.time - 6);
    const end = Math.min(duration, candidate.end, candidate.time + 10, start + maxSeconds);
    if (end - start < 1) continue;
    try {
      const audio = await readClipAudio({ start, end }, signal);
      signal.throwIfAborted();
      const { segments } = await requestCaptions(api, token, audio, language, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(60000)]),
      });
      signal.throwIfAborted();
      candidate.speech = analyzeSpeech(segments, start, end, candidate.time);
      if (candidate.speech?.strength) candidate.features.hook = candidate.speech.strength;
      checked++;
    } catch {
      signal.throwIfAborted();
      break;
    }
  }
  return checked;
}

function detectedFraming(minConfidence) {
  const canvasSize = { width: canvas.width, height: canvas.height };
  return autoFraming(layoutAnalysis, video.videoWidth, video.videoHeight, splitPanes(canvasSize), canvasSize, minConfidence);
}

function newClipFraming() {
  return setupFraming(setup.layout, defaultFraming(), minConfidence => layoutAnalysis ? detectedFraming(minConfidence) : null);
}

function framingSummary(framing) {
  const facecam = layoutAnalysis?.facecam;
  if (setup.layout === "single") return "Clips use the full-screen crop you chose.";
  if (setup.layout === "split") return facecam
    ? `Clips use the facecam + gameplay layout you chose, with the facecam ${describeCorner(facecam.rect)}.`
    : "Clips use the facecam + gameplay layout you chose. No facecam was found, so adjust the panes in the framing editor.";
  if (framing?.layout === "split") return `Facecam found ${describeCorner(facecam.rect)}, so clips use the facecam + gameplay layout.`;
  if (facecam) return `A facecam may be ${describeCorner(facecam.rect)}; choose Detect facecam & gameplay to try it.`;
  return "No facecam found, so clips follow the gameplay action.";
}

async function ensureLayoutAnalysis(sampler, onProgress) {
  layoutAnalysis ??= await analyzeLayout(sampler, video.duration, onProgress);
  return layoutAnalysis;
}

async function openSourceFrames(signal) {
  if (sourceVod?.hls) {
    const { openHlsFrameSampler } = await import("./hls-analysis.mjs");
    return openHlsFrameSampler(sourceVod.hls, video.duration, signal);
  }
  return openFrameSampler(sourceUrl, signal);
}

// Adds on-screen motion and facecam reaction to each moment's features; false when frames can't be read.
async function watchMoments(moments, signal) {
  let sampler;
  const layoutSteps = sourceVod?.hls ? 0 : 12;
  const steps = layoutSteps + moments.length;
  const report = done => {
    $("scan-status").textContent = `Watching the top moments… ${Math.floor(done / steps * 100)}%`;
  };
  try {
    sampler = await openSourceFrames(signal);
    const analysis = layoutSteps ? await ensureLayoutAnalysis(sampler, fraction => report(fraction * layoutSteps)) : layoutAnalysis;
    for (const [i, moment] of moments.entries()) {
      Object.assign(moment.features, visualFeatures(await measureMotion(sampler, moment, analysis)));
      report(layoutSteps + 1 + i);
    }
    return true;
  } catch (error) {
    if (signal.aborted) throw error;
    return false;
  } finally {
    sampler?.close();
  }
}

$("auto-frame").addEventListener("click", async () => {
  if (operation || !selected) return;
  const clip = selected;
  operation = "detect";
  video.pause();
  updateControls();
  const status = $("frame-status");
  status.textContent = "Looking for the facecam and gameplay…";
  let sampler;
  try {
    if (!layoutAnalysis) {
      sampler = await openSourceFrames();
      await ensureLayoutAnalysis(sampler, fraction => {
        status.textContent = `Looking for the facecam and gameplay… ${Math.floor(fraction * 100)}%`;
      });
    }
    const framing = detectedFraming(0);
    Object.assign(clip, structuredClone(framing), { edited: true });
    if (framing.layout === "single") delete clip.single;
    const facecam = layoutAnalysis.facecam;
    status.textContent = framing.layout === "split"
      ? `Facecam ${facecam.method === "border" ? "found" : "estimated"} ${describeCorner(facecam.rect)} (${Math.round(facecam.confidence * 100)}% confidence). Fine-tune it in the framing editor.`
      : "No facecam found. The crop now follows the gameplay action.";
  } catch {
    status.textContent = "Couldn’t read frames from this recording. Try framing it manually in the editor.";
  } finally {
    sampler?.close();
    operation = undefined;
    updateControls();
  }
  if (selected === clip) {
    clearDownload(true);
    $("layout").value = clip.layout;
    paint();
  }
});

$("manual").addEventListener("click", () => {
  const length = Math.min(video.duration, Number($("length").value));
  const start = Math.min(video.currentTime, video.duration - length);
  const clip = { start, end: start + length, ...newClipFraming(), title: `Manual clip ${clips.filter(item => item.kind === "manual").length + 1}`, caption: "", captionStyle: "outline", kind: "manual" };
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
    if (selected.captionCues && (start !== selected.start || end !== selected.end)) {
      delete selected.captionCues;
      $("caption-status").textContent = "Clip timing changed. Generate auto-captions again for the new trim.";
    }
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

$("caption-language").addEventListener("change", event => {
  selected.captionLanguage = event.target.value;
});

function saveSetup(next) {
  setup = { ...setup, ...next };
  writeSetup(storage(), setupStorageKey, setup);
}

$("setup-layout").value = setup.layout;
$("setup-layout").addEventListener("change", event => {
  saveSetup({ layout: event.target.value });
  let reframed = 0;
  for (const clip of clips) {
    if (clip.edited) continue;
    for (const key of ["single", "facecam", "gameplay"]) delete clip[key];
    Object.assign(clip, newClipFraming());
    reframed++;
  }
  if (reframed) {
    const label = event.target.selectedOptions[0].textContent;
    $("scan-status").textContent = `${reframed} unedited clip${reframed === 1 ? "" : "s"} now use${reframed === 1 ? "s" : ""} the ${label} layout. Edited clips keep their framing.`;
  }
  if (selected && !selected.edited) {
    clearDownload(true);
    $("layout").value = selected.layout;
    paint();
  }
});

$("setup-language").addEventListener("change", event => {
  saveSetup({ language: event.target.value });
  updateCaptionControls();
});

$("clear-auto-caption").addEventListener("click", () => {
  delete selected.captionCues;
  selected.edited = true;
  clearDownload(true);
  updateCaptionControls();
  $("caption").focus();
  $("caption-status").textContent = "Auto-captions removed.";
  paint();
});

$("auto-caption").addEventListener("click", async () => {
  if (operation || $("auto-caption").disabled) return;
  const { api, token } = captionService;
  const language = $("caption-language").value;
  const status = $("caption-status");
  operation = "caption";
  video.pause();
  updateControls();
  status.textContent = "Extracting the audio for this clip…";
  try {
    const audio = await readClipAudio(selected);
    status.textContent = "Recognizing speech…";
    const result = await requestCaptions(api, token, audio, language);
    const cues = clipCues(result.segments, selected);
    if (!cues.length) {
      status.textContent = "No speech was recognized. Existing captions were kept.";
      return;
    }
    selected.captionCues = cues;
    selected.edited = true;
    clearDownload(true);
    const detected = language === "auto" && result.language
      ? ` Detected ${languageName(result.language, captionService.catalog?.languages)}.` : "";
    status.textContent = `Generated ${cues.length} timed caption${cues.length === 1 ? "" : "s"}.${detected} Review them before exporting.`;
    paint();
  } catch (error) {
    if (error.status === 401) clearSession(true);
    status.textContent = error.message;
  } finally {
    operation = undefined;
    updateControls();
  }
});

function defaultFraming() {
  return {
    layout: "single",
    crop: 50,
    facecam: { zoom: 300, x: 100, y: 0 },
    gameplay: { zoom: 100, x: 50, y: 50 },
  };
}

function currentRegion(region) {
  return region === "single" ? singleRegion(canvas, video.videoWidth, video.videoHeight, selected)
    : splitRegionRect(splitPanes(canvas)[region], video.videoWidth, video.videoHeight, selected[region]);
}

function paintSourceCrop() {
  const width = Math.min(960, video.videoWidth);
  const height = Math.max(1, Math.round(width * video.videoHeight / video.videoWidth));
  if (sourceCropCanvas.width !== width || sourceCropCanvas.height !== height) {
    sourceCropCanvas.width = width;
    sourceCropCanvas.height = height;
    $("source-crop-view").style.setProperty("--source-ratio", video.videoWidth / video.videoHeight);
  }
  sourceCropCanvas.getContext("2d").drawImage(video, 0, 0, width, height);
  const { x, y, w, h } = currentRegion(cropTarget);
  Object.assign(cropGrid.style, { left: `${x * 100}%`, top: `${y * 100}%`, width: `${w * 100}%`, height: `${h * 100}%` });
  $("crop-size").textContent = `${Math.round(w * video.videoWidth)} × ${Math.round(h * video.videoHeight)} source px`;
}

function selectCropTarget(region) {
  cropTarget = region;
  for (const target of ["facecam", "gameplay"]) $("crop-" + target).setAttribute("aria-pressed", String(target === region));
  cropGrid.setAttribute("aria-label", region === "facecam" ? "Facecam crop grid" : "Gameplay crop grid");
  paint();
}

function framingEdited() {
  selected.edited = true;
  clearDownload(true);
  paint();
}

$("layout").addEventListener("input", event => {
  selected.layout = event.target.value;
  framingEdited();
});
const framingGuides = Object.fromEntries(Object.entries({
  single: "Video",
  facecam: "Facecam",
  gameplay: "Gameplay",
}).map(([region, label]) => {
  const guide = $("framing-guide").content.firstElementChild.cloneNode(true);
  guide.dataset.region = region;
  guide.setAttribute("aria-label", `${label} frame`);
  guide.querySelector(".framing-guide-label").textContent = label;
  if (region !== "single") for (const corner of guide.querySelectorAll(".framing-corner")) corner.remove();
  framingPortrait.append(guide);
  return [region, guide];
}));

function clearFramingRoute() {
  history.replaceState(null, "", location.pathname + location.search);
  syncFramingRoute();
}

function syncFramingRoute() {
  const open = location.hash === framingRoute;
  if (open && (!validTrim || operation)) {
    clearFramingRoute();
    return;
  }
  if (open === framingOpen) return;
  framingOpen = open;
  video.pause();
  if (previewDrag && canvas.hasPointerCapture(previewDrag.id)) canvas.releasePointerCapture(previewDrag.id);
  previewDrag = undefined;
  $("studio-view").hidden = open;
  $("framing-editor").hidden = !open;
  if (open) {
    framingPortrait.prepend(canvas);
    $("framing-playback").append($("playback"));
    const split = selected.layout === "split";
    $("source-crop").hidden = !split;
    $("framing-workspace").classList.toggle("split-framing", split);
    if (split) selectCropTarget("facecam");
    for (const [region, guide] of Object.entries(framingGuides)) guide.hidden = split === (region === "single");
    $("framing-clip-name").textContent = selected.title.trim() || "Untitled clip";
    $("framing-status").textContent = "";
    $("framing-title").focus();
  } else {
    if (cropDrag && cropGrid.hasPointerCapture(cropDrag.id)) cropGrid.releasePointerCapture(cropDrag.id);
    cropDrag = undefined;
    $("review-portrait").prepend(canvas);
    $("review-portrait").after($("playback"));
    $("open-framing").focus();
  }
  paint();
}

$("open-framing").addEventListener("click", () => {
  if (!validTrim || operation) return;
  history.pushState({ framing: true }, "", framingRoute);
  syncFramingRoute();
});
$("close-framing").addEventListener("click", () => {
  if (history.state?.framing) history.back();
  else clearFramingRoute();
});
window.addEventListener("popstate", syncFramingRoute);
window.addEventListener("hashchange", syncFramingRoute);
syncFramingRoute();

function previewPoint(event) {
  const bounds = canvas.getBoundingClientRect();
  return {
    x: (event.clientX - bounds.left) * canvas.width / bounds.width,
    y: (event.clientY - bounds.top) * canvas.height / bounds.height,
  };
}

function framingTarget(point, region) {
  if (selected.layout !== "split") return { region: "single", pane: { width: canvas.width, height: canvas.height, top: 0 } };
  const panes = splitPanes(canvas);
  region ??= point.y < panes.gameplay.top ? "facecam" : "gameplay";
  return { region, pane: panes[region] };
}

function canManipulateFrame() {
  return framingOpen && !operation && validTrim && !video.seeking && video.readyState >= 2;
}

function setRegion(region, next) {
  const current = currentRegion(region);
  if (next.x === current.x && next.y === current.y && next.zoom === current.zoom &&
    next.w === current.w && next.h === current.h) return;
  selected[region] = region === "single" ? next : { rect: next };
  framingEdited();
}

function zoomTarget({ region, pane }, initial, factor, anchor = { x: pane.width / 2, y: pane.height / 2 }) {
  const next = region === "single"
    ? zoomRegion(pane, video.videoWidth, video.videoHeight, initial, initial.zoom * factor, 400, anchor)
    : zoomSplitCrop(pane, video.videoWidth, video.videoHeight, initial, factor, anchor);
  setRegion(region, next);
}

function panTarget({ region, pane }, initial, dx, dy) {
  setRegion(region, region === "single"
    ? panRegion(pane, video.videoWidth, video.videoHeight, initial, dx, dy)
    : panSplitCrop(pane, video.videoWidth, video.videoHeight, initial, dx, dy));
}

function wheelZoomFactor(event) {
  const pixels = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 100 : 1);
  return Math.exp(-Math.max(-100, Math.min(100, pixels)) / 500);
}

function moveCaption(bounds, initial, dx, dy) {
  const previous = selected.captionPosition ?? defaultCaptionPosition;
  const position = dragCaptionPosition(canvas, bounds, initial, dx, dy);
  if (position.x === previous.x && position.y === previous.y) return;
  selected.captionPosition = position;
  framingEdited();
}

framingPortrait.addEventListener("pointerdown", event => {
  if (previewDrag || cropDrag || event.button !== 0 || !canManipulateFrame()) return;
  const point = previewPoint(event);
  const corner = event.target.dataset.corner;
  const target = framingTarget(point, event.target.closest(".framing-guide")?.dataset.region);
  const caption = captionBounds;
  const hitCaption = !corner && caption && point.x >= caption.left && point.x <= caption.left + caption.width &&
    point.y >= caption.top && point.y <= caption.top + caption.height;
  previewDrag = {
    id: event.pointerId, point,
    ...(hitCaption
      ? { caption, initialCaption: selected.captionPosition ?? defaultCaptionPosition }
      : { ...target, corner, initial: currentRegion(target.region) }),
  };
  video.pause();
  canvas.setPointerCapture(event.pointerId);
});

framingPortrait.addEventListener("pointermove", event => {
  const drag = previewDrag;
  if (!drag || drag.id !== event.pointerId || !canManipulateFrame()) return;
  const point = previewPoint(event);
  const dx = point.x - drag.point.x;
  const dy = point.y - drag.point.y;
  if (drag.caption) {
    moveCaption(drag.caption, drag.initialCaption, dx, dy);
  } else if (drag.corner) {
    zoomTarget(drag, drag.initial, cornerZoom(drag.pane, 1, drag.corner, dx, dy));
  } else {
    panTarget(drag, drag.initial, dx, dy);
  }
});

framingPortrait.addEventListener("lostpointercapture", event => {
  if (previewDrag?.id === event.pointerId) previewDrag = undefined;
});

framingPortrait.addEventListener("wheel", event => {
  if (!canManipulateFrame() || previewDrag || cropDrag || event.ctrlKey || event.metaKey || !event.deltaY) return;
  event.preventDefault();
  const point = previewPoint(event);
  const target = framingTarget(point);
  const initial = currentRegion(target.region);
  zoomTarget(target, initial, wheelZoomFactor(event), { x: point.x, y: point.y - target.pane.top });
}, { passive: false });

for (const [region, guide] of Object.entries(framingGuides)) {
  guide.addEventListener("keydown", event => {
    if (!canManipulateFrame() || previewDrag || cropDrag || event.ctrlKey || event.metaKey || event.altKey) return;
    const direction = {
      ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1],
    }[event.key];
    if (!direction && event.key !== "+" && event.key !== "=" && event.key !== "-") return;
    event.preventDefault();
    const target = framingTarget(null, region);
    const initial = currentRegion(region);
    if (!direction) {
      zoomTarget(target, initial, event.key === "-" ? 1 / 1.12 : 1.12);
      return;
    }
    const [dx, dy] = direction;
    if (event.shiftKey) {
      if (captionBounds) moveCaption(captionBounds, selected.captionPosition ?? defaultCaptionPosition, dx * canvas.width / 100, dy * canvas.height / 100);
    } else {
      panTarget(target, initial, dx * target.pane.width * 0.08, dy * target.pane.height * 0.08);
    }
  });
}

for (const region of ["facecam", "gameplay"]) {
  $("crop-" + region).addEventListener("click", () => {
    if (!cropDrag && !previewDrag) selectCropTarget(region);
  });
}

function zoomSourceCrop(factor) {
  if (!canManipulateFrame() || cropDrag || previewDrag) return;
  setRegion(cropTarget, zoomCropRect(currentRegion(cropTarget), factor));
}

$("crop-zoom-in").addEventListener("click", () => zoomSourceCrop(1.2));
$("crop-zoom-out").addEventListener("click", () => zoomSourceCrop(1 / 1.2));
$("source-crop-view").addEventListener("wheel", event => {
  if (!canManipulateFrame() || cropDrag || previewDrag || event.ctrlKey || event.metaKey || !event.deltaY) return;
  event.preventDefault();
  zoomSourceCrop(wheelZoomFactor(event));
}, { passive: false });

cropGrid.addEventListener("pointerdown", event => {
  if (!canManipulateFrame() || cropDrag || previewDrag || event.button !== 0) return;
  cropDrag = { id: event.pointerId, x: event.clientX, y: event.clientY, initial: currentRegion(cropTarget), handle: event.target.dataset.handle };
  video.pause();
  cropGrid.setPointerCapture(event.pointerId);
});

cropGrid.addEventListener("pointermove", event => {
  if (cropDrag?.id !== event.pointerId || !canManipulateFrame()) return;
  const bounds = sourceCropCanvas.getBoundingClientRect();
  const dx = (event.clientX - cropDrag.x) / bounds.width;
  const dy = (event.clientY - cropDrag.y) / bounds.height;
  const { handle, initial } = cropDrag;
  setRegion(cropTarget, handle ? resizeCropRect(initial, handle, dx, dy) : moveCropRect(initial, dx, dy));
});

cropGrid.addEventListener("lostpointercapture", event => {
  if (cropDrag?.id === event.pointerId) cropDrag = undefined;
});

cropGrid.addEventListener("keydown", event => {
  if (!canManipulateFrame() || cropDrag || previewDrag || event.ctrlKey || event.metaKey || event.altKey) return;
  const direction = {
    ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1],
  }[event.key];
  if (!direction && !["+", "=", "-"].includes(event.key)) return;
  event.preventDefault();
  if (!direction) {
    zoomSourceCrop(event.key === "-" ? 1 / 1.2 : 1.2);
    return;
  }
  const [dx, dy] = direction;
  const initial = currentRegion(cropTarget);
  const x = dx / video.videoWidth;
  const y = dy / video.videoHeight;
  setRegion(cropTarget, event.shiftKey ? resizeCropRect(initial, dx ? "e" : "s", x, y) : moveCropRect(initial, x, y));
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
    $(framingOpen ? "framing-status" : "trim-status").textContent = "The preview could not play. Try opening the source video again.";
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
  let fetchError = null;
  try {
    let source = file, clip = selected, frameRate = 30;
    let sourceSize = { width: video.videoWidth, height: video.videoHeight };
    if (sourceVod?.hls) {
      try {
        if (!authToken || authApi !== sourceVod.api) {
          throw new Error("Sign in with Google again to export this VOD clip at full quality.");
        }
        $("export-status").textContent = "Fetching this clip from the original VOD at full quality (up to 1080p60)…";
        const fetched = await fetchClipWindow(sourceVod.url, selected, sourceVod.api, authToken, {
          signal: new AbortController().signal,
          onStage: stage => {
            if (stage === "downloading") $("export-status").textContent = "Downloading the full-quality clip…";
          },
        });
        source = fetched.file;
        clip = windowClip(selected, fetched.offset);
        sourceSize = { width: fetched.width, height: fetched.height };
        frameRate = exportFrameRate(fetched.fps);
        $("export-status").textContent = `Encoding your clip from the native ${fetched.height}p${frameRate} source… Keep this tab visible.`;
      } catch (error) {
        if (error.status === 401) clearSession();
        fetchError = error;
        throw error;
      }
    }
    const blob = await exportClip(source, clip, progress => {
      const percent = Math.floor(progress * 100);
      if (percent === previousPercent) return;
      previousPercent = percent;
      $("export-progress").textContent = ` · ${percent}%`;
    }, () => {
      previousPercent = -1;
      $("export-status").textContent = "Loading the compatibility encoder for this recording…";
    }, frameRate, sourceSize);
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
    $("export-status").textContent = fetchError
      ? `Couldn’t fetch the full-quality clip: ${fetchError.message}`
      : "Couldn’t prepare the download. Try a shorter clip or open Clipper in a current desktop browser.";
  } finally {
    $("export-progress").textContent = "";
    operation = undefined;
    updateControls();
  }
});
$("export-support").hidden = supportsExport;
