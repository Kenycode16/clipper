import assert from "node:assert/strict";
import test from "node:test";
import { trimErrors } from "./trim.mjs";

test("identifies which trim field is empty or outside the recording", () => {
  assert.deepEqual(trimErrors(NaN, 2, 3), { startInvalid: true, endInvalid: false });
  assert.deepEqual(trimErrors(0, NaN, 3), { startInvalid: false, endInvalid: true });
  assert.deepEqual(trimErrors(-1, 4, 3), { startInvalid: true, endInvalid: true });
});

test("marks both trim fields when their times do not define a long enough clip", () => {
  assert.deepEqual(trimErrors(2, 1, 3), { startInvalid: true, endInvalid: true });
  assert.deepEqual(trimErrors(0, 0.1, 3), { startInvalid: true, endInvalid: true });
  assert.deepEqual(trimErrors(0, 0.25, 3), { startInvalid: false, endInvalid: false });
  assert.deepEqual(trimErrors(0, 0.1, 0.1), { startInvalid: false, endInvalid: false });
});
