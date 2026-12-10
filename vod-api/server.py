import ipaddress
import logging
import os
import re
import shutil
import signal
import subprocess
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path
from threading import Event, Lock, Thread, Timer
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
from channels import ChannelNotFound, ChannelWatcher, discover_channel, parse_channel
from chat_replay import MAX_ANCHORS, MAX_OFFSET, ReplayBusy, ReplayDeadlineExceeded, fetch_chat_replay
from transcription import LANGUAGES, MAX_SECONDS, MAX_WAV_BYTES, WhisperASR, model_settings, read_wav, timed_segments

GIB = 1024 ** 3
MIN_FREE_BYTES = 256 * 1024 ** 2
MAX_ACTIVE_DELIVERIES = 2  # Leave two of the four Gunicorn threads available.
LOG = logging.getLogger(__name__)
YT_DLP_ENV_ALLOWLIST = ("PATH", "HOME", "LANG", "TMPDIR", "SSL_CERT_FILE")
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


class ImportFailure(Exception):
    pass


class DeliveryBusy(Exception):
    pass


def workspace_size(folder):
    total = 0
    for path in folder.iterdir():
        try:
            total += path.stat().st_size
        except FileNotFoundError:
            pass
    return total


def limit_output_size(command, max_bytes):
    return [
        sys.executable, "-c",
        "import os, resource, sys; limit = int(sys.argv[1]); "
        "resource.setrlimit(resource.RLIMIT_FSIZE, (limit, limit)); "
        "os.execv(sys.argv[2], sys.argv[2:])",
        str(max_bytes), *command,
    ]


def vod_download_args(max_bytes):
    # HLS fixup can briefly hold both the original and the remuxed MP4.
    estimated_limit = max_bytes * 19 // 40
    size_filter = f"filesize<=?{estimated_limit} & filesize_approx<=?{estimated_limit}"
    return [
        "--break-match-filters", "!is_live", "--match-filters", size_filter,
        "--compat-options", "manifest-filesize-approx",
        "--format", "bv*+ba/b", "--format-sort-force", "--format-sort", "res,fps",
    ], size_filter


def capture_diagnostic_tail(pipe, tail):
    while chunk := pipe.read1(4096):
        tail.extend(chunk)
        del tail[:-4096]


def download_vod(url, folder, canceled, *, max_bytes, timeout, stall_timeout=120, report_bytes=None):
    download_args, size_filter = vod_download_args(max_bytes)
    command = [
        sys.executable, "-m", "yt_dlp", "--ignore-config", "--no-playlist",
        "--no-progress", "--socket-timeout", "20", "--abort-on-unavailable-fragments",
        *download_args,
        "--remux-video", "mp4", "--output", "recording.%(ext)s", "--", url,
    ]
    last_growth = time.monotonic()
    deadline = last_growth + timeout
    previous_bytes = 0
    env = {
        key: value
        for key, value in os.environ.items()
        if key in YT_DLP_ENV_ALLOWLIST
    }
    diagnostic = bytearray()
    with subprocess.Popen(
        limit_output_size(command, max_bytes), cwd=folder, env=env,
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True,
    ) as process:
        reader = Thread(target=capture_diagnostic_tail, args=(process.stdout, diagnostic), daemon=True)
        reader.start()
        try:
            while True:
                # Keep the group leader's PID reserved until its children have been stopped.
                exited = os.waitid(os.P_PID, process.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT)
                used_bytes = workspace_size(folder)
                if report_bytes is not None:
                    report_bytes(used_bytes)
                if canceled.is_set():
                    return
                if used_bytes > max_bytes or (exited and exited.si_status and used_bytes == max_bytes) or (
                    shutil.disk_usage(folder).free < MIN_FREE_BYTES
                ):
                    raise ImportFailure("This VOD exceeds the available storage limit.")
                if exited:
                    break
                now = time.monotonic()
                if now >= deadline:
                    raise ImportFailure("The import server timed out while fetching this VOD.")
                if used_bytes > previous_bytes:
                    last_growth = now
                previous_bytes = used_bytes
                if now - last_growth >= stall_timeout:
                    raise ImportFailure("The VOD stopped downloading on the server. Try again later.")
                canceled.wait(min(1, stall_timeout))
        finally:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            result = process.wait()
            reader.join()
            if report_bytes is not None:
                report_bytes(workspace_size(folder))
        media = folder / "recording.mp4"
        if result != 0 or not media.is_file() or media.stat().st_size == 0:
            rejection = f"does not pass filter ({size_filter}), skipping ..".encode()
            if any(line.endswith(rejection) for line in diagnostic.splitlines()):
                raise ImportFailure("This VOD at its highest quality exceeds the import server’s storage or your remaining daily download limit. Try a shorter VOD.")
            LOG.warning("VOD downloader did not produce an MP4 (exit status %s)", result)
            raise ImportFailure("Couldn’t fetch this VOD. Check that it is public and still available.")


