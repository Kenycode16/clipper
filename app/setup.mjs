export const layoutChoices = ["auto", "single", "split"];
export const defaultSetup = Object.freeze({ layout: "auto", language: "auto" });

export function normalizeSetup(value) {
  const layout = layoutChoices.includes(value?.layout) ? value.layout : defaultSetup.layout;
  const language = typeof value?.language === "string" && /^[A-Za-z0-9-]{1,32}$/.test(value.language)
    ? value.language : defaultSetup.language;
  return { layout, language };
}

export function readSetup(storage, key) {
  try {
    return normalizeSetup(JSON.parse(storage?.getItem(key) ?? "null"));
  } catch {
    return { ...defaultSetup };
  }
}

export function writeSetup(storage, key, setup) {
  try {
    storage?.setItem(key, JSON.stringify(normalizeSetup(setup)));
  } catch {}
}

// Framing for a new clip from the chosen layout; `detect(minConfidence)` returns autoFraming's result or null.
export function setupFraming(layout, defaults, detect) {
  if (layout === "single") {
    const detected = detect(0.5);
    return { ...defaults, layout: "single", ...detected && { crop: detected.crop } };
  }
  if (layout === "split") {
    const detected = detect(0);
    return detected?.layout === "split"
      ? { ...defaults, ...detected }
      : { ...defaults, ...detected && { crop: detected.crop }, layout: "split" };
  }
  return { ...defaults, ...detect(0.5) };
}

export function captionLanguage(clip, setup) {
  return clip?.captionLanguage ?? setup.language;
}

export function offeredLanguage(code, languages = []) {
  return languages.some(entry => entry.code === code) ? code : "auto";
}

export function languageName(code, languages = []) {
  if (!code) return "";
  const listed = languages.find(entry => entry.code === code && code !== "auto");
  if (listed) return listed.label;
  try {
    return new Intl.DisplayNames(["en"], { type: "language" }).of(code) || code;
  } catch {
    return code;
  }
}
