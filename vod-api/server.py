import ipaddress
import logging
import os
import re
import time
import urllib.error
from pathlib import Path
from threading import Lock
from uuid import uuid4

from flask import Flask, Response, g, redirect, request
from werkzeug.exceptions import RequestEntityTooLarge
from werkzeug.wsgi import FileWrapper

from auth import (
    MAX_OAUTH_STATES,
    USAGE_WINDOW_SECONDS,
    AccountStore,
    GoogleOAuthClient,
    OAuthError,
    OAuthStateLimitError,
    build_return_url,
    is_allowed_return_to,
)
from clips import MAX_CLIP_SECONDS, ClipQueue, fetch_clip, parse_clip_range
from channels import ChannelWatcher, discover_channel, parse_channel
from chat_replay import MAX_ANCHORS, MAX_OFFSET, fetch_chat_replay
from streams import (
    BYTE_RANGE,
    PLAYLIST_TYPE,
    PROXY_NAME,
    DeliveryGate,
    StreamFailure,
    UpstreamBody,
    UrlSigner,
    is_playlist,
    load_signing_key,
    media_type,
    open_upstream,
    proxy_path,
    read_playlist,
    resolve_vod,
    rewrite_playlist,
    upstream_url,
)
from transcription import LANGUAGES, MAX_SECONDS, MAX_WAV_BYTES, WhisperASR, model_settings, read_wav, timed_segments

GIB = 1024 ** 3
LOG = logging.getLogger(__name__)
VOD_URL = re.compile(
    r"https?://(?:www\.)?(?:twitch\.tv/videos/([0-9]{1,20})"
    r"|kick\.com/([a-z0-9_-]{1,64})/videos/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}))"
    r"/?(?:[?#][^\s]*)?", re.ASCII | re.IGNORECASE,
)


def parse_vod_url(value):
    match = VOD_URL.fullmatch(value.strip()) if isinstance(value, str) else None
    if not match:
        return None
    twitch_id, channel, kick_id = match.groups()
    if twitch_id:
        return f"https://www.twitch.tv/videos/{twitch_id}", f"twitch-{twitch_id}.mp4"
    kick_id = kick_id.lower()
    return f"https://kick.com/{channel.lower()}/videos/{kick_id}", f"kick-{kick_id}.mp4"


class DeliveryBusy(Exception):
    pass


class MediaStream(FileWrapper):
    def __init__(self, file):
        super().__init__(file, buffer_size=64 * 1024)
        self.lock = Lock()

    def __next__(self):
        with self.lock:
            if self.file.closed:
                raise StopIteration
            return super().__next__()

    def close(self):
        with self.lock:
            super().close()


class VodRegistry:
    """Records opened VODs for daily limits and the automatic-import list; no recording is downloaded."""

    def __init__(self, store, *, daily_imports_limit=5, daily_bytes_limit=2 * GIB, usage_window=USAGE_WINDOW_SECONDS):
        self.store = store
        self.daily_imports_limit = daily_imports_limit
        self.daily_bytes_limit = daily_bytes_limit
        self.usage_window = usage_window
        self.lock = Lock()

    def usage_for(self, owner_id):
        return self.store.get_usage(
            owner_id,
            daily_imports_limit=self.daily_imports_limit,
            daily_bytes_limit=self.daily_bytes_limit,
            max_concurrent=1,
            active_imports=0,
            window_seconds=self.usage_window,
        )

    def limit_error(self, owner_id):
        usage = self.usage_for(owner_id)
        if usage["daily_imports_used"] >= self.daily_imports_limit:
            return f"You’ve reached your daily limit of {self.daily_imports_limit} VODs. Try again later.", 429
        if usage["daily_bytes_used"] >= self.daily_bytes_limit:
            limit_gib = self.daily_bytes_limit / GIB
            return f"You’ve reached your daily VOD streaming limit ({limit_gib:.1f} GiB). Try again later.", 429
        return None

    def start(self, owner_id, url, filename, *, archive_id=None):
        with self.lock:
            error = self.limit_error(owner_id)
            if error:
                return None, error
            job_id = uuid4().hex
            self.store.record_import_start(job_id, owner_id, url, filename, archive_id)
            self.store.record_import_update(job_id, "ready" if archive_id else "completed")
            return job_id, None


