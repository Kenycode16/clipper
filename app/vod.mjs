const vodPattern = /^https?:\/\/(?:www\.)?(?:twitch\.tv\/videos\/([0-9]{1,20})|kick\.com\/([a-z0-9_-]{1,64})\/videos\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}))\/?(?:[?#][^\s]*)?$/i;
const MAX_BUSY_RETRIES = 60;

export function parseVodLink(value) {
  const match = vodPattern.exec(value.trim());
  if (!match) return null;
  const [, twitchId, channel, kickId] = match;
  if (twitchId) return { url: `https://www.twitch.tv/videos/${twitchId}`, filename: `twitch-${twitchId}.mp4` };
  const id = kickId.toLowerCase();
  return { url: `https://kick.com/${channel.toLowerCase()}/videos/${id}`, filename: `kick-${id}.mp4` };
}

export function normalizeVodApi(value) {
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash ||
      !(url.protocol === "https:" || (url.protocol === "http:" && loopback))) return null;
  return url.href.replace(/\/+$/, "");
}

function waitToPoll(ms, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    function abort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener("abort", abort, { once: true });
  });
}

function apiRequester(key, fetcher, signal) {
  const headers = { Authorization: `Bearer ${key}` };
  const options = { headers, credentials: "omit", redirect: "error" };
  async function request(url, init) {
    let response;
    try {
      response = await fetcher(url, { ...options, signal, ...init });
    } catch (error) {
      if (signal.aborted) throw error;
      throw new Error("Couldn’t reach the VOD import server. Check its URL and that it allows this site.");
    }
    if (!response.ok) {
      const body = await response.json().catch(() => null);
      const error = new Error(body?.error || `The VOD import server returned an error (${response.status}).`);
      error.status = response.status;
      if (body?.code) error.code = body.code;
      if (body?.usage) error.usage = body.usage;
      throw error;
    }
    return response;
  }
  return { headers, options, request };
}

function hlsUrl(value, api) {
  if (typeof value !== "string") return null;
  if (value.startsWith("/v1/hls/")) return `${api}${value}`;
  let url;
  try {
    url = new URL(value, `${api}/`);
  } catch {
    return null;
  }
  return url.protocol === "https:" || url.href.startsWith(`${api}/v1/hls/`) ? url.href : null;
}

