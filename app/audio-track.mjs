export function preferredAudioTrack(tracks, isDefault) {
  return tracks.find(isDefault) ?? tracks[0] ?? null;
}

export async function readPreferredAudioTrack(input) {
  const tracks = await input.getAudioTracks();
  const dispositions = await Promise.all(tracks.map(track => track.getDisposition()));
  return preferredAudioTrack(tracks, (_, index) => dispositions[index].default);
}