class RateLimiter:
    def __init__(self, *, limit=20, window_seconds=60, max_keys=1024, clock=time.time):
        self.limit = limit
        self.window_seconds = window_seconds
        self.max_keys = max_keys
        self.clock = clock
        self.lock = Lock()
        self.hits = {}

    def allow(self, key):
        now = self.clock()
        cutoff = now - self.window_seconds
        with self.lock:
            if len(self.hits) >= self.max_keys and key not in self.hits:
                stale = [k for k, stamps in self.hits.items() if not stamps or stamps[-1] <= cutoff]
                for k in stale:
                    del self.hits[k]
                if len(self.hits) >= self.max_keys:
                    return False
            recent = [stamp for stamp in self.hits.get(key, ()) if stamp > cutoff]
            if len(recent) >= self.limit:
                self.hits[key] = recent
                return False
            recent.append(now)
            self.hits[key] = recent
            return True


def _client_ip(trust_fly_proxy):
    candidates = [request.remote_addr]
    if trust_fly_proxy:
        candidates.insert(0, request.headers.get("Fly-Client-IP"))
    for candidate in candidates:
        try:
            address = ipaddress.ip_address(candidate)
        except ValueError:
            continue
        if isinstance(address, ipaddress.IPv6Address):
            if address.ipv4_mapped:
                return str(address.ipv4_mapped)
            return str(ipaddress.ip_network((address, 64), strict=False))
        return str(address)
    return "unknown"


def _extract_bearer_token(header_value):
    if not isinstance(header_value, str):
        return None
    prefix = "Bearer "
    if not header_value.startswith(prefix):
        return None
    token = header_value[len(prefix):].strip()
    return token or None