// True when this browser may read the playlist and its first chunk straight from Twitch or Kick.
export async function canStreamDirect(playlistUrl, { fetcher = fetch, signal } = {}) {
  const read = async (url, headers = {}) => {
    const controller = new AbortController();
    const response = await fetcher(url, {
      credentials: "omit", cache: "no-store", headers, signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
    });
    if (!response.ok) throw new Error("Not readable");
    return { response, done: () => controller.abort() };
  };
  try {
    const { response } = await read(playlistUrl);
    const text = await response.text();
    if (!text.startsWith("#EXTM3U") || /#EXT-X-(STREAM-INF|KEY:METHOD=(?!NONE))/.test(text)) return false;
    const chunk = text.split(/\r?\n/).find(line => line && !line.startsWith("#"));
    if (!chunk) return false;
    const { done } = await read(new URL(chunk, playlistUrl).href, { Range: "bytes=0-1023" });
    done();
    return true;
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}

// Resolves a VOD to its low-resolution HLS playlist; nothing is downloaded before playback starts.
export async function openVodStream(vod, api, key, { signal, fetcher = fetch, importId, probe = canStreamDirect }) {
  const { headers, request } = apiRequester(key, fetcher, signal);
  signal.throwIfAborted();
  const response = await request(`${api}/v1/streams`, {
    method: "POST", headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(importId ? { import_id: importId } : { url: vod.url }),
  });
  const data = await response.json();
  const preview = { direct: hlsUrl(data?.preview?.url, api), proxy: hlsUrl(data?.preview?.proxy, api) };
  const source = parseVodLink(data?.url ?? "");
  if (!source || !preview.direct || !preview.proxy?.startsWith(`${api}/v1/hls/`) ||
      !Number.isFinite(data.duration) || data.duration <= 0) {
    throw new Error("The VOD server returned an invalid stream.");
  }
  const direct = await probe(preview.direct, { fetcher, signal });
  signal.throwIfAborted();
  const scanDirect = hlsUrl(data?.scan?.url, api);
  const scanProxy = hlsUrl(data?.scan?.proxy, api);
  const scanPlaylistUrl = scanDirect === preview.direct ? undefined
    : (direct && scanDirect) || (scanProxy?.startsWith(`${api}/v1/hls/`) ? scanProxy : undefined);
  return {
    ...source,
    id: data.id,
    api,
    title: typeof data.title === "string" ? data.title : source.filename,
    duration: data.duration,
    height: Number.isFinite(data.preview.height) ? data.preview.height : null,
    direct,
    usage: data.usage,
    playlistUrl: direct ? preview.direct : preview.proxy,
    proxyUrl: preview.proxy,
    scanPlaylistUrl,
  };
}

export function vodSourceUrl(vod) {
  return parseVodLink(vod?.url ?? vod?.vod_url ?? "")?.url ?? null;
}

export function exportFrameRate(fps) {
  return fps >= 50 ? 60 : 30;
}

// Map a clip from preview-recording time to the fetched window, which starts on an HLS segment boundary.
export function windowClip(clip, offset) {
  const shift = time => time - clip.start + offset;
  const windowed = { ...clip, start: offset, end: shift(clip.end) };
  if (clip.captionCues) {
    windowed.captionCues = clip.captionCues.map(cue => ({ ...cue, start: shift(cue.start), end: shift(cue.end) }));
  }
  return windowed;
}

export async function fetchClipWindow(vodUrl, clip, api, key, {
  signal, onStage = () => {}, fetcher = fetch, pollInterval = 1000,
}) {
  const clips = `${api}/v1/clips`;
  const { headers, options, request } = apiRequester(key, fetcher, signal);
  let job;
  try {
    signal.throwIfAborted();
    onStage("fetching");
    const created = await request(clips, {
      signal: undefined,
      method: "POST", headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ url: vodUrl, start: clip.start, end: clip.end }),
    });
    const receipt = await created.json();
    if (!/^[0-9a-f]{32}$/.test(receipt?.id)) throw new Error("The import server returned an invalid clip job.");
    job = `${clips}/${receipt.id}`;
    let status;
    while (true) {
      signal.throwIfAborted();
      status = await (await request(job)).json();
      if (status.state === "ready") break;
      if (status.state === "failed") throw new Error(status.error || "The import server couldn’t fetch this clip.");
      if (status.state !== "fetching") throw new Error("The import server returned an unknown clip status.");
      await waitToPoll(pollInterval, signal);
    }
    const { offset, width, height, fps } = status;
    if (![offset, width, height].every(Number.isFinite) || offset < 0 || width <= 0 || height <= 0) {
      throw new Error("The import server returned invalid clip details.");
    }
    onStage("downloading");
    let response;
    for (let attempt = 0; ; attempt++) {
      try {
        response = await request(`${job}/video`);
        break;
      } catch (error) {
        if (error.code !== "delivery_busy" || attempt >= MAX_BUSY_RETRIES) throw error;
        await waitToPoll(pollInterval, signal);
      }
    }
    if (response.headers.get("Content-Type") !== "video/mp4") throw new Error("The import server didn’t return an MP4.");
    const blob = await response.blob();
    if (!blob.size) throw new Error("The import server returned an empty clip.");
    return {
      file: new File([blob], "clip-window.mp4", { type: "video/mp4" }),
      offset, width, height, fps: Number.isFinite(fps) ? fps : null,
    };
  } finally {
    if (job) void fetcher(job, { ...options, method: "DELETE", keepalive: true }).catch(() => {});
  }
}

export function channelVodThumbnail(value) {
  try {
    const url = new URL(value);
    return ["https://static-cdn.jtvnw.net", "https://web.kick.com"].includes(url.origin) &&
      !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}
