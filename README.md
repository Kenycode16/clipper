# Clipper Studio

A static, browser-based editor for turning stream recordings into vertical clips.

## Run locally

From the repository root:

```sh
python3 -m http.server 8000
```

Open [http://localhost:8000/app/](http://localhost:8000/app/) in a current desktop browser. No dependencies or build step are required. Run the highlight detector's unit tests with `node --test`.

Choose a recording and a target length, then find suggestions ranked by audio spikes relative to nearby sound, or create a manual clip. Adjust the trim, crop, title, caption style and burned-in caption. Export creates a 1080 × 1920, 30 fps MP4 with H.264 video and AAC-LC audio. Encoding runs locally in a background worker and uses the browser's video encoder when supported. For other browsers and recordings, export loads the bundled compatibility encoder (about 31 MiB).

Files and edits stay in the browser and are not saved by the app across reloads. Playback and audio decoding depend on browser codec support. The scanner reads the primary audio track incrementally in a background worker using WebCodecs, without loading the whole recording into memory. For formats the worker cannot decode, files up to 256 MiB and 30 minutes can still use the browser's in-memory decoder. Manual editing is available for any playable file. The studio does not sign in to or post to social platforms.
## Interface

The neon studio uses a locally bundled GSAP 3.13.0 runtime for entrance and
waveform motion, plus self-hosted Barlow Condensed and Space Grotesk fonts.
There are no CDN requests at runtime or extra build steps. Motion respects
`prefers-reduced-motion` and is presentation-only; editing does not depend on it.
Third-party sources and licenses are recorded in `app/vendor/README.md` and
`app/fonts/`.
