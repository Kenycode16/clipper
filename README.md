# Clipper Studio

A static, browser-based editor for turning stream recordings into vertical clips.

## Run locally

From the repository root:

```sh
python3 -m http.server 8000
```

Open [http://localhost:8000/app/](http://localhost:8000/app/) in a current desktop browser. No dependencies or build step are required. Run the highlight detector's unit tests with `node --test`.

Choose a recording and a target length, then find suggestions or create a manual clip. Each suggestion gets a 0–100 moment score, listed best first with its reasons: 45% loud spike over nearby sound, 15% sustained loudness, 20% on-screen action and 20% facecam reaction. The scanner also samples a dozen small frames to find a facecam overlay (a persistent bordered box, or skin tones in a corner as a fallback) and letterbox bars. When it is confident, suggested clips start in the facecam + gameplay layout with each pane framed; otherwise the crop follows the busiest part of the gameplay. **Detect facecam & gameplay** applies the detection to the selected clip, and the sliders still adjust it. Detection is a pixel heuristic, not a face detector, so borderless or transparent facecams, facecams with little visible skin (strong colored lighting, masks) and very static games can be missed; a face-detection model and labeled recordings to tune against would improve it. Adjust the trim, crop, title, caption style and burned-in caption. Export creates a 1080 × 1920, 30 fps MP4 with H.264 video and AAC-LC audio. Encoding runs locally in a background worker and uses the browser's video encoder when supported. For other browsers and recordings, export loads the bundled compatibility encoder (about 31 MiB).

Files and edits stay in the browser and are not saved by the app across reloads. Playback and audio decoding depend on browser codec support. The scanner reads the primary audio track incrementally in a background worker using WebCodecs, without loading the whole recording into memory. For formats the worker cannot decode, files up to 256 MiB and 30 minutes can still use the browser's in-memory decoder. Manual editing is available for any playable file. The studio does not sign in to or post to social platforms.

## Import a Twitch or Kick VOD

In **Choose a recording**, sign in with Google, paste a public, finished VOD link, and select **Import VOD**. Use the URL for the recording itself: `https://www.twitch.tv/videos/<id>` or `https://kick.com/<channel>/videos/<uuid>`. Channel pages, clips, live streams and private or subscriber-only videos are not supported. Only import recordings you have permission to use.

Local file imports and editing work without signing in. Signed-in VOD imports are private to your account and subject to per-user daily limits (5 imports and 2 GiB per rolling 24 hours by default, 1 concurrent import per user). You can optionally point **Custom VOD server** at your own HTTPS server; leave it blank to use Clipper's hosted server.

The server fetches the entire recording with yt-dlp and returns an MP4, preferring up to 720p when available to keep full-stream downloads smaller. Once downloaded, it works like a local file: scanning, editing and export run in the browser. The server accepts one import at a time, removes completed files when the browser releases them (or after 30 minutes), and clears canceled downloads. Leave the tab open until the import finishes or use **Cancel import**. Long broadcasts may require substantial storage, browser capacity, and host bandwidth.

### Deploy the VOD & account server

Use the included Docker image on either host; GitHub Pages continues to serve only the static editor. Use one server instance/worker so polling, downloads, and the SQLite account store on the persistent volume stay consistent. The default allowed browser origin is `https://kenycode16.github.io`. To permit another frontend, set `VOD_ALLOWED_ORIGINS` to comma-separated exact origins (scheme, hostname and port if any, without paths).

Create a Google OAuth 2.0 **Web application** client in Google Cloud Console with authorized redirect URI:

```text
https://YOUR_APP_NAME.fly.dev/v1/auth/google/callback
```

**Fly.io:** From the repository root, create an app with an available name and a volume in the configured region, then set your Google OAuth secrets:

```sh
fly apps create YOUR_APP_NAME
fly volumes create vod_data --app YOUR_APP_NAME --region iad --size 5
fly secrets set --app YOUR_APP_NAME \
  GOOGLE_CLIENT_ID="$GOOGLE_CLIENT_ID" \
  GOOGLE_CLIENT_SECRET="$GOOGLE_CLIENT_SECRET"
fly deploy --app YOUR_APP_NAME --ha=false
```

Configure per-user limits with `VOD_USER_DAILY_IMPORTS` (default `5`), `VOD_USER_DAILY_BYTES` (default `2 GiB`), `VOD_USER_MAX_CONCURRENT` (default `1`), and `VOD_MAX_CONCURRENT` (default `2`). On Fly the container installs IPv4/IPv6 egress filtering before starting the unprivileged server. It rejects outbound connections to non-public destinations, except DNS to Fly's resolver. If the firewall cannot be installed, the server does not start.

**Render:** The included `render.yaml` creates a Docker web service and persistent disk. Set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `VOD_PUBLIC_BASE_URL` in Render's environment settings, and configure equivalent non-public egress filtering before exposing it publicly.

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
