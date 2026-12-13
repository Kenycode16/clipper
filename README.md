# Clipper Studio

A static, browser-based editor for turning stream recordings into vertical clips.

## Run locally

From the repository root:

```sh
python3 -m http.server 8000
```

Open [http://localhost:8000/app/](http://localhost:8000/app/) in a current desktop browser. No dependencies or build step are required. Run the highlight detector's unit tests with `node --test`.

Choose a recording and a target length, then find suggestions or create a manual clip. Each suggestion gets a 0–100 moment score, listed best first with its reasons: 45% loud spike over nearby sound, 15% sustained loudness, 20% on-screen action and 20% facecam reaction. The scanner also samples a dozen small frames to find a facecam overlay (a persistent bordered box, or skin tones in a corner as a fallback) and letterbox bars. When it is confident, suggested clips start in the facecam + gameplay layout with each pane framed; otherwise the crop follows the busiest part of the gameplay. **Detect facecam & gameplay** applies the detection to the selected clip, and the sliders still adjust it. Detection is a pixel heuristic, not a face detector, so borderless or transparent facecams, facecams with little visible skin (strong colored lighting, masks) and very static games can be missed; a face-detection model and labeled recordings to tune against would improve it. Adjust the trim, crop, title, caption style and burned-in caption. Export creates a 1080 × 1920 MP4 with H.264 video and AAC-LC audio: 60 fps when a private VOD clip's native source is 60 fps, otherwise 30 fps. Encoding runs locally in a background worker and uses the browser's video encoder when supported. For other browsers and recordings, export loads the bundled compatibility encoder (about 31 MiB).

Files and edits stay in the browser and are not saved by the app across reloads. Playback and audio decoding depend on browser codec support. The scanner reads the primary audio track incrementally in a background worker using WebCodecs, without loading the whole recording into memory. For formats the worker cannot decode, files up to 256 MiB and 30 minutes can still use the browser's in-memory decoder. Manual editing is available for any playable file. The studio does not sign in to or post to social platforms.

## Generate captions from speech

After signing into an ASR-enabled VOD server with Google, select a clip (up to 60 seconds), choose **Caption language**, and select **Generate auto-captions**. This sends only the selected clip's primary audio to that server as mono 16 kHz WAV, even for a local recording. The server processes it in memory and returns timed text. Review the cues in preview before exporting. The MP4 burns in the active cue; **Remove auto-captions** restores any manual caption. Changing the trim requires generating captions again. Manual editing and export still work without a server.

Choose **Auto-detect language** or explicitly select English, French, Spanish, German, Italian, Portuguese, Turkish, Modern Standard Arabic, or an Arabic dialect (Tunisian, Algerian, Moroccan, Egyptian, Levantine, or Gulf). Auto-detect identifies a base language, not an Arabic dialect. Captions transcribe the speech rather than translate it.

### VOD highlight scanner

For streamed Twitch and Kick VODs, **Find highlights** samples public replay chat near strong audio peaks and at a few other points in the VOD. Bursts in message rate and reactions are aligned back to the action, combined with audio cues, and checked using small frames from the candidate clips. This is bounded sampling, not a full replay download: suggestions can miss quieter moments between samples. Missing or disabled replay falls back to local scoring, as do uploaded recordings. Scores are heuristic, not a prediction of views.

If speech recognition is enabled, **Analyze spoken hooks** opts the current recording into sending the audio around up to three candidate peaks (up to 16 seconds each) for transcription. Spoken reactions can improve the score, and speech and replay timing can tighten the suggested bounds within the target length. The scanner does not attach transcripts as captions. Captions remain a separate action. If speech recognition is unavailable, scanning continues without spoken hooks.

For HLS sources, the scanner reads a resolved low-resolution playlist and optionally uses the playback source's fetch function for proxy fallback. It probes chat across the VOD, decodes audio around up to six chat spikes and at a few evenly spaced offsets (at most eight 20-second windows total), and samples frames inside the shortlisted clips. The browser requests only the segments needed to decode those windows, discards the media buffers, and sends only opted-in candidate WAVs to the in-memory transcription endpoint. Studio supplies the same direct or proxied playlist that it plays.

### Enable server-side recognition

- **Hosted Whisper (recommended on Fly):** Set the Fly secret `GROQ_API_KEY` for Groq (`whisper-large-v3`) or `OPENAI_API_KEY` for OpenAI (`whisper-1`) on `clipper-vod-kenycode16`. If both are set, Groq takes precedence. The VOD server sends WAV audio from opted-in spoken-hook scans or requested auto-captions to the selected provider for transcription. Both provider hosts use public HTTPS, which the existing Fly egress firewall already permits; no firewall exception, local model, or machine size increase is needed. Each account may send up to 30 minutes of audio to the hosted provider per daily usage window (`VOD_USER_DAILY_SPEECH_SECONDS`, default 1,800), counted in whole seconds per request, on top of the per-minute request limit. Empty provider transcripts return no captions instead of an error.
- **Optional local Whisper:** If neither key is set, the server uses faster-whisper when installed, or reports speech recognition as unavailable. Install it alongside the server requirements with `python3 -m pip install faster-whisper==1.2.1`, or build the VOD Docker image with `--build-arg ENABLE_ASR=1`. Keep Google OAuth and allowed origins configured as for VOD streaming.
- The local default is the multilingual Whisper `small` model (CPU, INT8). Set `CLIPPER_ASR_MODEL` to a supported faster-whisper model name, Hub repository, or a local CTranslate2 model directory. The server caches downloads under `VOD_WORK_DIR/asr-models`; allow bandwidth and time for the first model download or provide a preloaded, readable model directory. The server runs one transcription at a time; provision CPU/RAM and request timeouts appropriate to the model.
- **Tunisian Derja:** the Tunisian choice starts from Whisper Arabic with a Derja prompt that includes French code-switching. This is a hint, not a dedicated dialect recognizer or an Arabizi converter. For better results, evaluate a Tunisian-fine-tuned multilingual Whisper checkpoint, convert it to faster-whisper's CTranslate2 format if needed, and set `CLIPPER_ASR_MODEL_AR_TN` to that directory. Other dialect overrides use the same naming convention (for example `CLIPPER_ASR_MODEL_AR_MA`). For fine-tuning/evaluation, use consented, transcribed Tunisian speech from multiple speakers and regions, including French code-switching, streamer slang, and game/chat noise. Measure word/character error on a held-out set with a consistent spelling convention and separately review mixed-language words and cue timing. Prompts and larger models do not guarantee accuracy; review generated text.

## Stream a Twitch or Kick VOD

In **Choose a recording**, sign in with Google, paste a public, finished VOD link, and select **Stream VOD**. Use the URL for the recording itself: `https://www.twitch.tv/videos/<id>` or `https://kick.com/<channel>/videos/<uuid>`. Channel pages, clips, live streams and private or subscriber-only videos are not supported. Only use recordings you have permission to use.

Local files and editing work without signing in. Signed-in VOD streams are private to your account. Clipper's hosted server allows up to 5 newly opened VODs and 25 GiB of proxied stream and clip traffic per rolling 24 hours; reopening a VOD from your library doesn't count again. You can optionally point **Custom VOD server** at your own HTTPS server; leave it blank to use Clipper's hosted server.

Nothing is downloaded before playback. The server resolves the VOD's HLS playlist and returns its 480p rendition (360p or the smallest one when 480p isn't offered), and the browser plays it immediately with the bundled hls.js player. When the host allows cross-origin reads (Kick does today), the browser streams the chunks directly from the CDN. When CORS or host rules block it (Twitch), playback and scanning go through the server's stateless `/v1/hls/` proxy, which relays one playlist or chunk per request using signed, expiring, per-account links and writes nothing to disk. When you export a clip, the server fetches only that clip's time window from Twitch or Kick at the native source quality, up to 1080p60, by copying the original HLS segments without re-encoding or upscaling. The browser then encodes the vertical clip from that window, and the temporary clip file is deleted when the browser releases it.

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

