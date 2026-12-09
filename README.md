# Clipper Studio

A static, browser-based editor for turning stream recordings into vertical clips.

## Run locally

From the repository root:

```sh
python3 -m http.server 8000
```

Open [http://localhost:8000/app/](http://localhost:8000/app/) in a current desktop browser. No dependencies or build step are required. Run the highlight detector's unit tests with `node --test`.

Choose a recording and a target length, then find suggestions ranked by audio loudness or create a manual clip. Adjust the trim, crop, title and burned-in caption. Export creates a 720 × 1280 MP4 when supported, or a WebM. Export plays through the clip in real time; keep the tab visible, then download the result.

Files and edits stay in the browser and are not saved by the app across reloads. Playback and audio decoding depend on browser codec support. Automatic scanning is limited to 256 MiB and 30 minutes because the track is decoded in memory; manual editing is available for longer playable files. The studio does not sign in to or post to social platforms.

## Interface

The neon studio uses a locally bundled GSAP 3.13.0 runtime for entrance and
waveform motion, plus self-hosted Barlow Condensed and Space Grotesk fonts.
There are no CDN requests at runtime or extra build steps. Motion respects
`prefers-reduced-motion` and is presentation-only; editing does not depend on it.
Third-party sources and licenses are recorded in `app/vendor/README.md` and
`app/fonts/`.
