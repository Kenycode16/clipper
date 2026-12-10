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

Local file imports and editing work without signing in. Signed-in VOD imports are private to your account. Clipper's hosted server allows up to 5 imports and 25 GiB per rolling 24 hours. You can optionally point **Custom VOD server** at your own HTTPS server; leave it blank to use Clipper's hosted server.

The server fetches the entire recording at the highest available resolution and frame rate and returns an MP4. If the estimated size exceeds the import budget, the server rejects it rather than lowering the quality. Once downloaded, it works like a local file: scanning, editing and export run in the browser. The hosted server fetches one import at a time. It removes completed files when the browser releases them or when they expire, without interrupting an active transfer. Leave the tab open until the import finishes or use **Cancel import**. Long broadcasts may require substantial storage, browser capacity, and host bandwidth.

### Deploy the VOD & account server

Use the included Docker image on either host; GitHub Pages continues to serve only the static editor. Use one server instance/worker so polling, downloads, and the SQLite account store on the persistent volume stay consistent. The default allowed browser origin is `https://kenycode16.github.io`. To permit another frontend, set `VOD_ALLOWED_ORIGINS` to comma-separated exact origins (scheme, hostname and port if any, without paths).

Create a Google OAuth 2.0 **Web application** client in Google Cloud Console with authorized redirect URI:

```text
https://YOUR_APP_NAME.fly.dev/v1/auth/google/callback
```

**Fly.io:** From the repository root, create an app with an available name and a volume in the configured region, then set your Google OAuth secrets. For your own app, replace the pinned `VOD_PUBLIC_BASE_URL` in `fly.toml` with your app's public URL. Only enable `VOD_TRUST_FLY_PROXY` behind Fly Proxy and do not expose the backend listener directly to untrusted clients.

```sh
fly apps create YOUR_APP_NAME
fly volumes create vod_data --app YOUR_APP_NAME --region iad --size 30
fly secrets set --app YOUR_APP_NAME \
  GOOGLE_CLIENT_ID="$GOOGLE_CLIENT_ID" \
  GOOGLE_CLIENT_SECRET="$GOOGLE_CLIENT_SECRET"
fly deploy --app YOUR_APP_NAME --ha=false
```

The Fly configuration sets a 25 GiB scratch cap per job (`VOD_MAX_BYTES`) and a 25 GiB daily download allowance per account (`VOD_USER_DAILY_BYTES`). It permits one server-side fetch at a time (`VOD_MAX_CONCURRENT`). Finished recordings don't hold a fetch slot, but they reduce the scratch space available for new jobs until released. At the full scratch cap, the maximum estimated recording size is about 11.9 GiB so the source and remuxed MP4 can coexist. For a smaller volume, lower the scratch cap before deploying. The server defaults without Fly's overrides are 2 GiB for scratch and 2 GiB for daily bytes, 5 daily imports (`VOD_USER_DAILY_IMPORTS`), 1 concurrent import per user (`VOD_USER_MAX_CONCURRENT`), and 2 across users. On Fly the container installs IPv4/IPv6 egress filtering before starting the unprivileged server. It rejects outbound connections to non-public destinations, except DNS to Fly's resolver. If the firewall cannot be installed, the server does not start.

**Render:** The included `render.yaml` creates a Docker web service and persistent disk. Set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `VOD_PUBLIC_BASE_URL` in Render's environment settings, and configure equivalent non-public egress filtering before exposing it publicly.

Both hosts can check `/healthz` without signing in. The scratch directory is set via `VOD_WORK_DIR`. The server caps individual downloader files and samples total scratch usage per job, including temporary and remuxed files. The effective job budget is the smallest of `VOD_MAX_BYTES`, twice the account's remaining daily byte allowance, and available scratch space. Use a dedicated scratch volume and leave headroom for writes between samples. The fetch timeout (`VOD_TIMEOUT`) defaults to 10,800 seconds. One client can download each finished file at a time. Expiry (`VOD_RETENTION`, default 1,800 seconds) waits until no transfer is active; cancellation can still end a transfer immediately.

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

When testing Google sign-in locally, serve the directory containing the `clipper` checkout instead of the repository root, and open `http://localhost:8000/clipper/app/`. OAuth return URLs must be under `/clipper/` on an allowed origin.

For backend unit tests, use Python 3.11+ and run `python3 -m pip install -r vod-api/requirements.txt` in a virtual environment, then `python3 -m unittest discover -s vod-api` from the repository root. Run the browser logic tests with `node --test`.

## Interface

The neon studio uses a locally bundled GSAP 3.13.0 runtime for entrance and
waveform motion, plus self-hosted Barlow Condensed and Space Grotesk fonts.
There are no CDN requests at runtime or extra build steps. Motion respects
`prefers-reduced-motion` and is presentation-only; editing does not depend on it.
Third-party sources and licenses are recorded in `app/vendor/README.md` and
`app/fonts/`.