The Fly configuration sets a 25 GiB daily stream and clip allowance per account (`VOD_USER_DAILY_BYTES`). The server defaults without Fly's overrides are 2 GiB of daily traffic, 5 newly opened VODs per day (`VOD_USER_DAILY_VODS`) and 6 concurrent proxy and clip transfers (`VOD_MAX_DELIVERIES`) on 16 worker threads. The proxy resolves every upstream host and refuses non-HTTPS URLs, embedded credentials, encrypted or master playlists, and private, loopback, link-local or other non-public addresses, including on redirects. Each connection is pinned to the vetted address, and clip export downloads the vetted segments itself before running FFmpeg with local-file access only. Proxy links each name one exact playlist or chunk, expire with the playlist that issued them (6 hours at most), and stop working when you sign out. Proxied playlists (at their rewritten size), chunks, and every clip download share one daily allowance, metered when sent, including when you reopen an older library VOD. Marking a VOD Done requires having opened it. The container also installs IPv4/IPv6 egress filtering before starting the unprivileged server, on every host by default. It rejects outbound connections to non-public destinations, except DNS to Fly's resolver. If the firewall cannot be installed, the server does not start; set `VOD_ENFORCE_EGRESS=0` only where the host enforces equivalent egress controls. Opening a VOD is limited to one lookup per account and 2 at a time server-wide (`VOD_MAX_RESOLVES`). Proxy transfers are limited to 3 per account (`VOD_USER_MAX_DELIVERIES`), which keeps worker threads free for sign-in and health checks.

**Render:** The included `render.yaml` creates a Docker web service and persistent disk. Set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `VOD_PUBLIC_BASE_URL` in Render's environment settings, and configure equivalent non-public egress filtering before exposing it publicly.

Both hosts can check `/healthz` without signing in. `VOD_WORK_DIR` holds the account database and transient clip exports only; no full VOD is ever written. Each export may use the smallest of `VOD_CLIP_MAX_BYTES` (default 4 GiB), twice the account's remaining daily allowance, and free scratch space, with half of that for source segments. One client can download each finished clip at a time, and clips expire after `VOD_RETENTION` (default 1,800 seconds).

Signed-in Studio users can link up to five public Twitch or Kick channels by URL or username. No Twitch or Kick credentials are needed. The watcher records existing archives without listing them, then lists new public archives under **New channel VODs**, subject to the same daily VOD count as manual opens. Nothing is downloaded: **Open VOD** streams the archive like a pasted link. Broadcast archiving must be enabled on the streaming platform.

The watcher runs on the existing single Gunicorn worker. `VOD_CHANNEL_POLL_INTERVAL` defaults to 180 seconds (set it to 0 to disable linked channels). If the public platform endpoints change, discovery may need an update.

Run the VOD server separately from private services. yt-dlp and FFmpeg can make additional requests to resolve playlists and fetch clip windows, so enforce network egress controls that prevent access to private services and cloud metadata while permitting the public provider and CDN endpoints. Update the pinned yt-dlp release and rebuild if upstream site changes break extraction.

### Run and test the VOD server locally

With Docker and the static editor served as above:

```sh
docker build -f vod-api/Dockerfile -t clipper-vod .
docker run --rm --cap-add NET_ADMIN -p 127.0.0.1:8080:8080 \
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
