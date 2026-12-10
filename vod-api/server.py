import hmac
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

from flask import Flask, Response, request
from werkzeug.wsgi import FileWrapper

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


class ImportFailure(Exception):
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


def download_vod(url, folder, canceled, *, max_bytes, timeout):
    command = [
        sys.executable, "-m", "yt_dlp", "--ignore-config", "--no-playlist",
        "--no-progress", "--socket-timeout", "20", "--abort-on-unavailable-fragments",
        "--match-filters", "!is_live",
        "--format", "b[height<=720][ext=mp4]/b[height<=720]/b[ext=mp4]/b",
        "--remux-video", "mp4", "--output", "recording.%(ext)s", "--", url,
    ]
    deadline = time.monotonic() + timeout
    env = os.environ.copy()
    env.pop("VOD_API_KEY", None)
    with subprocess.Popen(
        limit_output_size(command, max_bytes), cwd=folder, env=env,
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True,
    ) as process:
        try:
            while True:
                if canceled.is_set():
                    return
                result = process.poll()
                used_bytes = workspace_size(folder)
                if used_bytes > max_bytes or (result not in (None, 0) and used_bytes == max_bytes) or (
                    shutil.disk_usage(folder).free < 256 * 1024 ** 2
                ):
                    raise ImportFailure("This VOD exceeds the import server’s available storage.")
                if result is not None:
                    break
                if time.monotonic() >= deadline:
                    raise ImportFailure("The import server timed out while fetching this VOD.")
                canceled.wait(1)
        finally:
            if process.poll() is None:
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
    media = folder / "recording.mp4"
    if result != 0 or not media.is_file() or media.stat().st_size == 0:
        LOG.warning("VOD downloader did not produce an MP4 (exit status %s)", result)
        raise ImportFailure("Couldn’t fetch this VOD. Check that it is public and still available.")


@dataclass
class ImportJob:
    url: str
    filename: str
    id: str = field(default_factory=lambda: uuid4().hex)
    canceled: Event = field(default_factory=Event)
    state: str = "fetching"
    error: str | None = None
    expiry: Timer | None = None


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
    def __init__(self, work_dir, downloader, retention):
        self.folder = work_dir / "active-vod"
        self.downloader = downloader
        self.retention = retention
        self.lock = Lock()
        self.job = None
        self.stream = None
        if self.folder.exists():
            shutil.rmtree(self.folder)

    def start(self, url, filename):
        with self.lock:
            if self.job:
                return None
            self.folder.mkdir(parents=True)
            job = self.job = ImportJob(url, filename)
            Thread(target=self.run, args=(job,), daemon=True).start()
            return job.id

    def run(self, job):
        error = None
        try:
            self.downloader(job.url, self.folder, job.canceled)
        except ImportFailure as exc:
            error = str(exc)
        except Exception:
            LOG.exception("Unexpected VOD import error")
            error = "The import server couldn’t finish the download."
        with self.lock:
            if job.canceled.is_set():
                self.remove()
                return
            job.state = "failed" if error else "ready"
            job.error = error
            if error:
                shutil.rmtree(self.folder)
            job.expiry = Timer(self.retention, self.cancel, args=(job.id,))
            job.expiry.daemon = True
            job.expiry.start()

    def remove(self):
        if self.job.expiry:
            self.job.expiry.cancel()
        if self.stream is not None:
            self.stream.close()
            self.stream = None
        if self.folder.exists():
            shutil.rmtree(self.folder)
        self.job = None

    def cancel(self, job_id):
        with self.lock:
            if self.job and self.job.id == job_id:
                if self.job.state == "fetching":
                    self.job.canceled.set()
                else:
                    self.remove()

    def status(self, job_id):
        with self.lock:
            if not self.job or self.job.id != job_id or self.job.canceled.is_set():
                return None
            return {"state": self.job.state, "error": self.job.error}

    def open_media(self, job_id, *, head):
        with self.lock:
            if not self.job or self.job.id != job_id or self.job.state != "ready":
                return None
            path = self.folder / "recording.mp4"
            stream = None
            if not head and (self.stream is None or self.stream.file.closed):
                stream = self.stream = MediaStream(path.open("rb"))
            return stream, self.job.filename, path.stat().st_size


