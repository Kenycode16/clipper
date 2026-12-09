# Clipper Studio

A static, browser-based editor for turning stream recordings into vertical clips.

## Run locally

From the repository root:

```sh
python3 -m http.server 8000
```

Open [http://localhost:8000/app/](http://localhost:8000/app/) in a current desktop browser. No dependencies or build step are required. Run the highlight detector's unit tests with `node --test`.

Choose a recording and a target length, then find suggestions ranked by audio loudness or create a manual clip. Adjust the trim, crop, title and burned-in caption. Export creates a 720 × 1280 clip, preferring MP4 with AAC audio when supported and otherwise using WebM where available. Export plays through the clip in real time; keep the tab visible, then download the result.

Files and edits stay in the browser and are not saved by the app across reloads. Playback and audio decoding depend on browser codec support. Automatic scanning is limited to 256 MiB and 30 minutes because the track is decoded in memory; manual editing is available for longer playable files. The studio does not sign in to or post to social platforms.
