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

## Import a Twitch or Kick VOD

In **Choose a recording**, paste a public, finished VOD link and select **Import VOD**. Use the URL for the recording itself: `https://www.twitch.tv/videos/<id>` or `https://kick.com/<channel>/videos/<uuid>`. Channel pages, clips, live streams and private or subscriber-only videos are not supported. Only import recordings you have permission to use.

In **VOD server settings**, enter the HTTPS URL of your deployed import server and its access key. The browser remembers the server URL after you start an import; it does not save the key. Local file imports work without a server.

The server fetches the entire recording with yt-dlp and returns an MP4, preferring up to 720p when available to keep full-stream downloads smaller. Once downloaded, it works like a local file: scanning, editing and export run in the browser. The server accepts one import at a time, removes completed files when the browser releases them (or after 30 minutes), and clears canceled downloads. Leave the tab open until the import finishes or use **Cancel import**. Long broadcasts may require substantial storage, browser capacity, and host bandwidth.

### Deploy the VOD server

Use the included Docker image on either host; GitHub Pages continues to serve only the static editor. Keep the API key secret and use one server instance/worker so polling and downloads reach the same job. The default allowed browser origin is `https://kenycode16.github.io`. To permit another frontend, set `VOD_ALLOWED_ORIGINS` to comma-separated exact origins (scheme, hostname and port if any, without paths).

**Fly.io:** From the repository root, create an app with an available name and a volume in the configured region. Generate a long random key and store it securely so you can also enter it in the editor.

```sh
fly apps create YOUR_APP_NAME
fly volumes create vod_data --app YOUR_APP_NAME --region iad --size 30
fly secrets set --app YOUR_APP_NAME VOD_API_KEY="$VOD_API_KEY"
fly deploy --app YOUR_APP_NAME --ha=false
```

Use `https://YOUR_APP_NAME.fly.dev` in the editor. Keep the single machine running during imports. On Fly the container installs IPv4/IPv6 egress filtering before starting the unprivileged server. It rejects outbound connections to non-public destinations, except DNS to Fly's resolver. If the firewall cannot be installed, the server does not start.

**Render:** The included `render.yaml` creates a Docker web service, a generated `VOD_API_KEY`, and a 30 GB persistent disk on a paid plan. Before exposing it publicly, configure equivalent non-public egress filtering for that deployment; the Fly DNS exception is specific to Fly. Use the web service's HTTPS URL and copy the generated key from its environment settings.

Both hosts can check `/healthz` without the key. The scratch directory is set via `VOD_WORK_DIR`. The default disk budget (`VOD_MAX_BYTES`) is 24 GiB: the server caps individual downloader files at this size and samples aggregate scratch usage (including temporary and remuxed files). Use a dedicated scratch volume and leave headroom for writes between samples. The fetch timeout (`VOD_TIMEOUT`) defaults to 10,800 seconds. One client can download the finished file at a time; expiry (`VOD_RETENTION`, default 1,800 seconds) or cancellation ends any active transfer and releases the scratch files.

Run the importer separately from private services. The app validates only the initial Twitch or Kick URL; yt-dlp and FFmpeg can make additional requests to fetch media. Before exposing the service, enforce network egress controls that prevent access to private services and cloud metadata while permitting the public provider and CDN endpoints. Update the pinned yt-dlp release and rebuild if upstream site changes break extraction.

### Run and test the VOD server locally

With Docker and the static editor served as above:

```sh
docker build -f vod-api/Dockerfile -t clipper-vod .
docker run --rm -p 127.0.0.1:8080:8080 \
  -e VOD_API_KEY=local-dev-only \
  -e VOD_ALLOWED_ORIGINS=http://localhost:8000 \
  clipper-vod
```

Use `http://127.0.0.1:8080` and `local-dev-only` in the editor. For a server bound to IPv6 loopback, use `http://localhost:<port>` rather than an IPv6 literal; the browser policy does not accept literal IPv6 hosts in its HTTP allowlist.

For backend unit tests, use Python 3.11+ and run `python3 -m pip install -r vod-api/requirements.txt` in a virtual environment, then `python3 -m unittest discover -s vod-api` from the repository root. Run the browser logic tests with `node --test`.

## Interface

The neon studio uses a locally bundled GSAP 3.13.0 runtime for entrance and
waveform motion, plus self-hosted Barlow Condensed and Space Grotesk fonts.
There are no CDN requests at runtime or extra build steps. Motion respects
`prefers-reduced-motion` and is presentation-only; editing does not depend on it.
Third-party sources and licenses are recorded in `app/vendor/README.md` and
`app/fonts/`.