@dataclass
class ImportJob:
    owner_id: str
    url: str
    filename: str
    folder: Path
    max_bytes: int
    id: str = field(default_factory=lambda: uuid4().hex)
    canceled: Event = field(default_factory=Event)
    state: str = "fetching"
    error: str | None = None
    peak_bytes: int = 0
    expiry: Timer | None = None
    delivery_wait_until: float = 0
    stream: "MediaStream | None" = None
    automatic: bool = False
    shared: bool = False

    def report_bytes(self, size):
        self.peak_bytes = max(self.peak_bytes, size)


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


class ImportQueue:
    def __init__(
        self,
        work_dir,
        downloader,
        store,
        *,
        retention,
        auto_retention,
        max_bytes,
        max_concurrent=2,
        max_user_concurrent=1,
        daily_imports_limit=5,
        daily_bytes_limit=2 * GIB,
        usage_window=USAGE_WINDOW_SECONDS,
    ):
        self.jobs_root = work_dir / "jobs"
        self.downloader = downloader
        self.store = store
        self.retention = retention
        self.auto_retention = auto_retention
        self.max_bytes = max_bytes
        self.max_concurrent = max_concurrent
        self.max_user_concurrent = max_user_concurrent
        self.daily_imports_limit = daily_imports_limit
        self.daily_bytes_limit = daily_bytes_limit
        self.usage_window = usage_window
        self.lock = Lock()
        self.jobs = {}
        self.deliveries = set()
        legacy = work_dir / "active-vod"
        if legacy.exists():
            shutil.rmtree(legacy)
        self.jobs_root.mkdir(parents=True, exist_ok=True)
        restored = {}
        for row in self.store.ready_auto_imports():
            folder = self.jobs_root / row["id"]
            delay = row["updated_at"] + self.auto_retention - self.store.clock()
            if delay > 0 and (folder / "recording.mp4").is_file():
                job = ImportJob(row["user_id"], row["vod_url"], row["filename"], folder, 0,
                                id=row["id"], state="ready", automatic=True)
                self.jobs[job.id] = job
                restored[job.id] = delay
            else:
                self.store.record_import_update(row["id"], "completed")
        interrupted_sizes = {}
        for folder in self.jobs_root.iterdir():
            if folder.name not in restored and folder.is_dir():
                interrupted_sizes[folder.name] = workspace_size(folder)
                shutil.rmtree(folder)
        self.store.fail_interrupted_imports(interrupted_sizes)
        for job_id, delay in restored.items():
            self._schedule_expiry_locked(self.jobs[job_id], delay)

    def _active_count_locked(self, owner_id):
        return sum(1 for job in self.jobs.values() if job.owner_id == owner_id and job.state == "fetching")

    def usage_for(self, owner_id):
        with self.lock:
            active = self._active_count_locked(owner_id)
        return self.store.get_usage(
            owner_id,
            daily_imports_limit=self.daily_imports_limit,
            daily_bytes_limit=self.daily_bytes_limit,
            max_concurrent=self.max_user_concurrent,
            active_imports=active,
            window_seconds=self.usage_window,
        )

    def start(self, owner_id, url, filename, *, archive_id=None, reuse=False):
        with self.lock:
            if reuse or archive_id is not None:
                existing = next((job for job in self.jobs.values()
                                 if job.owner_id == owner_id and job.filename == filename
                                 and job.state in ("ready", "fetching") and not job.canceled.is_set()), None)
                if archive_id is not None:
                    job_id = self.store.reuse_archive_import(
                        archive_id, owner_id, filename, existing.id if existing else None,
                    )
                    if existing and not existing.automatic:
                        existing.automatic = True
                        existing.shared = True
                        if existing.expiry:
                            existing.expiry.cancel()
                            self._schedule_expiry_locked(existing, self.auto_retention)
                    if job_id:
                        return job_id, None
                elif existing:
                    existing.shared = True
                    if existing.state == "ready":
                        existing.delivery_wait_until = time.monotonic() + self.retention
                    return existing.id, None
            active_user = self._active_count_locked(owner_id)
            if active_user >= self.max_user_concurrent:
                return None, (
                    "You already have a VOD import in progress. Wait for it to finish or cancel it first.",
                    409,
                )
            fetching = [job for job in self.jobs.values() if job.state == "fetching"]
            if len(fetching) >= self.max_concurrent:
                return None, ("The import server is busy. Try again after a current VOD finishes.", 409)
            usage = self.store.get_usage(
                owner_id,
                daily_imports_limit=self.daily_imports_limit,
                daily_bytes_limit=self.daily_bytes_limit,
                max_concurrent=self.max_user_concurrent,
                active_imports=active_user,
                window_seconds=self.usage_window,
            )
            if usage["daily_imports_used"] >= self.daily_imports_limit:
                return None, (
                    f"You’ve reached your daily limit of {self.daily_imports_limit} VOD imports. Try again later.",
                    429,
                )
            remaining_bytes = self.daily_bytes_limit - usage["daily_bytes_used"]
            if remaining_bytes <= 0:
                limit_gib = self.daily_bytes_limit / GIB
                return None, (
                    f"You’ve reached your daily VOD download limit ({limit_gib:.1f} GiB). Try again later.",
                    429,
                )
            free_before = shutil.disk_usage(self.jobs_root).free
            unwritten_bytes = sum(max(0, job.max_bytes - workspace_size(job.folder)) for job in fetching)
            free_bytes = min(free_before, shutil.disk_usage(self.jobs_root).free)
            available_bytes = free_bytes - MIN_FREE_BYTES - unwritten_bytes
            if available_bytes <= 0:
                return None, ("The import server has no free scratch space. Try again after a recording is released.", 503)
            job_id = uuid4().hex
            folder = self.jobs_root / job_id
            folder.mkdir(parents=True, exist_ok=False)
            job = ImportJob(
                owner_id=owner_id,
                url=url,
                filename=filename,
                folder=folder,
                max_bytes=min(self.max_bytes, remaining_bytes * 2, available_bytes),
                id=job_id,
                automatic=archive_id is not None,
            )
            self.store.record_import_start(job.id, owner_id, url, filename, archive_id)
            self.jobs[job.id] = job
            Thread(target=self.run, args=(job,), daemon=True).start()
            return job.id, None

    def run(self, job):
        error = None
        media_size = 0
        try:
            self.downloader(job.url, job.folder, job.canceled, job.max_bytes, job.report_bytes)
            if not job.canceled.is_set():
                media = job.folder / "recording.mp4"
                if media.is_file():
                    media_size = media.stat().st_size
        except ImportFailure as exc:
            error = str(exc)
        except Exception:
            LOG.exception("Unexpected VOD import error")
            error = "The import server couldn’t finish the download."
        with self.lock:
            if (job.canceled.is_set() or error is not None) and job.folder.exists():
                job.report_bytes(workspace_size(job.folder))
            if job.canceled.is_set():
                self.store.record_import_update(job.id, "canceled", bytes_size=job.peak_bytes)
                self._remove_locked(job.id)
                return
            if error is None and not media_size:
                error = "The import server couldn’t fetch this VOD."
            if error is None:
                usage = self.store.get_usage(
                    job.owner_id,
                    daily_imports_limit=self.daily_imports_limit,
                    daily_bytes_limit=self.daily_bytes_limit,
                    max_concurrent=self.max_user_concurrent,
                    active_imports=self._active_count_locked(job.owner_id),
                    window_seconds=self.usage_window,
                )
                if usage["daily_bytes_used"] + media_size > self.daily_bytes_limit:
                    limit_gib = self.daily_bytes_limit / GIB
                    error = f"This VOD exceeds your remaining daily download limit ({limit_gib:.1f} GiB)."
            job.state = "failed" if error else "ready"
            job.error = error
            self.store.record_import_update(
                job.id, job.state, bytes_size=max(media_size, job.peak_bytes) if error else media_size, error=error,
            )
            if error and job.folder.exists():
                shutil.rmtree(job.folder)
            self._schedule_expiry_locked(job, self.auto_retention if job.automatic and not error else self.retention)

    def _schedule_expiry_locked(self, job, delay):
        job.expiry = Timer(delay, self._expire, args=(job.id,))
        job.expiry.daemon = True
        job.expiry.start()

    def _remove_locked(self, job_id):
        job = self.jobs.pop(job_id, None)
        if not job:
            return
        if job.expiry:
            job.expiry.cancel()
        if job.stream is not None:
            job.stream.close()
            job.stream = None
        if job.folder.exists():
            shutil.rmtree(job.folder)

    def _expire(self, job_id):
        with self.lock:
            job = self.jobs.get(job_id)
            if not job:
                return
            if job.stream is not None and not job.stream.file.closed:
                self._schedule_expiry_locked(job, self.retention)
                return
            waiting_time = job.delivery_wait_until - time.monotonic()
            if waiting_time > 0:
                self._schedule_expiry_locked(job, waiting_time)
                return
            if job.state == "fetching":
                job.canceled.set()
            else:
                if job.state == "ready":
                    self.store.record_import_update(job.id, "completed")
                self._remove_locked(job_id)

    def cancel(self, job_id, owner_id):
        with self.lock:
            job = self.jobs.get(job_id)
            if not job or job.owner_id != owner_id:
                return False
            if job.shared:
                return True
            if job.state == "fetching":
                job.canceled.set()
                self.store.record_import_update(job.id, "canceled")
            else:
                final_status = "completed" if job.state == "ready" else job.state
                self.store.record_import_update(job.id, final_status)
                self._remove_locked(job_id)
            return True

    def status(self, job_id, owner_id):
        with self.lock:
            job = self.jobs.get(job_id)
            if not job or job.owner_id != owner_id or job.canceled.is_set():
                return None
            status = {"state": job.state, "error": job.error}
            if job.state == "fetching":
                received_bytes = 0
                for name in ("recording.mp4.part", "recording.mp4"):
                    try:
                        received_bytes = max(received_bytes, (job.folder / name).stat().st_size)
                    except FileNotFoundError:
                        pass
                status["received_bytes"] = received_bytes
            return status

    def open_media(self, job_id, owner_id, *, head):
        with self.lock:
            job = self.jobs.get(job_id)
            if not job or job.owner_id != owner_id or job.state != "ready":
                return None
            path = job.folder / "recording.mp4"
            if not path.is_file():
                return None
            stream = None
            if not head:
                if job.stream is not None and not job.stream.file.closed:
                    if job.shared:
                        job.delivery_wait_until = time.monotonic() + self.retention
                else:
                    if len(self.deliveries) >= MAX_ACTIVE_DELIVERIES:
                        job.delivery_wait_until = time.monotonic() + self.retention
                        raise DeliveryBusy
                    stream = job.stream = MediaStream(path.open("rb"))
                    self.deliveries.add(stream)
                    if not job.shared:
                        job.delivery_wait_until = 0
            return stream, job.filename, path.stat().st_size

    def release_delivery(self, stream):
        with self.lock:
            self.deliveries.discard(stream)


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


