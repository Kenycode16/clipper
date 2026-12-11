import { createLevelMeter } from "./highlights.mjs";
import { AAC_PACKET_FRAMES, isContinuousAacClock, segmentBounds, segmentFrames } from "./scan-segment.mjs";

async function scanTrack(file, duration, range) {
  const { ALL_FORMATS, AudioSampleSink, BlobSource, EncodedPacketSink, Input, MP4 } =
    await import("./vendor/mediabunny/mediabunny.min.mjs");
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(file) });
  try {
    const track = await input.getPrimaryAudioTrack();
    if (!track) return [];
    if (!await track.canDecode()) throw new Error("Unsupported audio codec.");
    const meter = createLevelMeter();
    let samples = new Float32Array(0);
    let previousPercent = 0;
    const sink = new AudioSampleSink(track);
    let startFrame, endFrame, frame, sampleRate, finishFrame;
    let decodeOffset;
    if (range) {
      if (await input.getFormat() !== MP4 || (await track.getDecoderConfig())?.codec !== "mp4a.40.2") {
        throw new Error("Segmented scans require AAC-LC in MP4.");
      }
      sampleRate = await track.getSampleRate();
      // MediaBunny 1.66.5 exposes time-based seeks publicly; use its MP4 sample index for exact packet starts.
      const backing = track._backing;
      const mp4Track = backing.internalTrack;
      if (!mp4Track || mp4Track.timescale !== sampleRate || mp4Track.demuxer.isFragmented) {
        throw new Error("Segmented scans require an indexed AAC sample clock.");
      }
      const table = mp4Track.demuxer.getSampleTableForTrack(mp4Track);
      if (table.sampleCompositionTimeOffsets.length || !isContinuousAacClock(table.sampleTimingEntries)) {
        throw new Error("Discontinuous AAC sample clock.");
      }
      const first = await new EncodedPacketSink(track).getFirstPacket({ metadataOnly: true });
      if (!first || first.sequenceNumber !== 0) throw new Error("Missing first AAC packet.");
      const origin = Math.round(first.timestamp * sampleRate);
      const bounds = segmentBounds(range, sampleRate, origin);
      ({ startFrame, endFrame } = bounds);
      const audioEnd = origin + table.sampleCount * AAC_PACKET_FRAMES;
      if (startFrame >= audioEnd) return [];
      finishFrame = Math.min(endFrame, duration * sampleRate, audioEnd);
      frame = origin + bounds.packet * AAC_PACKET_FRAMES;
      if (bounds.packet) {
        const makeSink = sink._createPacketSink.bind(sink);
        sink._createPacketSink = () => {
          const packets = makeSink();
          packets.getKeyPacket = (_, options) => backing.fetchPacketForSampleIndex(bounds.packet, options);
          return packets;
        };
      } else {
        decodeOffset = 0;
      }
    }
    for await (const sample of sink.samples(-Infinity, range ? Infinity : duration)) {
      try {
        let { timestamp, numberOfFrames: frames } = sample;
        let from = 0;
        if (range) {
          if (frame >= finishFrame) break;
          const offset = Math.round(timestamp * sampleRate) - frame;
          decodeOffset ??= offset;
          if (frames !== AAC_PACKET_FRAMES || sample.sampleRate !== sampleRate
            || offset !== decodeOffset || Math.abs(offset) >= AAC_PACKET_FRAMES / 2) {
            throw new Error("Unexpected AAC decoder output.");
          }
          timestamp = frame / sampleRate;
          [from, frames] = segmentFrames(frame, startFrame, endFrame);
          frame += AAC_PACKET_FRAMES;
          if (from >= frames) continue;
        }
        const size = sample.numberOfFrames * sample.numberOfChannels;
        if (samples.length < size) samples = new Float32Array(size);
        sample.copyTo(samples, { format: "f32", planeIndex: 0 });
        meter.add(timestamp, sample.sampleRate, sample.numberOfChannels, frames, samples, from);
        const start = range?.start ?? 0;
        const end = Math.min(range?.end ?? duration, duration);
        const percent = Math.min(99, Math.floor((timestamp + sample.duration - start) / (end - start) * 100));
        if (percent > previousPercent) {
          previousPercent = percent;
          self.postMessage({ percent });
        }
      } finally {
        sample.close();
      }
    }
    if (range && frame < finishFrame) throw new Error("Incomplete AAC segment.");
    return meter.levels();
  } finally {
    input.dispose();
  }
}

self.onmessage = async ({ data: { file, duration, range } }) => {
  try {
    self.postMessage({ levels: await scanTrack(file, duration, range) });
  } catch {
    self.postMessage({ unsupported: true });
  }
};
