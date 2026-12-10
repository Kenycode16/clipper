let hlsLibrary;

function loadHls() {
  hlsLibrary ??= new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = new URL("./vendor/hls/hls.light.min.js", import.meta.url).href;
    script.onload = () => globalThis.Hls ? resolve(globalThis.Hls) : reject(new Error("The stream player didn’t load."));
    script.onerror = () => {
      hlsLibrary = undefined;
      reject(new Error("The stream player didn’t load."));
    };
    document.head.append(script);
  });
  return hlsLibrary;
}

// Plays the HLS stream through Media Source Extensions; a blocked direct stream switches to the proxy.
export async function prepareHlsPlayer(stream, { onFallback = () => {}, load = loadHls } = {}) {
  const Hls = await load();
  if (!Hls.isSupported()) throw new Error("This browser can’t stream VODs. Try a current desktop browser.");
  return video => {
    let hls;
    let url = stream.playlistUrl;
    let recovered = false;
    const start = time => {
      hls?.destroy();
      hls = new Hls({ enableWorker: false, maxBufferLength: 30, maxMaxBufferLength: 60, backBufferLength: 30 });
      hls.on(Hls.Events.ERROR, (_, data) => {
        if (!data.fatal) return;
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR && url !== stream.proxyUrl) {
          url = stream.proxyUrl;
          stream.playlistUrl = url;
          stream.direct = false;
          onFallback();
          start(video.currentTime || time);
        } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR && !recovered) {
          recovered = true;
          hls.recoverMediaError();
        } else {
          hls.destroy();
          video.dispatchEvent(new Event("error"));
        }
      });
      hls.loadSource(url);
      hls.attachMedia(video);
      if (time) video.addEventListener("loadedmetadata", () => { video.currentTime = time; }, { once: true });
    };
    start(0);
    return () => {
      hls?.destroy();
      hls = null;
    };
  };
}
