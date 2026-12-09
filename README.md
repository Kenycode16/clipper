# Clipper Studio

A static, browser-based editor for turning stream recordings into vertical clips.

## Run locally

From the repository root:

```sh
python3 -m http.server 8000
```

Open [http://localhost:8000/app/](http://localhost:8000/app/) in a current desktop browser. No dependencies or build step are required. Run the highlight detector's unit tests with `node --test`.

The studio's glass-panel workspace includes a pointer-scrubbable clip timeline,
an accessible quick guide, and spring interactions powered by a locally vendored
Motion 12.23.26 bundle. All decorative animation respects the system's reduced
motion setting, including changes made while the app is open. Motion and the
Manrope font are served from `app/vendor/`; no runtime CDN or font requests are
made. Editing and media export remain independent of the animation layer.

Choose a recording and a target length, then find suggestions ranked by audio loudness or create a manual clip. Adjust the trim, crop, title and burned-in caption. Export creates a 720 × 1280 MP4 when supported, or a WebM. Export plays through the clip in real time; keep the tab visible, then download the result.

Files and edits stay in the browser and are not saved by the app across reloads. Playback and audio decoding depend on browser codec support. Automatic scanning is limited to 256 MiB and 30 minutes because the track is decoded in memory; manual editing is available for longer playable files. The studio does not sign in to or post to social platforms.
