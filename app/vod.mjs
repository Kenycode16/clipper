const vodPattern = /^https?:\/\/(?:www\.)?(?:twitch\.tv\/videos\/([0-9]{1,20})|kick\.com\/([a-z0-9_-]{1,64})\/videos\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}))\/?(?:[?#][^\s]*)?$/i;
const initialPollDelays = [750, 750, 750, 750, 1000];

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

export async function importVod(vod, api, key, {
  signal, onStage, fetcher = fetch, pollInterval,
}) {
  return receiveVod(vod, api, key, { signal, onStage, fetcher, pollInterval });
}

export async function openImportedVod(vod, api, key, {
  signal, onStage, fetcher = fetch, pollInterval,
}) {
  if (!/^[0-9a-f]{32}$/.test(vod?.id)) throw new Error("The import server returned an invalid job.");
  return receiveVod(vod, api, key, { signal, onStage, fetcher, pollInterval, existingJob: vod.id });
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

async function receiveVod(vod, api, key, { signal, onStage, fetcher, pollInterval, existingJob }) {
  const imports = `${api}/v1/imports`;
  const { headers, options, request } = apiRequester(key, fetcher, signal);
  const showCanceled = () => onStage("canceled");
  let job;
  signal.addEventListener("abort", showCanceled, { once: true });
  try {
    signal.throwIfAborted();
    if (existingJob) {
      job = `${imports}/${existingJob}`;
    } else {
      onStage("starting");
      const created = await request(imports, {
        // Keep the receipt readable so a canceled import can still release its server job.
        signal: undefined,
        method: "POST", headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ url: vod.url }),
      });
      const receipt = await created.json();
      if (!/^[0-9a-f]{32}$/.test(receipt?.id)) throw new Error("The import server returned an invalid job.");
      job = `${imports}/${receipt.id}`;
      signal.throwIfAborted();
      onStage("fetching");
      let received = 0;
      let polls = 0;
      while (true) {
        const status = await (await request(job)).json();
        signal.throwIfAborted();
        if (status.state === "ready") break;
        if (status.state === "failed") throw new Error(status.error || "The import server couldn’t fetch this VOD.");
        if (status.state !== "fetching") throw new Error("The import server returned an unknown job status.");
        const receivedMiB = Math.floor(status.received_bytes / 1024 ** 2);
        if (receivedMiB > received) {
          received = receivedMiB;
          onStage("fetching", received);
        }
        await waitToPoll(pollInterval ?? initialPollDelays[polls++] ?? 2000, signal);
      }
    }

    let response;
    while (true) {
      try {
        response = await request(`${job}/video`);
        break;
      } catch (error) {
        if (error.status !== 503 || error.code !== "delivery_busy") throw error;
        onStage("waitingForDelivery");
        await waitToPoll(pollInterval ?? 2000, signal);
      }
    }
    onStage("downloading");
    if (response.headers.get("Content-Type") !== "video/mp4") {
      throw new Error("The import server didn’t return an MP4.");
    }
    const blob = await response.blob().catch(() => {
      throw new Error("The VOD preview couldn’t be downloaded. Check your connection and available browser storage.");
    });
    if (!blob.size) throw new Error("The import server returned an empty recording.");
    return new File([blob], vod.filename, { type: "video/mp4" });
  } finally {
    signal.removeEventListener("abort", showCanceled);
    if (job && !existingJob) void fetcher(job, { ...options, method: "DELETE", keepalive: true }).catch(() => {});
  }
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
    const response = await request(`${job}/video`);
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
