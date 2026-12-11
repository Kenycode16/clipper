import { findMoments } from "./highlights.mjs";
import { audioFeatures } from "./moments.mjs";

const MAX_ANCHORS = 8;
const MAX_OFFSET = 48 * 60 * 60;
const round = value => Math.round(value * 100) / 100;
const hookPattern = /\b(?:no way|wait|what just happened|did you see|watch this|let'?s go|oh my god|clip (?:it|that)|laugh(?:s|ing)?|laughter)\b|[!?]/i;

export function replayAnchors(moments, duration) {
  const anchors = [];
  for (const { time } of moments.slice(0, 6)) {
    if (time <= MAX_OFFSET && anchors.every(other => Math.abs(other - time) >= 10)) anchors.push(Math.floor(time));
  }
  const slots = MAX_ANCHORS - anchors.length;
  const span = Math.min(duration, MAX_OFFSET);
  for (let i = 0; i < slots; i++) {
    const time = Math.floor((i + 0.5) * span / slots);
    if (anchors.every(other => Math.abs(other - time) >= 10)) anchors.push(time);
  }
  return anchors;
}

export async function sampleStreamHighlights(source, duration, length, getReplay, onProgress, signal, loadMedia) {
  const { hlsAudioWindows, scanHlsAudio } = await import("./hls-analysis.mjs");
  const replay = await getReplay(replayAnchors([], duration));
  const windows = hlsAudioWindows(replay?.spikes ?? [], duration);
  let levels = [];
  let audioError;
  try {
    signal.throwIfAborted();
    if (windows.length) {
      onProgress?.(0);
      const hasScanRendition = source.scanPlaylistUrl && source.scanPlaylistUrl !== source.playlistUrl;
      if (hasScanRendition) {
        levels = await scanHlsAudio({ ...source, playlistUrl: source.scanPlaylistUrl }, windows, onProgress, signal, loadMedia).catch(() => {
          signal.throwIfAborted();
          return [];
        });
      }
      if (!levels.length) {
        signal.throwIfAborted();
        const previewProgress = hasScanRendition ? percent => onProgress?.(percent, true) : onProgress;
        if (hasScanRendition) previewProgress(0);
        levels = await scanHlsAudio(source, windows, previewProgress, signal, loadMedia);
      }
    }
  } catch (error) {
    signal.throwIfAborted();
    audioError = error;
  }
  const audio = audioCandidates(levels, duration, length);
  const candidates = replay?.spikes.length ? fuseCandidates(audio, replay.spikes, duration, length) : audio;
  return { replay, levels, audioError, candidates };
}

export async function fetchReplaySpikes(api, token, url, anchors, { signal, fetcher = fetch } = {}) {
  const response = await fetcher(`${api}/v1/chat-replay`, {
    method: "POST", credentials: "omit", redirect: "error", signal,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ url, anchors }),
  });
  if (!response.ok) throw new Error("Chat replay unavailable.");
  const data = await response.json();
  if (typeof data?.available !== "boolean" || !Array.isArray(data.spikes)) throw new Error("Invalid chat replay.");
  return {
    available: data.available,
    spikes: data.spikes.filter(spike => Number.isFinite(spike?.time) && spike.time >= 0 &&
      Number.isFinite(spike.end) && spike.end >= spike.time &&
      Number.isFinite(spike.strength) && spike.strength > 0 && spike.strength <= 1),
  };
}

export function audioCandidates(levels, duration, length) {
  return findMoments(levels, duration, length, 10)
    .map(moment => ({ ...moment, features: audioFeatures(levels, moment) }));
}

export function fuseCandidates(audio, spikes, duration, targetLength) {
  const length = Math.min(duration, targetLength);
  const candidates = audio.map(moment => ({ ...moment, features: { ...moment.features } }));
  for (const chat of [...spikes].sort((a, b) => b.strength - a.strength)) {
    if (chat.time >= duration) continue;
    let nearby;
    let distance = 9;
    for (const moment of candidates) {
      const gap = Math.abs(chat.time - moment.time);
      if (gap <= 8 && gap < distance) {
        nearby = moment;
        distance = gap;
      }
    }
    if (nearby) {
      if (!nearby.chat) {
        nearby.chat = chat;
        nearby.features.chat = chat.strength;
      }
    } else {
      const start = Math.max(0, Math.min(chat.time - length * 0.4, duration - length));
      candidates.push({ time: chat.time, start, end: start + length, chat,
        features: { spike: 0, sustain: 0, chat: chat.strength } });
    }
  }
  const salience = ({ features: { spike, sustain, chat = 0 } }) =>
    Math.max(spike, chat * 0.8) + spike * chat * 0.5 + sustain * 0.15;
  return candidates.sort((a, b) => salience(b) - salience(a)).slice(0, 10);
}

export function analyzeSpeech(segments, start, end, peak) {
  const speech = segments.filter(cue => Number.isFinite(cue?.start) && Number.isFinite(cue.end) &&
    cue.start >= 0 && cue.start < cue.end && cue.end <= end - start + 0.001 && typeof cue.text === "string")
    .map(cue => ({ start: cue.start + start, end: Math.min(end, cue.end + start), hook: hookPattern.test(cue.text) }))
    .filter(cue => cue.start <= peak + 7 && cue.end >= peak - 5);
  if (!speech.length) return null;
  const hook = speech.filter(cue => cue.hook);
  return {
    start: Math.min(...speech.map(cue => cue.start)),
    end: Math.max(...speech.map(cue => cue.end)),
    strength: hook.length ? Math.min(1, 0.65 + hook.length * 0.15) : 0,
  };
}

export function refineBounds(moment, levels, duration, targetLength) {
  if (!moment.chat && !moment.speech) return moment;
  const maxLength = Math.min(targetLength, duration);
  const minLength = Math.min(maxLength, Math.max(8, targetLength * 0.45));
  const threshold = Math.max(0.015, (moment.background ?? 0) * 1.6, (moment.sustained ?? 0) * 0.35);
  const active = levels.filter(({ time, rms }) => time >= moment.time - 6 && time <= moment.time + 10 && rms > threshold);
  const onset = Math.min(moment.time, active[0]?.time ?? Infinity, moment.chat?.time ?? Infinity, moment.speech?.start ?? Infinity);
  const decay = Math.max(moment.time, active.at(-1)?.time ?? 0, moment.chat?.end ?? 0, moment.speech?.end ?? 0);
  const start = Math.max(0, Math.min(onset - 1.5, duration - minLength));
  const end = Math.max(start + minLength, Math.min(duration, start + maxLength, decay + 1.5));
  const refined = { ...moment, start: round(start), end: Math.min(duration, round(end)) };
  if (Number.isFinite(moment.sustained)) {
    const trimmedPeak = moment.time < refined.start || moment.time >= refined.end;
    const features = audioFeatures(levels, trimmedPeak ? { ...refined, sustained: refined.background } : refined);
    refined.features = { ...moment.features, ...features };
  }
  return refined;
}
