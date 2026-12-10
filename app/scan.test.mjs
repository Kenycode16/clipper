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

function useWorkers(t, cores) {
  const { Worker } = globalThis;
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { hardwareConcurrency: cores } });
  const workers = [];
  globalThis.Worker = class {
    constructor() { workers.push(this); }
    postMessage(data) { this.range = data.range; }
    terminate() { this.terminated = true; }
    send(data) { this.onmessage({ data }); }
  };
  t.after(() => {
    globalThis.Worker = Worker;
    if (descriptor) Object.defineProperty(globalThis, "navigator", descriptor);
    else delete globalThis.navigator;
  });
  return workers;
}

const mp4 = { type: "video/mp4", size: 512 * 1024 ** 2 };

test("a single reported core uses the original scan", async t => {
  const workers = useWorkers(t, 1);
  const scan = scanAudio(mp4, 120, () => {}, new AbortController().signal);
  assert.equal(workers.length, 1);
  assert.equal(workers[0].range, undefined);
  workers[0].send({ levels: [] });
  assert.deepEqual(await scan, []);
});

test("a failed segment terminates its sibling and retries the original scan", async t => {
  const workers = useWorkers(t, 2);
  const scan = scanAudio(mp4, 121, () => {}, new AbortController().signal);
  assert.deepEqual(workers.map(worker => worker.range), [{ start: 0, end: 60 }, { start: 60, end: Infinity }]);
  workers[1].send({ unsupported: true });
  await setImmediate();
  assert.ok(workers[0].terminated && workers[1].terminated);
  assert.equal(workers.length, 3);
  assert.equal(workers[2].range, undefined);
  workers[2].send({ levels: [{ time: 0.25, rms: 1 }] });
  assert.deepEqual(await scan, [{ time: 0.25, rms: 1 }]);
});

test("canceling segmented scans terminates workers without retrying", async t => {
  const workers = useWorkers(t, 2);
  const controller = new AbortController();
  const scan = scanAudio(mp4, 120, () => {}, controller.signal);
  controller.abort();
  await assert.rejects(scan, error => error === controller.signal.reason);
  assert.equal(workers.length, 2);
  assert.ok(workers.every(worker => worker.terminated));
});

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