def create_app(config=None, downloader=None):
    app = Flask(__name__)
    app.config.from_mapping(
        MAX_CONTENT_LENGTH=4096,
        VOD_API_KEY=os.environ.get("VOD_API_KEY", ""),
        VOD_ALLOWED_ORIGINS=os.environ.get("VOD_ALLOWED_ORIGINS", "https://kenycode16.github.io"),
        VOD_WORK_DIR=os.environ.get("VOD_WORK_DIR", "/tmp/clipper-vod"),
        VOD_MAX_BYTES=int(os.environ.get("VOD_MAX_BYTES", 24 * GIB)),
        VOD_TIMEOUT=int(os.environ.get("VOD_TIMEOUT", 3 * 60 * 60)),
        VOD_RETENTION=int(os.environ.get("VOD_RETENTION", 30 * 60)),
    )
    if config:
        app.config.update(config)
    key = app.config["VOD_API_KEY"].encode()
    origins = {origin.strip() for origin in app.config["VOD_ALLOWED_ORIGINS"].split(",")}
    if not key:
        raise RuntimeError("Set VOD_API_KEY before starting the VOD import server.")

    def fetch(url, folder, canceled):
        download_vod(url, folder, canceled, max_bytes=app.config["VOD_MAX_BYTES"], timeout=app.config["VOD_TIMEOUT"])

    queue = ImportQueue(Path(app.config["VOD_WORK_DIR"]), downloader or fetch, app.config["VOD_RETENTION"])

    @app.before_request
    def authorize():
        if request.path == "/healthz":
            return None
        origin = request.headers.get("Origin")
        if origin and origin not in origins:
            return {"error": "This site is not allowed to use the import server."}, 403
        if request.method == "OPTIONS":
            return "", 204
        if not hmac.compare_digest(request.headers.get("Authorization", "").encode(), b"Bearer " + key):
            return {"error": "The import server access key is missing or incorrect."}, 401
        return None

    @app.after_request
    def cors(response):
        origin = request.headers.get("Origin")
        response.vary.add("Origin")
        response.headers["Cache-Control"] = "no-store"
        if origin in origins:
            response.headers["Access-Control-Allow-Origin"] = origin
            response.headers["Access-Control-Allow-Headers"] = "Authorization, Content-Type"
            response.headers["Access-Control-Allow-Methods"] = "GET, POST, DELETE, OPTIONS"
        return response

    @app.get("/healthz")
    def health():
        return {"ok": True}

    @app.post("/v1/imports")
    def start():
        body = request.get_json(silent=True)
        vod = parse_vod_url(body.get("url")) if isinstance(body, dict) else None
        if not vod:
            return {"error": "Paste a public Twitch or Kick VOD link, not a channel, clip, or live stream."}, 400
        job_id = queue.start(*vod)
        if not job_id:
            return {"error": "The import server is busy. Try again after the current VOD finishes."}, 409
        return {"id": job_id}, 202

    @app.get("/v1/imports/<job_id>")
    def status(job_id):
        return queue.status(job_id) or ({"error": "This import expired or was canceled."}, 404)

    @app.delete("/v1/imports/<job_id>")
    def cancel(job_id):
        queue.cancel(job_id)
        return "", 204

    @app.get("/v1/imports/<job_id>/video")
    def video(job_id):
        head = request.method == "HEAD"
        media = queue.open_media(job_id, head=head)
        if not media:
            return {"error": "This VOD is not ready or has expired."}, 404
        stream, filename, size = media
        if not head and stream is None:
            return {"error": "This VOD is already being downloaded."}, 409
        response = Response(stream, mimetype="video/mp4")
        response.headers.set("Content-Disposition", "attachment", filename=filename)
        response.content_length = size
        return response

    return app
