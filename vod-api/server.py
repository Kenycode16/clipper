import http.client
import ipaddress
import logging
import math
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
    hash_secret,
    OAuthError,
    OAuthStateLimitError,
    build_return_url,
    is_allowed_return_to,
)
from clips import MAX_CLIP_SECONDS, ClipQueue, fetch_clip, parse_clip_range
from channels import ChannelNotFound, ChannelWatcher, discover_channel, parse_channel
from chat_replay import MAX_ANCHORS, MAX_OFFSET, ReplayBusy, ReplayDeadlineExceeded, fetch_chat_replay
from streams import (
    BYTE_RANGE,
    GRANT_TTL,
    MAX_SEGMENT_BYTES,
    MEDIA,
    PLAYLIST,
    PLAYLIST_TYPE,
    DeliveryGate,
    StreamFailure,
    UpstreamBody,
    UrlSigner,
    load_signing_key,
    media_type,
    open_upstream,
    proxy_name,
    proxy_path,
    read_playlist,
    resolve_vod,
    rewrite_playlist,
)
from transcription import (
    HOSTED_PROVIDERS,
    LANGUAGES,
    MAX_SECONDS,
    MAX_WAV_BYTES,
    HostedTranscriptionError,
    HostedWhisperASR,
    WhisperASR,
    model_settings,
    read_wav,
    timed_segments,
)

GIB = 1024 ** 3
CLIP_DELIVERY_DEADLINE = 60 * 60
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
    """Records opened VODs for daily limits and the linked-channel VOD list; no recording is downloaded."""

    def __init__(self, store, *, daily_vods_limit=5, daily_bytes_limit=2 * GIB, usage_window=USAGE_WINDOW_SECONDS):
        self.store = store
        self.daily_vods_limit = daily_vods_limit
        self.daily_bytes_limit = daily_bytes_limit
        self.usage_window = usage_window
        self.lock = Lock()

    def usage_for(self, owner_id):
        return self.store.get_usage(
            owner_id,
            daily_vods_limit=self.daily_vods_limit,
            daily_bytes_limit=self.daily_bytes_limit,
            window_seconds=self.usage_window,
        )

    def limit_error(self, owner_id, *, reopen=False):
        usage = self.usage_for(owner_id)
        if not reopen and usage["daily_vods_used"] >= self.daily_vods_limit:
            return f"You’ve reached your daily limit of {self.daily_vods_limit} VODs. Try again later.", 429
        if usage["daily_bytes_used"] >= self.daily_bytes_limit:
            limit_gib = self.daily_bytes_limit / GIB
            return f"You’ve reached your daily VOD streaming limit ({limit_gib:.1f} GiB). Try again later.", 429
        return None

    def start(self, owner_id, url, filename, *, archive_id=None):
        with self.lock:
            if archive_id is not None:
                job_id = self.store.reuse_archive_vod(archive_id, owner_id, filename)
                if job_id:
                    return job_id, None
            else:
                job_id = self.store.latest_user_vod(owner_id, filename)
                if job_id:
                    return job_id, None
            error = self.limit_error(owner_id)
            if error:
                return None, error
            job_id = uuid4().hex
            self.store.record_vod_start(job_id, owner_id, url, filename, archive_id)
            self.store.record_vod_update(job_id, "ready" if archive_id else "completed")
            return job_id, None


