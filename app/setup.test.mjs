import assert from "node:assert/strict";
import test from "node:test";
import { captionLanguage, languageName, offeredLanguage, normalizeSetup, readSetup, setupFraming, writeSetup } from "./setup.mjs";

const defaults = () => ({ layout: "single", crop: 50, facecam: { zoom: 300, x: 100, y: 0 }, gameplay: { zoom: 100, x: 50, y: 50 } });
const split = { layout: "split", crop: 30, facecam: { zoom: 400, x: 90, y: 10 }, gameplay: { zoom: 120, x: 40, y: 50 } };

test("auto layout uses the confident detection and falls back to the default crop", () => {
  assert.deepEqual(setupFraming("auto", defaults(), () => null), defaults());
  assert.deepEqual(setupFraming("auto", defaults(), min => min === 0.5 ? split : null), split);
  assert.deepEqual(setupFraming("auto", defaults(), () => ({ layout: "single", crop: 70 })), { ...defaults(), crop: 70 });
});

test("full-screen layout keeps the detected crop but never splits", () => {
  assert.deepEqual(setupFraming("single", defaults(), () => split), { ...defaults(), crop: 30 });
  assert.deepEqual(setupFraming("single", defaults(), () => null), defaults());
});

test("split layout uses any detected facecam, otherwise default panes", () => {
  const confidences = [];
  assert.deepEqual(setupFraming("split", defaults(), min => (confidences.push(min), split)), split);
  assert.deepEqual(confidences, [0]);
  assert.deepEqual(setupFraming("split", defaults(), () => ({ layout: "single", crop: 60 })), { ...defaults(), crop: 60, layout: "split" });
  assert.deepEqual(setupFraming("split", defaults(), () => null), { ...defaults(), layout: "split" });
});

test("normalizes stored setup choices", () => {
  assert.deepEqual(normalizeSetup(null), { layout: "auto", language: "auto" });
  assert.deepEqual(normalizeSetup({ layout: "split", language: "ar-TN" }), { layout: "split", language: "ar-TN" });
  assert.deepEqual(normalizeSetup({ layout: "single", language: "zh-Hans" }), { layout: "single", language: "zh-Hans" });
  assert.deepEqual(normalizeSetup({ layout: "grid", language: "<script>" }), { layout: "auto", language: "auto" });
});

test("reads and writes setup through storage, tolerating failures", () => {
  const values = new Map();
  const storage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
  assert.deepEqual(readSetup(storage, "k"), { layout: "auto", language: "auto" });
  writeSetup(storage, "k", { layout: "single", language: "fr" });
  assert.deepEqual(readSetup(storage, "k"), { layout: "single", language: "fr" });
  values.set("k", "{bad json");
  assert.deepEqual(readSetup(storage, "k"), { layout: "auto", language: "auto" });
  assert.deepEqual(readSetup(null, "k"), { layout: "auto", language: "auto" });
  writeSetup({ setItem() { throw new Error("full"); } }, "k", {});
});

test("clips follow the setup language until given their own", () => {
  assert.equal(captionLanguage(undefined, { language: "fr" }), "fr");
  assert.equal(captionLanguage({}, { language: "fr" }), "fr");
  assert.equal(captionLanguage({ captionLanguage: "en" }, { language: "fr" }), "en");
});

test("names detected languages from the catalog or Intl", () => {
  const languages = [{ code: "auto", label: "Auto-detect language" }, { code: "en", label: "English" }];
  assert.equal(languageName("en", languages), "English");
  assert.equal(languageName("fr", languages), "French");
  assert.equal(languageName("", languages), "");
});

test("falls back to Auto when the server does not offer the saved language", () => {
  const languages = [{ code: "auto", label: "Auto-detect language" }, { code: "fr", label: "French" }];
  assert.equal(offeredLanguage("fr", languages), "fr");
  assert.equal(offeredLanguage("de", languages), "auto");
  assert.equal(offeredLanguage("fr", undefined), "auto");
});
