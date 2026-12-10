const clamp = (value, min = 0, max = 1) => Math.min(max, Math.max(min, value));

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

// Loudness gain over the surrounding background, and how long the clip stays above it.
export function audioFeatures(levels, moment) {
  const floor = Math.max(1e-3, median(levels.map(({ rms }) => rms)) * 0.25);
  const background = Math.max(moment.background, floor);
  const gainDb = 20 * Math.log10(Math.max(moment.sustained, background) / background);
  const inside = levels.filter(({ time }) => time >= moment.start && time < moment.end);
  const spacing = inside.length > 1 ? Math.min(0.5, (inside.at(-1).time - inside[0].time) / (inside.length - 1)) : 0.5;
  const loudSeconds = inside.filter(({ rms }) => rms > background * 1.6).length * spacing;
  return { gainDb, spike: clamp(gainDb / 12), sustain: clamp(loudSeconds / 6) };
}

// Mean absolute luma change between frames about a fifth of a second apart, on a 0–255 scale.
export function visualFeatures({ gameplay, facecam }) {
  return {
    motion: clamp(gameplay / 20),
    ...(facecam === null || facecam === undefined ? {} : { reaction: clamp(facecam / 12) }),
  };
}

const WEIGHTS = { spike: 0.45, sustain: 0.15, motion: 0.2, reaction: 0.2 };

export function momentScore(features) {
  const used = Object.keys(WEIGHTS).filter(key => Number.isFinite(features[key]));
  const total = used.reduce((sum, key) => sum + WEIGHTS[key], 0);
  const base = total ? used.reduce((sum, key) => sum + WEIGHTS[key] * features[key], 0) / total : 0;
  const lift = 1 - (1 - 0.45 * (features.chat ?? 0)) * (1 - 0.30 * (features.hook ?? 0));
  const score = Math.round(100 * (base + (1 - base) * lift));
  const reasons = [];
  if (features.spike >= 0.5) reasons.push(`Loud spike +${Math.round(features.gainDb)} dB`);
  if (features.sustain >= 0.5) reasons.push("Sustained hype");
  if (features.motion >= 0.5) reasons.push("Fast action");
  if (features.reaction >= 0.5) reasons.push("Facecam reaction");
  if (features.chat >= 0.35) reasons.push("Chat spike");
  if (features.hook >= 0.65) reasons.push("Spoken hook");
  return { score, reasons };
}

export function rankMoments(moments, limit = 5) {
  const ranked = moments
    .map((moment, index) => ({ moment, index }))
    .sort((a, b) => b.moment.score - a.moment.score || a.index - b.index);
  const selected = [];
  for (const { moment } of ranked) {
    if (selected.length >= limit) break;
    if (!selected.some(clip => moment.start < clip.end - 1e-6 && moment.end > clip.start + 1e-6)) {
      selected.push(moment);
    }
  }
  return selected;
}
