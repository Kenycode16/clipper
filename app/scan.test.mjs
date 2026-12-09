import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { canScanInMemory, scanAudio } from "./scan.mjs";

test("the in-memory fallback allows recordings up to both limits", () => {
  const maxBytes = 256 * 1024 ** 2;
  assert.equal(canScanInMemory(maxBytes, 1800), true);
  assert.equal(canScanInMemory(maxBytes + 1, 1), false);
  assert.equal(canScanInMemory(1, 1800.01), false);
});

function useFallback(t, decodeAudioData) {
  const { Worker, OfflineAudioContext } = globalThis;
  globalThis.Worker = class {
    constructor() { throw new Error("Worker unavailable"); }
  };
  globalThis.OfflineAudioContext = class {
    decodeAudioData = decodeAudioData;
  };
  t.after(() => {
    globalThis.Worker = Worker;
    globalThis.OfflineAudioContext = OfflineAudioContext;
  });
}

for (const phase of ["reading", "decoding"]) {
  test(`canceling while ${phase} releases the short-file scan before it finishes`, async t => {
    const pending = Promise.withResolvers();
    const started = Promise.withResolvers();
    const stall = () => {
      started.resolve();
      return pending.promise;
    };
    const decode = t.mock.fn(stall);
    useFallback(t, decode);
    const file = { size: 10, arrayBuffer: phase === "reading" ? stall : async () => new ArrayBuffer(10) };
    const controller = new AbortController();
    const scan = scanAudio(file, 10, () => {}, controller.signal);
    let settled = false;
    const rejected = assert.rejects(scan, error => error === controller.signal.reason).then(() => { settled = true; });

    await started.promise;
    controller.abort();
    await setImmediate();
    assert.equal(settled, true);
    assert.equal(decode.mock.callCount(), phase === "reading" ? 0 : 1);
    pending.reject(new Error("Browser operation failed after cancellation"));
    await rejected;
  });
}