def create_app(config=None, downloader=None, oauth_client=None, clock=time.time, asr=None,
               channel_discovery=None, chat_replay=fetch_chat_replay, channel_catalog=None):
    app = Flask(__name__)
    app.config.from_mapping(
        MAX_CONTENT_LENGTH=4096,
        VOD_ALLOWED_ORIGINS=os.environ.get("VOD_ALLOWED_ORIGINS", "https://kenycode16.github.io"),
        VOD_WORK_DIR=os.environ.get("VOD_WORK_DIR", "/tmp/clipper-vod"),
        VOD_MAX_BYTES=int(os.environ.get("VOD_MAX_BYTES", 2 * GIB)),
        VOD_TIMEOUT=int(os.environ.get("VOD_TIMEOUT", 3 * 60 * 60)),
        VOD_RETENTION=int(os.environ.get("VOD_RETENTION", 30 * 60)),
        VOD_AUTO_RETENTION=int(os.environ.get("VOD_AUTO_RETENTION", 24 * 60 * 60)),
        VOD_CHANNEL_POLL_INTERVAL=int(os.environ.get("VOD_CHANNEL_POLL_INTERVAL", 180)),
        VOD_MAX_CONCURRENT=int(os.environ.get("VOD_MAX_CONCURRENT", 2)),
        VOD_USER_MAX_CONCURRENT=int(os.environ.get("VOD_USER_MAX_CONCURRENT", 1)),
        VOD_USER_DAILY_IMPORTS=int(os.environ.get("VOD_USER_DAILY_IMPORTS", 5)),
        VOD_USER_DAILY_BYTES=int(os.environ.get("VOD_USER_DAILY_BYTES", 2 * GIB)),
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
    catalog_limiter = RateLimiter(limit=30, window_seconds=60, clock=clock)
    catalog_slot = Lock()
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

    def fetch(url, folder, canceled, max_bytes, report_bytes):
        download_vod(url, folder, canceled, max_bytes=max_bytes, timeout=app.config["VOD_TIMEOUT"], report_bytes=report_bytes)

    if downloader is not None:
        def wrapped_downloader(url, folder, canceled, max_bytes, report_bytes):
            return downloader(url, folder, canceled)
    else:
        wrapped_downloader = fetch

    queue = ImportQueue(
        work_dir,
        wrapped_downloader,
        store,
        retention=app.config["VOD_RETENTION"],
        auto_retention=app.config["VOD_AUTO_RETENTION"],
        max_bytes=app.config["VOD_MAX_BYTES"],
        max_concurrent=app.config["VOD_MAX_CONCURRENT"],
        max_user_concurrent=app.config["VOD_USER_MAX_CONCURRENT"],
        daily_imports_limit=app.config["VOD_USER_DAILY_IMPORTS"],
        daily_bytes_limit=app.config["VOD_USER_DAILY_BYTES"],
        usage_window=app.config["VOD_USAGE_WINDOW"],
    )

    app.extensions["account_store"] = store
    app.extensions["import_queue"] = queue
    watcher = ChannelWatcher(
        store, queue, work_dir, poll_interval=app.config["VOD_CHANNEL_POLL_INTERVAL"],
        discover=channel_discovery or discover_channel,
    )
    app.extensions["channel_watcher"] = watcher
    if app.config["VOD_CHANNEL_POLL_INTERVAL"] > 0 and not app.testing:
        watcher.start()

    public_api_paths = {"/healthz", "/v1/auth/providers", "/v1/auth/exchange"}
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
        if request.path in public_api_paths:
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
            response.headers["Access-Control-Allow-Headers"] = "Authorization, Content-Type"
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
            "usage": queue.usage_for(user["id"]),
        }

    @app.get("/v1/auth/me")
    def auth_me():
        return {
            "user": g.user,
            "usage": queue.usage_for(g.user["id"]),
        }

    @app.post("/v1/auth/logout")
    def auth_logout():
        store.revoke_session(g.auth_token)
        return "", 204

    @app.get("/v1/imports")
    def list_imports():
        return {
            "imports": store.list_user_imports(g.user["id"], automatic_only=request.args.get("automatic") == "1"),
            "usage": queue.usage_for(g.user["id"]),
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
        store.set_vod_done(owner, platform, vod_id, body["done"])
        return {"status": store.vod_states(owner, platform, [vod_id])[vod_id]}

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

    @app.post("/v1/imports")
    def start():
        body = request.get_json(silent=True)
        vod = parse_vod_url(body.get("url")) if isinstance(body, dict) else None
        if not vod:
            return {"error": "Paste a public Twitch or Kick VOD link, not a channel, clip, or live stream."}, 400
        job_id, err = queue.start(g.user["id"], *vod, reuse=body.get("reuse") is True)
        if err:
            message, code = err
            payload = {"error": message}
            if code == 429:
                payload["usage"] = queue.usage_for(g.user["id"])
            return payload, code
        return {"id": job_id, "usage": queue.usage_for(g.user["id"])}, 202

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

    @app.get("/v1/imports/<job_id>")
    def status(job_id):
        return queue.status(job_id, g.user["id"]) or ({"error": "This import expired or was canceled."}, 404)

    @app.delete("/v1/imports/<job_id>")
    def cancel(job_id):
        if not queue.cancel(job_id, g.user["id"]):
            return {"error": "This import expired or was canceled."}, 404
        return "", 204

    @app.get("/v1/imports/<job_id>/video")
    def video(job_id):
        head = request.method == "HEAD"
        try:
            media = queue.open_media(job_id, g.user["id"], head=head)
        except DeliveryBusy:
            return {"code": "delivery_busy", "error": "The import server is busy delivering recordings. Try again shortly."}, 503
        if not media:
            return {"error": "This VOD is not ready or has expired."}, 404
        stream, filename, size = media
        if not head and stream is None:
            return {"code": "recording_busy", "error": "This VOD is already being downloaded."}, 409
        response = Response(stream, mimetype="video/mp4")
        if stream is not None:
            response.call_on_close(lambda: queue.release_delivery(stream))
        response.headers.set("Content-Disposition", "attachment", filename=filename)
        response.content_length = size
        return response

    return app
