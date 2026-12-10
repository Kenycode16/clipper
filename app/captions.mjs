const rtlLetter = /(?=\p{L})[\p{Script=Arabic}\p{Script=Hebrew}]/u;

export function captionDirection(text) {
  const firstLetter = text.match(/\p{L}/u)?.[0];
  return firstLetter && rtlLetter.test(firstLetter) ? "rtl" : "ltr";
}

export function activeCue(cues, time) {
  return cues.find(({ start, end }) => start <= time && time < end);
}

export function captionAt(clip, time) {
  return clip.captionCues?.length ? activeCue(clip.captionCues, time)?.text ?? "" : clip.caption;
}

export function clipCues(segments, { start, end }) {
  const cues = [];
  if (!Array.isArray(segments)) return cues;
  for (const segment of segments) {
    if (!Number.isFinite(segment?.start) || !Number.isFinite(segment?.end) ||
        typeof segment.text !== "string") continue;
    const from = Math.max(start, start + segment.start, cues.at(-1)?.end ?? start);
    const to = Math.min(end, start + segment.end);
    const text = segment.text.trim();
    if (to > from && text) cues.push({ start: from, end: to, text });
  }
  return cues;
}