def create_app(
    config=None, oauth_client=None, clock=time.time, asr=None, channel_discovery=None, clip_fetcher=None,
    stream_resolver=None, upstream_opener=None, chat_replay=fetch_chat_replay,
):
    app = Flask(__name__)
    app.config.from_mapping(
        MAX_CONTENT_LENGTH=4096,
        VOD_ALLOWED_ORIGINS=os.environ.get("VOD_ALLOWED_ORIGINS", "https://kenycode16.github.io"),
        VOD_WORK_DIR=os.environ.get("VOD_WORK_DIR", "/tmp/clipper-vod"),
        VOD_RETENTION=int(os.environ.get("VOD_RETENTION", 30 * 60)),
        VOD_CHANNEL_POLL_INTERVAL=int(os.environ.get("VOD_CHANNEL_POLL_INTERVAL", 180)),
        VOD_MAX_DELIVERIES=int(os.environ.get("VOD_MAX_DELIVERIES", 6)),
        VOD_STREAM_RATE_LIMIT=int(os.environ.get("VOD_STREAM_RATE_LIMIT", 60)),
        VOD_USER_DAILY_IMPORTS=int(os.environ.get("VOD_USER_DAILY_IMPORTS", 5)),
        VOD_USER_DAILY_BYTES=int(os.environ.get("VOD_USER_DAILY_BYTES", 2 * GIB)),
        VOD_CLIP_MAX_BYTES=int(os.environ.get("VOD_CLIP_MAX_BYTES", 2 * GIB)),
        VOD_CLIP_TIMEOUT=int(os.environ.get("VOD_CLIP_TIMEOUT", 15 * 60)),
        VOD_CLIP_RATE_LIMIT=int(os.environ.get("VOD_CLIP_RATE_LIMIT", 30)),
        VOD_USAGE_WINDOW=int(os.environ.get("VOD_USAGE_WINDOW", USAGE_WINDOW_SECONDS)),
        VOD_MAX_OAUTH_STATES=int(os.environ.get("VOD_MAX_OAUTH_STATES", MAX_OAUTH_STATES)),
        VOD_AUTH_START_RATE_LIMIT=int(os.environ.get("VOD_AUTH_START_RATE_LIMIT", 20)),
        VOD_AUTH_START_RATE_WINDOW=int(os.environ.get("VOD_AUTH_START_RATE_WINDOW", 60)),
        VOD_TRUST_FLY_PROXY=os.environ.get("VOD_TRUST_FLY_PROXY") == "1",
        VOD_PUBLIC_BASE_URL=os.environ.get("VOD_PUBLIC_BASE_URL", ""),
        GOOGLE_CLIENT_ID=os.environ.get("GOOGLE_CLIENT_ID", ""),
        GOOGLE_CLIENT_SECRET=os.environ.get("GOOGLE_CLIENT_SECRET", ""),
        GOOGLE_AUTH_URL=os.environ.get("GOOGLE_AUTH_URL", "https://accounts.google.com/o/oauth2/v2/auth"),
        GOOGLE_TOKEN_URL=os.environ.get("GOOGLE_TOKEN_URL", "https://oauth2.googleapis.com/token"),
        GOOGLE_USERINFO_URL=os.environ.get("GOOGLE_USERINFO_URL", "https://openidconnect.googleapis.com/v1/userinfo"),
        CLIPPER_ASR_MODEL=os.environ.get("CLIPPER_ASR_MODEL", "small"),
        **{key: value for key, value in os.environ.items() if key.startswith("CLIPPER_ASR_MODEL_")},
    )
    if config:
        app.config.update(config)

    origins = {origin.strip() for origin in app.config["VOD_ALLOWED_ORIGINS"].split(",") if origin.strip()}
    work_dir = Path(app.config["VOD_WORK_DIR"])
    work_dir.mkdir(parents=True, exist_ok=True)
    speech = asr if asr is not None else WhisperASR(str(work_dir / "asr-models"))
    speech_slot = Lock()
    speech_limiter = RateLimiter(limit=6, window_seconds=60, clock=clock)
    chat_slot = Lock()
    chat_limiter = RateLimiter(limit=3, window_seconds=60, clock=clock)
    store = AccountStore(
        work_dir / "clipper.db",
        clock=clock,
        max_oauth_states=int(app.config["VOD_MAX_OAUTH_STATES"]),
    )
    auth_start_limiter = RateLimiter(
        limit=int(app.config["VOD_AUTH_START_RATE_LIMIT"]),
        window_seconds=int(app.config["VOD_AUTH_START_RATE_WINDOW"]),
        clock=clock,
    )
    google = oauth_client or GoogleOAuthClient(
        app.config["GOOGLE_CLIENT_ID"],
        app.config["GOOGLE_CLIENT_SECRET"],
        auth_url=app.config["GOOGLE_AUTH_URL"],
        token_url=app.config["GOOGLE_TOKEN_URL"],
        userinfo_url=app.config["GOOGLE_USERINFO_URL"],
    )

    store.fail_interrupted_imports({})
    registry = VodRegistry(
        store,
        daily_imports_limit=app.config["VOD_USER_DAILY_IMPORTS"],
        daily_bytes_limit=app.config["VOD_USER_DAILY_BYTES"],
        usage_window=app.config["VOD_USAGE_WINDOW"],
    )
    signer = UrlSigner(load_signing_key(work_dir), clock=clock)
    deliveries = DeliveryGate(app.config["VOD_MAX_DELIVERIES"])
    resolve = stream_resolver or resolve_vod
    fetch_upstream = upstream_opener or open_upstream
    stream_limiter = RateLimiter(limit=app.config["VOD_STREAM_RATE_LIMIT"], window_seconds=60 * 60, clock=clock)

    def fetch_window(url, start, end, folder, canceled, max_bytes, report_bytes):
        return fetch_clip(url, start, end, folder, canceled, max_bytes=max_bytes,
                          timeout=app.config["VOD_CLIP_TIMEOUT"], report_bytes=report_bytes)

    clips = ClipQueue(
        work_dir,
        clip_fetcher or fetch_window,
        store,
        registry.usage_for,
        retention=app.config["VOD_RETENTION"],
        max_bytes=app.config["VOD_CLIP_MAX_BYTES"],
        daily_bytes_limit=app.config["VOD_USER_DAILY_BYTES"],
        stream_factory=MediaStream,
    )
    clip_limiter = RateLimiter(limit=app.config["VOD_CLIP_RATE_LIMIT"], window_seconds=60 * 60, clock=clock)

    app.extensions["account_store"] = store
    app.extensions["clip_queue"] = clips
    app.extensions["vod_registry"] = registry
    watcher = ChannelWatcher(
        store, registry, work_dir, poll_interval=app.config["VOD_CHANNEL_POLL_INTERVAL"],
        discover=channel_discovery or discover_channel,
    )
    app.extensions["channel_watcher"] = watcher
    if app.config["VOD_CHANNEL_POLL_INTERVAL"] > 0 and not app.testing:
        watcher.start()

    public_api_paths = {"/healthz", "/v1/auth/providers", "/v1/auth/exchange"}
    signed_path_prefix = "/v1/hls/"
    browser_redirect_paths = {"/v1/auth/google/start", "/v1/auth/google/callback"}

    def callback_uri(provider):
        base = (app.config["VOD_PUBLIC_BASE_URL"] or "").strip().rstrip("/")
        if not base:
            base = request.url_root.rstrip("/")
            if request.headers.get("X-Forwarded-Proto") == "https" and base.startswith("http://"):
                base = "https://" + base[len("http://"):]
        return f"{base}/v1/auth/{provider}/callback"

    @app.before_request
    def authorize():
        if request.path == "/healthz" or request.path in browser_redirect_paths:
            return None
        origin = request.headers.get("Origin")
        if origin and origin not in origins:
            return {"error": "This site is not allowed to use the import server."}, 403
        if request.method == "OPTIONS":
            return "", 204
        if request.path in public_api_paths or request.path.startswith(signed_path_prefix):
            return None
        token = _extract_bearer_token(request.headers.get("Authorization", ""))
        user = store.authenticate_session(token) if token else None
        if not user:
            if request.path.startswith("/v1/transcribe"):
                return {"error": "Sign in with Google to generate captions."}, 401
            return {"error": "Sign in with Google to use private VOD imports."}, 401
        g.user = user
        g.auth_token = token
        return None

    @app.after_request
    def cors(response):
        origin = request.headers.get("Origin")
        response.vary.add("Origin")
        response.headers["Cache-Control"] = "no-store"
        response.headers["Referrer-Policy"] = "no-referrer"
        if origin in origins:
            response.headers["Access-Control-Allow-Origin"] = origin
            response.headers["Access-Control-Allow-Headers"] = "Authorization, Content-Type, Range"
            response.headers["Access-Control-Expose-Headers"] = "Content-Length, Content-Range, Accept-Ranges"
            response.headers["Access-Control-Allow-Methods"] = "GET, POST, DELETE, OPTIONS"
        return response

    @app.get("/healthz")
    def health():
        return {"ok": True}

    @app.get("/v1/auth/providers")
    def auth_providers():
        return {"providers": {"google": google.configured}}

    @app.get("/v1/transcribe/languages")
    def transcription_languages():
        return {
            "available": speech.available(),
            "max_seconds": MAX_SECONDS,
            "languages": [{"code": code, "label": label} for code, (label, _, _) in LANGUAGES.items()],
        }

    @app.post("/v1/transcribe")
    def transcribe():
        if not speech.available():
            return {"error": "Auto-captioning is unavailable on this server. Install faster-whisper to enable it."}, 503
        code = request.args.get("language", "auto")
        if code not in LANGUAGES:
            return {"error": "Choose a supported caption language."}, 400
        if request.mimetype != "audio/wav":
            return {"error": "Upload clip audio as audio/wav."}, 415
        if not speech_limiter.allow(g.user["id"]):
            return {"error": "Too many caption requests. Try again in a minute."}, 429
        request.max_content_length = MAX_WAV_BYTES
        try:
            pcm, duration = read_wav(request.get_data(cache=False))
        except RequestEntityTooLarge:
            return {"error": f"Auto-captions support up to {MAX_SECONDS} seconds of audio."}, 413
        except ValueError as exc:
            return {"error": str(exc)}, 400
        if not speech_slot.acquire(blocking=False):
            return {"error": "The caption server is busy. Try again in a moment."}, 429
        try:
            try:
                segments, language = speech.transcribe(pcm, *model_settings(code, app.config))
                return {"segments": timed_segments(segments, duration), "language": language}
            except Exception:
                LOG.error("Caption transcription failed", exc_info=True)
                return {"error": "The caption server could not generate a transcript. Try again or contact the server operator."}, 503
        finally:
            speech_slot.release()

    @app.get("/v1/auth/google/start")
    def google_start():
        if not auth_start_limiter.allow(_client_ip(app.config["VOD_TRUST_FLY_PROXY"])):
            return {"error": "Too many sign-in attempts. Wait a minute and try again."}, 429
        return_to = (request.args.get("return_to") or "").strip()
        if not is_allowed_return_to(return_to, origins):
            return {"error": "Invalid return URL for sign-in."}, 400
        client_nonce = (request.args.get("nonce") or "").strip()
        if len(client_nonce) < 16 or len(client_nonce) > 128:
            return {"error": "Invalid sign-in nonce."}, 400
        if not google.configured:
            return redirect(build_return_url(return_to, {"auth_error": "not_configured"}), code=302)
        try:
            state, code_verifier = store.create_oauth_state("google", return_to, client_nonce)
        except OAuthStateLimitError as exc:
            return {"error": str(exc)}, 429
        auth_url = google.authorization_url(
            redirect_uri=callback_uri("google"),
            state=state,
            code_verifier=code_verifier,
        )
        return redirect(auth_url, code=302)

    @app.get("/v1/auth/google/callback")
    def google_callback():
        state = request.args.get("state", "")
        saved = store.consume_oauth_state(state, "google")
        if not saved:
            return Response(
                "Sign-in expired or was invalid. Return to Clipper and try again.",
                status=400,
                mimetype="text/plain",
            )
        code_verifier, return_to, client_nonce_hash = saved
        if not is_allowed_return_to(return_to, origins):
            return {"error": "Invalid return URL for sign-in."}, 400
        if request.args.get("error"):
            reason = "canceled" if request.args.get("error") == "access_denied" else "failed"
            return redirect(build_return_url(return_to, {"auth_error": reason}), code=302)
        code = (request.args.get("code") or "").strip()
        if not code:
            return redirect(build_return_url(return_to, {"auth_error": "failed"}), code=302)
        try:
            profile = google.exchange_code(
                code=code,
                code_verifier=code_verifier,
                redirect_uri=callback_uri("google"),
            )
        except OAuthError:
            LOG.warning("Google OAuth exchange failed", exc_info=True)
            return redirect(build_return_url(return_to, {"auth_error": "failed"}), code=302)
        user = store.upsert_oauth_user(
            "google",
            profile["provider_user_id"],
            profile["display_name"],
            profile["email"],
        )
        handoff = store.create_handoff_code(user["id"], client_nonce_hash)
        return redirect(build_return_url(return_to, {"auth": handoff}), code=302)

    @app.post("/v1/auth/exchange")
    def auth_exchange():
        body = request.get_json(silent=True)
        code = body.get("code") if isinstance(body, dict) else None
        client_nonce = body.get("nonce") if isinstance(body, dict) else None
        exchanged = store.exchange_handoff_code(code, client_nonce)
        if not exchanged:
            return {"error": "Sign-in link expired. Try signing in again."}, 401
        token, expires_at, user = exchanged
        return {
            "token": token,
            "expires_at": expires_at,
            "user": user,
            "usage": registry.usage_for(user["id"]),
        }

    @app.get("/v1/auth/me")
    def auth_me():
        return {
            "user": g.user,
            "usage": registry.usage_for(g.user["id"]),
        }

    @app.post("/v1/auth/logout")
    def auth_logout():
        store.revoke_session(g.auth_token)
        return "", 204

    @app.get("/v1/imports")
    def list_imports():
        return {
            "imports": store.list_user_imports(g.user["id"], automatic_only=request.args.get("automatic") == "1"),
            "usage": registry.usage_for(g.user["id"]),
        }

    @app.get("/v1/channels")
    def list_channels():
        return {"channels": store.list_channels(g.user["id"])}

    @app.post("/v1/channels")
    def link_channel():
        if app.config["VOD_CHANNEL_POLL_INTERVAL"] <= 0:
            return {"error": "Automatic VOD imports are disabled on this server."}, 503
        body = request.get_json(silent=True)
        channel = parse_channel(body.get("channel"), body.get("platform")) if isinstance(body, dict) else None
        if not channel:
            return {"error": "Enter a Twitch or Kick channel URL, or select a platform and enter its username."}, 400
        channel_id, created = store.link_channel(g.user["id"], *channel, limit=5)
        if not channel_id:
            return {"error": "You can link up to 5 channels. Unlink one to add another."}, 409
        watcher.wake.set()
        return {"id": channel_id}, 201 if created else 200

    @app.delete("/v1/channels/<channel_id>")
    def unlink_channel(channel_id):
        if not watcher.unlink(g.user["id"], channel_id):
            return {"error": "This channel is not linked to your account."}, 404
        return "", 204

    @app.post("/v1/streams")
    def open_stream():
        owner_id = g.user["id"]
        body = request.get_json(silent=True)
        if not isinstance(body, dict):
            body = {}
        usage_id = None
        if body.get("import_id") is not None:
            item = store.get_user_import(owner_id, body["import_id"]) if isinstance(body["import_id"], str) else None
            vod = parse_vod_url(item["vod_url"]) if item else None
            if not vod:
                return {"error": "This VOD is no longer in your library."}, 404
            usage_id = item["id"]
        else:
            vod = parse_vod_url(body.get("url"))
            if not vod:
                return {"error": "Paste a public Twitch or Kick VOD link, not a channel, clip, or live stream."}, 400
            error = registry.limit_error(owner_id)
            if error:
                return {"error": error[0], "usage": registry.usage_for(owner_id)}, error[1]
        if not stream_limiter.allow(owner_id):
            return {"error": "Too many VODs opened. Try again later."}, 429
        try:
            info = resolve(vod[0])
        except StreamFailure as exc:
            return {"error": str(exc)}, 502
        if usage_id is None:
            usage_id, error = registry.start(owner_id, *vod)
            if error:
                return {"error": error[0], "usage": registry.usage_for(owner_id)}, error[1]
        tokens = {}

        def rendition(fmt):
            return {
                "url": fmt["url"],
                "proxy": "/v1/hls/" + proxy_path(signer, fmt["url"], owner_id, usage_id, tokens),
                "height": fmt.get("height"),
                "fps": fmt.get("fps"),
            }

        return {
            "id": usage_id,
            "url": vod[0],
            "filename": vod[1],
            "title": info["title"],
            "duration": info["duration"],
            "preview": rendition(info["preview"]),
            "scan": rendition(info["scan"]),
            "usage": registry.usage_for(owner_id),
        }, 201

    @app.get("/v1/hls/<token>/<name>")
    def stream_proxy(token, name):
        grant = signer.verify(token)
        if not grant or not PROXY_NAME.fullmatch(name):
            return {"error": "This stream link expired. Open the VOD again."}, 404
        owner_id, usage_id = grant["owner_id"], grant["usage_id"]
        if registry.usage_for(owner_id)["daily_bytes_used"] >= registry.daily_bytes_limit:
            return {"error": "You’ve reached your daily VOD streaming limit. Try again later."}, 429
        byte_range = request.headers.get("Range")
        if byte_range is not None and not BYTE_RANGE.fullmatch(byte_range):
            byte_range = None
        if not deliveries.acquire():
            response = Response('{"code":"delivery_busy","error":"The VOD server is busy. Retrying…"}',
                                status=503, mimetype="application/json")
            response.headers["Retry-After"] = "1"
            return response
        try:
            upstream = fetch_upstream(upstream_url(grant["base"], name), byte_range)
        except urllib.error.HTTPError as exc:
            deliveries.release()
            exc.close()
            return {"error": "Twitch or Kick refused this stream request."}, 404 if exc.code in (403, 404, 410) else 502
        except (OSError, StreamFailure, ValueError):
            deliveries.release()
            return {"error": "Couldn’t reach Twitch or Kick for this stream."}, 502

        def charge(sent):
            deliveries.release()
            if sent:
                store.add_import_bytes(usage_id, sent)

        if is_playlist(upstream, name):
            try:
                text = read_playlist(upstream)
                final_url = upstream.geturl()
            except (OSError, StreamFailure):
                upstream.close()
                charge(0)
                return {"error": "Couldn’t read this VOD’s stream playlist."}, 502
            upstream.close()
            tokens = {}
            try:
                playlist = rewrite_playlist(
                    text, final_url, lambda url: "../" + proxy_path(signer, url, owner_id, usage_id, tokens),
                )
            except StreamFailure as exc:
                charge(0)
                return {"error": str(exc)}, 502
            charge(len(text))
            return Response(playlist, mimetype=PLAYLIST_TYPE)
        body = UpstreamBody(upstream, charge)
        response = Response(body, status=upstream.status, mimetype=media_type(upstream), direct_passthrough=True)
        response.call_on_close(body.close)
        for header in ("Content-Length", "Content-Range", "Accept-Ranges"):
            if upstream.headers.get(header):
                response.headers[header] = upstream.headers[header]
        return response

    @app.post("/v1/clips")
    def start_clip():
        body = request.get_json(silent=True)
        vod = parse_vod_url(body.get("url")) if isinstance(body, dict) else None
        if not vod:
            return {"error": "Clip export needs the public Twitch or Kick VOD link this recording came from."}, 400
        window = parse_clip_range(body.get("start"), body.get("end"))
        if not window:
            return {"error": f"Choose a clip between 0.25 seconds and {MAX_CLIP_SECONDS // 60} minutes long."}, 400
        if not clip_limiter.allow(g.user["id"]):
            return {"error": "Too many clip exports. Try again later."}, 429
        job_id, err = clips.start(g.user["id"], vod[0], f"clip-{vod[1]}", *window)
        if err:
            message, code = err
            return {"error": message}, code
        return {"id": job_id}, 202

    @app.post("/v1/chat-replay")
    def vod_chat_replay():
        body = request.get_json(silent=True)
        vod = parse_vod_url(body.get("url")) if isinstance(body, dict) else None
        anchors = body.get("anchors") if vod else None
        if (not isinstance(anchors, list) or not 1 <= len(anchors) <= MAX_ANCHORS
                or any(type(second) is not int or not 0 <= second <= MAX_OFFSET for second in anchors)):
            return {"error": "Provide a public VOD link and valid replay offsets."}, 400
        if not chat_limiter.allow(g.user["id"]) or not chat_slot.acquire(blocking=False):
            return {"error": "Chat replay is busy. Try again in a moment."}, 429
        try:
            return chat_replay(vod[0], anchors)
        finally:
            chat_slot.release()

    @app.get("/v1/clips/<job_id>")
    def clip_status(job_id):
        return clips.status(job_id, g.user["id"]) or ({"error": "This clip export expired or was canceled."}, 404)

    @app.delete("/v1/clips/<job_id>")
    def cancel_clip(job_id):
        if not clips.cancel(job_id, g.user["id"]):
            return {"error": "This clip export expired or was canceled."}, 404
        return "", 204

    @app.get("/v1/clips/<job_id>/video")
    def clip_video(job_id):
        media = clips.open_media(job_id, g.user["id"])
        if media is None:
            return {"error": "This clip is not ready or has expired."}, 404
        if media is False:
            return {"error": "This clip is already being downloaded."}, 409
        if not deliveries.acquire():
            media[0].close()
            return {"code": "delivery_busy", "error": "The VOD server is busy delivering clips. Try again shortly."}, 503
        stream, size = media
        response = Response(stream, mimetype="video/mp4")
        response.call_on_close(deliveries.release)
        response.content_length = size
        return response

    return app
