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
  signal, onStage, fetcher = fetch, pollInterval, reuse = false,
}) {
  return receiveVod(vod, api, key, { signal, onStage, fetcher, pollInterval, reuse });
}

export async function openImportedVod(vod, api, key, {
  signal, onStage, fetcher = fetch, pollInterval,
}) {
  if (!/^[0-9a-f]{32}$/.test(vod?.id)) throw new Error("The import server returned an invalid job.");
  return receiveVod(vod, api, key, { signal, onStage, fetcher, pollInterval, existingJob: vod.id });
}

async function receiveVod(vod, api, key, { signal, onStage, fetcher, pollInterval, existingJob, reuse }) {
  const imports = `${api}/v1/imports`;
  const headers = { Authorization: `Bearer ${key}` };
  const options = { headers, credentials: "omit", redirect: "error" };
  const showCanceled = () => onStage("canceled");
  let job;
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
        body: JSON.stringify(reuse ? { url: vod.url, reuse } : { url: vod.url }),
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
        if (!(error.status === 503 && error.code === "delivery_busy") &&
            !(error.status === 409 && error.code === "recording_busy")) throw error;
        onStage("waitingForDelivery");
        await waitToPoll(pollInterval ?? 2000, signal);
      }
    }
    onStage("downloading");
    if (response.headers.get("Content-Type") !== "video/mp4") {
      throw new Error("The import server didn’t return an MP4.");
    }
    const blob = await response.blob().catch(() => {
      throw new Error("The full VOD couldn’t be downloaded. Check your connection and available browser storage.");
    });
    if (!blob.size) throw new Error("The import server returned an empty recording.");
    return new File([blob], vod.filename, { type: "video/mp4" });
  } finally {
    signal.removeEventListener("abort", showCanceled);
    if (job && !existingJob && !reuse) {
      void fetcher(job, { ...options, method: "DELETE", keepalive: true }).catch(() => {});
    }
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
