import { createLevelMeter } from "./highlights.mjs";

async function scanTrack(file, duration) {
  const { ALL_FORMATS, AudioSampleSink, BlobSource, Input } = await import("./vendor/mediabunny.min.mjs");
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(file) });
  try {
    const track = await input.getPrimaryAudioTrack();
    if (!track) return [];
    if (!await track.canDecode()) throw new Error("Unsupported audio codec.");
    const meter = createLevelMeter();
    let samples = new Float32Array(0);
    let previousPercent = 0;
    for await (const sample of new AudioSampleSink(track).samples(-Infinity, duration)) {
      try {
        const size = sample.numberOfFrames * sample.numberOfChannels;
        if (samples.length < size) samples = new Float32Array(size);
        sample.copyTo(samples, { format: "f32", planeIndex: 0 });
        meter.add(sample.timestamp, sample.sampleRate, sample.numberOfChannels, sample.numberOfFrames, samples);
        const percent = Math.min(99, Math.floor((sample.timestamp + sample.duration) / duration * 100));
        if (percent > previousPercent) {
          previousPercent = percent;
          self.postMessage({ percent });
        }
      } finally {
        sample.close();
      }
    }
    return meter.levels();
  } finally {
    input.dispose();
  }
}

self.onmessage = async ({ data: { file, duration } }) => {
  try {
    self.postMessage({ levels: await scanTrack(file, duration) });
  } catch {
    self.postMessage({ unsupported: true });
  }
};