class TransferBudget:
    """One daily byte budget for proxy and clip delivery: reserve before sending, settle what was sent."""

    def __init__(self, store, registry):
        self.store = store
        self.registry = registry
        self.lock = Lock()
        self.reserved = {}

    def reserve(self, owner_id, want):
        with self.lock:
            used = self.registry.usage_for(owner_id)["daily_bytes_used"] + self.reserved.get(owner_id, 0)
            granted = max(0, min(want, self.registry.daily_bytes_limit - used))
            if granted:
                self.reserved[owner_id] = self.reserved.get(owner_id, 0) + granted
            return granted

    def usage(self, owner_id):
        with self.lock:
            usage = dict(self.registry.usage_for(owner_id))
            usage["daily_bytes_used"] += self.reserved.get(owner_id, 0)
            return usage

    def settle(self, owner_id, granted, sent):
        try:
            if sent:
                self.store.add_transfer_bytes(owner_id, min(sent, granted))
        finally:
            with self.lock:
                left = self.reserved.get(owner_id, 0) - granted
                if left > 0:
                    self.reserved[owner_id] = left
                else:
                    self.reserved.pop(owner_id, None)

    def charge(self, owner_id, size):
        """Meters a small response all at once; False when it doesn't fit the remaining allowance."""
        granted = self.reserve(owner_id, size)
        fits = granted == size
        self.settle(owner_id, granted, size if fits else 0)
        return fits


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
    stream_resolver=None, upstream_opener=None, chat_replay=fetch_chat_replay, channel_catalog=None,
):
    app = Flask(__name__)
    app.config.from_mapping(
        MAX_CONTENT_LENGTH=4096,
        VOD_ALLOWED_ORIGINS=os.environ.get("VOD_ALLOWED_ORIGINS", "https://kenycode16.github.io"),
        VOD_WORK_DIR=os.environ.get("VOD_WORK_DIR", "/tmp/clipper-vod"),
        VOD_RETENTION=int(os.environ.get("VOD_RETENTION", 30 * 60)),
        VOD_CHANNEL_POLL_INTERVAL=int(os.environ.get("VOD_CHANNEL_POLL_INTERVAL", 180)),
        VOD_MAX_DELIVERIES=int(os.environ.get("VOD_MAX_DELIVERIES", 6)),
        VOD_USER_MAX_DELIVERIES=int(os.environ.get("VOD_USER_MAX_DELIVERIES", 3)),
        VOD_MAX_RESOLVES=int(os.environ.get("VOD_MAX_RESOLVES", 2)),
        VOD_STREAM_RATE_LIMIT=int(os.environ.get("VOD_STREAM_RATE_LIMIT", 60)),
        VOD_PROXY_RATE_LIMIT=int(os.environ.get("VOD_PROXY_RATE_LIMIT", 1800)),
        VOD_USER_DAILY_VODS=int(os.environ.get("VOD_USER_DAILY_VODS", 5)),
        VOD_USER_DAILY_BYTES=int(os.environ.get("VOD_USER_DAILY_BYTES", 2 * GIB)),
        VOD_USER_DAILY_SPEECH_SECONDS=int(os.environ.get("VOD_USER_DAILY_SPEECH_SECONDS", 30 * 60)),
        VOD_CLIP_MAX_BYTES=int(os.environ.get("VOD_CLIP_MAX_BYTES", 4 * GIB)),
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
        **{key: os.environ.get(key, "") for key, _, _ in HOSTED_PROVIDERS},
        **{key: value for key, value in os.environ.items() if key.startswith("CLIPPER_ASR_MODEL_")},
    )
    if config:
        app.config.update(config)

    origins = {origin.strip() for origin in app.config["VOD_ALLOWED_ORIGINS"].split(",") if origin.strip()}
    work_dir = Path(app.config["VOD_WORK_DIR"])
    work_dir.mkdir(parents=True, exist_ok=True)
    speech = asr
    if speech is None:
        speech = HostedWhisperASR.from_config(app.config) or WhisperASR(str(work_dir / "asr-models"))
    speech_slot = Lock()
    speech_limiter = RateLimiter(limit=6, window_seconds=60, clock=clock)
    catalog_limiter = RateLimiter(limit=30, window_seconds=60, clock=clock)
    catalog_slot = Lock()
    completion_limiter = RateLimiter(limit=60, window_seconds=60, clock=clock)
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

    registry = VodRegistry(
        store,
        daily_vods_limit=app.config["VOD_USER_DAILY_VODS"],
        daily_bytes_limit=app.config["VOD_USER_DAILY_BYTES"],
        usage_window=app.config["VOD_USAGE_WINDOW"],
    )
    signer = UrlSigner(load_signing_key(work_dir), clock=clock)
    deliveries = DeliveryGate(app.config["VOD_MAX_DELIVERIES"], app.config["VOD_USER_MAX_DELIVERIES"])
    resolves = DeliveryGate(app.config["VOD_MAX_RESOLVES"], 1)
    budget = TransferBudget(store, registry)
    resolve = stream_resolver or resolve_vod
    fetch_upstream = upstream_opener or open_upstream
    stream_limiter = RateLimiter(limit=app.config["VOD_STREAM_RATE_LIMIT"], window_seconds=60 * 60, clock=clock)
    proxy_limiter = RateLimiter(limit=app.config["VOD_PROXY_RATE_LIMIT"], window_seconds=10 * 60, clock=clock)

    def fetch_window(url, start, end, folder, canceled, max_bytes, report_bytes):
        return fetch_clip(url, start, end, folder, canceled, max_bytes=max_bytes,
                          timeout=app.config["VOD_CLIP_TIMEOUT"], report_bytes=report_bytes)

    clips = ClipQueue(
        work_dir,
        clip_fetcher or fetch_window,
        store,
        budget.usage,
        retention=app.config["VOD_RETENTION"],
        max_bytes=app.config["VOD_CLIP_MAX_BYTES"],
        daily_bytes_limit=app.config["VOD_USER_DAILY_BYTES"],
        stream_factory=MediaStream,
    )
    clip_limiter = RateLimiter(limit=app.config["VOD_CLIP_RATE_LIMIT"], window_seconds=60 * 60, clock=clock)

    app.extensions["account_store"] = store
    app.extensions["clip_queue"] = clips
    app.extensions["vod_registry"] = registry
    app.extensions["transfer_budget"] = budget
    app.extensions["delivery_gate"] = deliveries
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
            return {"error": "This site is not allowed to use the VOD server."}, 403
        if request.method == "OPTIONS":
            return "", 204
        if request.path in public_api_paths or request.path.startswith(signed_path_prefix):
            return None
        token = _extract_bearer_token(request.headers.get("Authorization", ""))
        user = store.authenticate_session(token) if token else None
        if not user:
            if request.path.startswith("/v1/transcribe"):
                return {"error": "Sign in with Google to generate captions."}, 401
            return {"error": "Sign in with Google to stream VODs."}, 401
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
            return {"error": "Speech transcription is unavailable on this server. Configure a hosted provider or install faster-whisper."}, 503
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
            if isinstance(speech, HostedWhisperASR):
                seconds = math.ceil(duration)
                limit = app.config["VOD_USER_DAILY_SPEECH_SECONDS"]
                if store.speech_seconds_used(g.user["id"], app.config["VOD_USAGE_WINDOW"]) + seconds > limit:
                    return {"error": f"You’ve reached your daily speech transcription limit "
                                     f"({limit / 60:g} minutes of audio). Try again later."}, 429
                store.add_speech_seconds(g.user["id"], seconds)
            try:
                segments, language = speech.transcribe(pcm, *model_settings(code, app.config))
                return {"segments": timed_segments(segments, duration), "language": language}
            except HostedTranscriptionError:
                LOG.warning("Hosted speech transcription failed")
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

    @app.get("/v1/library")
    def list_vods():
        return {
            "library": store.list_user_vods(g.user["id"], automatic_only=request.args.get("automatic") == "1"),
            "usage": registry.usage_for(g.user["id"]),
        }

    @app.get("/v1/channels")
    def list_channels():
        return {"channels": store.list_channels(g.user["id"])}

    @app.get("/v1/channels/<channel_id>/vods")
    def channel_vods(channel_id):
        owner = g.user["id"]
        channel = store.get_channel(owner, channel_id)
        if not channel:
            return {"error": "This channel is not linked to your account."}, 404
        platform = channel["platform"]
        cursor = request.args.get("cursor")
        if cursor is not None and not re.fullmatch(
            r"[0-9]{1,6}" if platform == "kick" else r"[A-Za-z0-9=+/_:|.-]{1,512}", cursor,
        ):
            return {"error": "Invalid VOD page."}, 400
        if not catalog_limiter.allow(owner) or not catalog_slot.acquire(blocking=False):
            return {"error": "Too many VOD list requests. Try again shortly."}, 429
        try:
            page = (channel_catalog or discover_channel)(platform, channel["handle"], catalog=True, cursor=cursor)
        except ChannelNotFound:
            return {"error": "Channel not found on the streaming platform."}, 404
        except Exception:
            LOG.warning("Could not list %s channel archives", platform)
            return {"error": "Couldn’t load this channel’s VODs. Try again shortly."}, 502
        finally:
            catalog_slot.release()
        states = store.vod_states(owner, platform, [vod.id for vod in page.archives])
        return {"vods": [{
            "id": vod.id, "url": vod.url, "title": vod.title[:250], "date": vod.started_at,
            "duration": vod.duration, "thumbnail": vod.thumbnail, "status": states[vod.id],
        } for vod in page.archives], "next_cursor": page.next_cursor}

    @app.post("/v1/vod-completion")
    def vod_completion():
        body = request.get_json(silent=True)
        vod = parse_vod_url(body.get("url")) if isinstance(body, dict) else None
        if not vod or not isinstance(body.get("done"), bool):
            return {"error": "Provide a public Twitch or Kick VOD and a Done status."}, 400
        platform, vod_id = vod[1].removesuffix(".mp4").split("-", 1)
        owner = g.user["id"]
        if not completion_limiter.allow(owner):
            return {"error": "Too many Done updates. Try again shortly."}, 429
        if body["done"] and not store.latest_user_vod(owner, vod[1]):
            return {"error": "Open this VOD before marking it Done."}, 404
        store.set_vod_done(owner, platform, vod_id, body["done"])
        return {"status": store.vod_states(owner, platform, [vod_id])[vod_id]}

    @app.post("/v1/channels")
    def link_channel():
        if app.config["VOD_CHANNEL_POLL_INTERVAL"] <= 0:
            return {"error": "Linked channels are disabled on this server."}, 503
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
        if body.get("library_id") is not None:
            item = store.get_user_vod(owner_id, body["library_id"]) if isinstance(body["library_id"], str) else None
            vod = parse_vod_url(item["vod_url"]) if item else None
            if not vod:
                return {"error": "This VOD is no longer in your library."}, 404
            usage_id = item["id"]
        else:
            vod = parse_vod_url(body.get("url"))
            if not vod:
                return {"error": "Paste a public Twitch or Kick VOD link, not a channel, clip, or live stream."}, 400
            usage_id = store.latest_user_vod(owner_id, vod[1])
        error = registry.limit_error(owner_id, reopen=usage_id is not None)
        if error:
            return {"error": error[0], "usage": registry.usage_for(owner_id)}, error[1]
        if not stream_limiter.allow(owner_id):
            return {"error": "Too many VODs opened. Try again later."}, 429
        if not resolves.acquire(owner_id):
            return {"code": "resolve_busy", "error": "Another VOD is still opening. Try again in a moment."}, 429
        try:
            info = resolve(vod[0])
        except StreamFailure as exc:
            return {"error": str(exc)}, 502
        finally:
            resolves.release(owner_id)
        if usage_id is None:
            usage_id, error = registry.start(owner_id, *vod)
            if error:
                return {"error": error[0], "usage": registry.usage_for(owner_id)}, error[1]
        session = hash_secret(g.auth_token)
        expires = int(clock() + GRANT_TTL)

        def rendition(fmt):
            return {
                "url": fmt["url"],
                "proxy": "/v1/hls/" + proxy_path(signer, fmt["url"], PLAYLIST, owner_id, session, expires),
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

    def daily_limit_reached():
        return {"error": "You’ve reached your daily VOD streaming limit. Try again later."}, 429

    @app.get("/v1/hls/<token>/<name>")
    def stream_proxy(token, name):
        grant = signer.verify(token)
        if (not grant or name != proxy_name(grant["url"], grant["kind"])
                or not store.session_active(grant["session"], grant["owner_id"])):
            return {"error": "This stream link expired. Open the VOD again."}, 404
        owner_id = grant["owner_id"]
        if not proxy_limiter.allow(owner_id):
            return {"error": "Too many stream requests. Try again in a few minutes."}, 429
        if registry.usage_for(owner_id)["daily_bytes_used"] >= registry.daily_bytes_limit:
            return daily_limit_reached()
        byte_range = request.headers.get("Range") if grant["kind"] == MEDIA else None
        if byte_range is not None and not BYTE_RANGE.fullmatch(byte_range):
            byte_range = None
        if not deliveries.acquire(owner_id):
            response = Response('{"code":"delivery_busy","error":"The VOD server is busy. Retrying…"}',
                                status=503, mimetype="application/json")
            response.headers["Retry-After"] = "1"
            return response
        upstream = body = None
        handed_off = False
        try:
            try:
                upstream = fetch_upstream(grant["url"], byte_range)
            except urllib.error.HTTPError as exc:
                exc.close()
                return {"error": "Twitch or Kick refused this stream request."}, 404 if exc.code in (403, 404, 410) else 502
            except (OSError, StreamFailure, ValueError, http.client.HTTPException):
                return {"error": "Couldn’t reach Twitch or Kick for this stream."}, 502

            if grant["kind"] == PLAYLIST:
                try:
                    text, _ = read_playlist(upstream)
                    playlist = rewrite_playlist(
                        text, upstream.geturl(),
                        lambda url, kind: "../" + proxy_path(
                            signer, url, kind, owner_id, grant["session"], grant["expires"],
                        ),
                    ).encode()
                except StreamFailure as exc:
                    return {"error": str(exc)}, 502
                if request.method == "HEAD":
                    return Response(playlist, mimetype=PLAYLIST_TYPE)
                if not budget.charge(owner_id, len(playlist)):
                    return daily_limit_reached()
                return Response(playlist, mimetype=PLAYLIST_TYPE)

            length = upstream.headers.get("Content-Length")
            length = int(length) if length and length.isdigit() else None
            if length is not None and length > MAX_SEGMENT_BYTES:
                return {"error": "This stream chunk is too large to relay."}, 502
            granted = budget.reserve(owner_id, MAX_SEGMENT_BYTES if length is None else length)
            if not granted or (length is not None and granted < length):
                budget.settle(owner_id, granted, 0)
                return daily_limit_reached()

            def finish(sent):
                try:
                    budget.settle(owner_id, granted, sent)
                finally:
                    deliveries.release(owner_id)

            body = UpstreamBody(upstream, finish, limit=granted)
            response = Response(body, status=upstream.status, mimetype=media_type(upstream), direct_passthrough=True)
            response.call_on_close(body.close)
            for header in ("Content-Length", "Content-Range", "Accept-Ranges"):
                if upstream.headers.get(header):
                    response.headers[header] = upstream.headers[header]
            handed_off = True
            return response
        finally:
            if not handed_off:
                if body is not None:
                    body.close()
                else:
                    try:
                        if upstream is not None:
                            upstream.close()
                    finally:
                        deliveries.release(owner_id)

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
        except ReplayBusy:
            return {"error": "Chat replay is busy. Try again in a moment."}, 429
        except ReplayDeadlineExceeded:
            return {"error": "Chat replay timed out. Try again in a moment."}, 503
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
        owner_id = g.user["id"]
        stream, size = media
        granted = 0
        acquired = handed_off = False
        try:
            granted = budget.reserve(owner_id, size)
            if granted < size:
                return daily_limit_reached()
            if not deliveries.acquire(owner_id):
                return {"code": "delivery_busy", "error": "The VOD server is busy delivering clips. Try again shortly."}, 503
            acquired = True

            def finish(sent):
                try:
                    budget.settle(owner_id, granted, sent)
                finally:
                    deliveries.release(owner_id)

            body = UpstreamBody(stream.file, finish, limit=size, deadline=CLIP_DELIVERY_DEADLINE)
            response = Response(body, mimetype="video/mp4", direct_passthrough=True)
            response.call_on_close(body.close)
            response.content_length = size
            handed_off = True
            return response
        finally:
            if not handed_off:
                try:
                    stream.close()
                finally:
                    try:
                        budget.settle(owner_id, granted, 0)
                    finally:
                        if acquired:
                            deliveries.release(owner_id)

    return app
