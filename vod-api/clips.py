import http.client
import json
import logging
import math
import os
import re
import shutil
import signal
import subprocess
import sys
import time
import urllib.parse
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass, field
from pathlib import Path
from threading import Event, Lock, Thread, Timer
from uuid import uuid4

from egress import safe_open

LOG = logging.getLogger(__name__)
MAX_CLIP_SECONDS = 30 * 60
MAX_VOD_SECONDS = 72 * 60 * 60
CLIP_HEIGHT = 1080
MAX_PLAYLIST_BYTES = 8 * 1024 ** 2
MIN_FREE_BYTES = 256 * 1024 ** 2
USER_AGENT = "Mozilla/5.0 (compatible; ClipperVOD/1.0)"
YT_DLP_ENV_ALLOWLIST = ("PATH", "HOME", "LANG", "TMPDIR", "SSL_CERT_FILE")
MAP_URI = re.compile(r'URI="([^"]*)"')
MEDIA_SUFFIX = re.compile(r"\.(ts|mp4|m4s|m4v|m4a|aac)$")
DOWNLOAD_CHUNK = 256 * 1024
DOWNLOAD_WORKERS = 4


class ClipFailure(Exception):
    pass


def limit_output_size(command, max_bytes):
    return [
        sys.executable, "-c",
        "import os, resource, sys; limit = int(sys.argv[1]); "
        "resource.setrlimit(resource.RLIMIT_FSIZE, (limit, limit)); "
        "os.execv(sys.argv[2], sys.argv[2:])",
        str(max_bytes), *command,
    ]


def child_env():
    return {key: value for key, value in os.environ.items() if key in YT_DLP_ENV_ALLOWLIST}


def clip_format_args():
    # Muxed HLS renditions only; prefer the native 1080p (60 fps when offered) rendition, never a larger one.
    return ["--format", f"b[height<={CLIP_HEIGHT}]", "--format-sort-force", "--format-sort", f"res:{CLIP_HEIGHT},fps"]


def parse_clip_range(start, end):
    if isinstance(start, bool) or isinstance(end, bool) or not all(isinstance(v, (int, float)) for v in (start, end)):
        return None
    start, end = float(start), float(end)
    if not (math.isfinite(start) and math.isfinite(end)) or start < 0 or end > MAX_VOD_SECONDS:
        return None
    if end - start < 0.25 - 1e-6 or end - start > MAX_CLIP_SECONDS + 1e-6:
        return None
    return start, end


def https_uri(base_url, uri):
    resolved = urllib.parse.urljoin(base_url, uri.strip())
    parts = urllib.parse.urlsplit(resolved)
    if parts.scheme != "https" or not parts.hostname or parts.username or parts.password or re.search(r'[\s"]', resolved):
        raise ClipFailure("The VOD returned an unsupported stream address.")
    return resolved


def window_playlist(text, base_url, start, end):
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    if not lines or lines[0] != "#EXTM3U":
        raise ClipFailure("The VOD returned an unreadable stream playlist.")
    selected = []
    elapsed = 0.0
    duration = None
    current_map = written_map = None
    discontinuity = False
    first = None
    target = 1
    for line in lines[1:]:
        if line.startswith(("#EXT-X-STREAM-INF", "#EXT-X-BYTERANGE")):
            raise ClipFailure("The VOD returned an unsupported stream playlist.")
        if line.startswith("#EXT-X-KEY") and "METHOD=NONE" not in line:
            raise ClipFailure("This VOD's stream is encrypted and can't be clipped.")
        if line.startswith("#EXT-X-MAP:"):
            match = MAP_URI.search(line)
            if not match or "BYTERANGE" in line:
                raise ClipFailure("The VOD returned an unsupported stream playlist.")
            current_map = f'#EXT-X-MAP:URI="{https_uri(base_url, match[1])}"'
        elif line == "#EXT-X-DISCONTINUITY":
            discontinuity = True
        elif line.startswith("#EXTINF:"):
            try:
                duration = float(line[8:].split(",", 1)[0])
            except ValueError:
                duration = None
            if duration is None or not math.isfinite(duration) or not 0 < duration <= 120:
                raise ClipFailure("The VOD returned an unreadable stream playlist.")
        elif not line.startswith("#"):
            if duration is None:
                raise ClipFailure("The VOD returned an unreadable stream playlist.")
            if elapsed + duration > start and elapsed < end:
                if first is None:
                    first = elapsed
                elif discontinuity:
                    selected.append("#EXT-X-DISCONTINUITY")
                if current_map != written_map:
                    selected.append(current_map)
                    written_map = current_map
                selected += [f"#EXTINF:{duration:.6f},", https_uri(base_url, line)]
                target = max(target, math.ceil(duration))
            elapsed += duration
            duration = None
            discontinuity = False
    if first is None or end > elapsed + 0.5:
        raise ClipFailure("This clip is outside the VOD's recorded length.")
    playlist = "\n".join([
        "#EXTM3U", "#EXT-X-VERSION:7", f"#EXT-X-TARGETDURATION:{target}", "#EXT-X-PLAYLIST-TYPE:VOD",
        *selected, "#EXT-X-ENDLIST", "",
    ])
    return playlist, first


def resolve_stream(vod_url, timeout=90):
    command = [
        sys.executable, "-m", "yt_dlp", "--ignore-config", "--no-playlist", "--skip-download", "--no-warnings",
        "--socket-timeout", "20", *clip_format_args(), "--dump-json", "--", vod_url,
    ]
    try:
        result = subprocess.run(command, env=child_env(), capture_output=True, timeout=timeout, check=False)
    except subprocess.TimeoutExpired as exc:
        raise ClipFailure("Twitch or Kick took too long to respond. Try exporting again.") from exc
    try:
        info = json.loads(result.stdout) if result.returncode == 0 else None
    except ValueError:
        info = None
    if not isinstance(info, dict):
        LOG.warning("Clip stream lookup failed (exit status %s)", result.returncode)
        raise ClipFailure("Couldn't find this VOD's full-quality stream. Check that it is public and still available.")
    if info.get("is_live"):
        raise ClipFailure("This broadcast is still live. Export after the VOD finishes.")
    if not str(info.get("protocol", "")).startswith("m3u8") or not isinstance(info.get("url"), str):
        raise ClipFailure("This VOD's stream format isn't supported for clip export.")
    return {"url": https_uri(info["url"], info["url"]), "height": info.get("height"), "fps": info.get("fps")}


def fetch_playlist(url, timeout=20):
    try:
        with safe_open(url, {"User-Agent": USER_AGENT}, timeout) as response:
            body = response.read(MAX_PLAYLIST_BYTES + 1)
            final_url = response.geturl()
    except (OSError, http.client.HTTPException) as exc:
        raise ClipFailure("Couldn't read this VOD's stream playlist. Try exporting again.") from exc
    if len(body) > MAX_PLAYLIST_BYTES:
        raise ClipFailure("This VOD's stream playlist is too large.")
    return body.decode("utf-8", "replace"), https_uri(final_url, final_url)


def download_window(playlist, folder, canceled, *, max_bytes, deadline, report_bytes=None,
                    max_workers=DOWNLOAD_WORKERS):
    """Fetches the window's segments over vetted connections so FFmpeg can run with file access only.

    Returns the playlist rewritten to local file names, or None when canceled."""
    if canceled.is_set():
        return None
    names = {}

    def assign(url):
        if url in names:
            return names[url]
        suffix = MEDIA_SUFFIX.search(urllib.parse.urlsplit(url).path)
        name = f"part{len(names):05d}{suffix[0] if suffix else '.ts'}"
        names[url] = name
        return name

    lines = []
    for line in playlist.splitlines():
        if line.startswith("#EXT-X-MAP:"):
            line = MAP_URI.sub(lambda match: f'URI="{assign(match[1])}"', line)
        elif line and not line.startswith("#"):
            line = assign(line)
        lines.append(line)

    tasks = list(names.items())
    lock = Lock()
    stop = Event()
    total = 0

    def fetch(url, name):
        nonlocal total
        if canceled.is_set() or stop.is_set():
            return
        try:
            with safe_open(url, {"User-Agent": USER_AGENT}, 20) as response, (folder / name).open("wb") as out:
                declared = getattr(response, "headers", {}).get("Content-Length")
                received = 0
                while chunk := response.read(DOWNLOAD_CHUNK):
                    if canceled.is_set() or stop.is_set():
                        return
                    received += len(chunk)
                    with lock:
                        total += len(chunk)
                        current_total = total
                    if current_total > max_bytes or shutil.disk_usage(folder).free < MIN_FREE_BYTES:
                        stop.set()
                        raise ClipFailure("This clip exceeds the available storage limit. Try a shorter clip.")
                    if time.monotonic() >= deadline:
                        stop.set()
                        raise ClipFailure("The VOD server timed out while fetching this clip.")
                    out.write(chunk)
                if canceled.is_set() or stop.is_set():
                    return
                if declared and declared.isdigit() and received != int(declared):
                    raise http.client.IncompleteRead(b"", int(declared) - received)
        except ClipFailure:
            stop.set()
            raise
        except (OSError, http.client.HTTPException) as exc:
            stop.set()
            raise ClipFailure("Couldn't fetch this clip from Twitch or Kick. Try exporting again.") from exc
        if report_bytes is not None:
            with lock:
                report_bytes(total)

    workers = max(1, min(max_workers, len(tasks)))
    if workers == 1:
        for url, name in tasks:
            if canceled.is_set():
                return None
            fetch(url, name)
    else:
        first_error = None
        with ThreadPoolExecutor(max_workers=workers) as pool:
            futures = [pool.submit(fetch, url, name) for url, name in tasks]
            for future in as_completed(futures):
                try:
                    future.result()
                except Exception as exc:
                    if first_error is None:
                        first_error = exc
                    stop.set()
                    for pending in futures:
                        pending.cancel()
        if canceled.is_set():
            return None
        if first_error is not None:
            raise first_error

    if canceled.is_set():
        return None
    return "\n".join(lines) + "\n"


def folder_size(folder):
    total = 0
    for path in folder.iterdir():
        try:
            total += path.stat().st_size
        except FileNotFoundError:
            pass
    return total


def run_limited(command, folder, canceled, *, max_bytes, timeout, report_bytes=None):
    deadline = time.monotonic() + timeout
    with subprocess.Popen(
        limit_output_size(command, max_bytes), cwd=folder, env=child_env(),
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, start_new_session=True,
    ) as process:
        try:
            while True:
                try:
                    _, stderr = process.communicate(timeout=0.5)
                    break
                except subprocess.TimeoutExpired:
                    pass
                used = folder_size(folder)
                if report_bytes is not None:
                    report_bytes(used)
                if canceled.is_set():
                    return None
                if used > max_bytes or shutil.disk_usage(folder).free < MIN_FREE_BYTES:
                    raise ClipFailure("This clip exceeds the available storage limit. Try a shorter clip.")
                if time.monotonic() >= deadline:
                    raise ClipFailure("The VOD server timed out while fetching this clip.")
        finally:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            process.wait()
            if report_bytes is not None:
                report_bytes(folder_size(folder))
    if process.returncode != 0:
        LOG.warning("ffmpeg clip fetch failed (exit status %s): %s", process.returncode,
                    stderr.decode("utf-8", "replace")[-500:])
        raise ClipFailure("Couldn't fetch this clip from Twitch or Kick. Try exporting again.")
    return True


def probe_video(path):
    result = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
         "stream=width,height,avg_frame_rate,start_time", "-of", "json", str(path)],
        env=child_env(), capture_output=True, timeout=30, check=False,
    )
    try:
        stream = json.loads(result.stdout)["streams"][0]
        num, _, den = stream["avg_frame_rate"].partition("/")
        fps = float(num) / float(den or 1)
        return {
            "width": int(stream["width"]),
            "height": int(stream["height"]),
            "fps": round(fps, 3) if math.isfinite(fps) else None,
            "start_time": float(stream.get("start_time") or 0),
        }
    except (KeyError, IndexError, ValueError, ZeroDivisionError):
        raise ClipFailure("The fetched clip has no readable video.") from None


def fetch_clip(vod_url, start, end, folder, canceled, *, max_bytes, timeout, report_bytes=None):
    deadline = time.monotonic() + timeout
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise ClipFailure("The VOD server can't export clips right now.")
    stream = resolve_stream(vod_url)
    if canceled.is_set():
        return None
    text, playlist_url = fetch_playlist(stream["url"])
    playlist, segment_start = window_playlist(text, playlist_url, start, end)
    # Segments get half the scratch budget so the remuxed copy fits beside them.
    local = download_window(playlist, folder, canceled, max_bytes=max_bytes // 2, deadline=deadline,
                            report_bytes=report_bytes)
    if local is None:
        return None
    (folder / "window.m3u8").write_text(local, encoding="utf-8")
    command = [
        ffmpeg, "-nostdin", "-hide_banner", "-loglevel", "error", "-protocol_whitelist", "file",
        "-i", "window.m3u8", "-map", "0:v:0", "-map", "0:a:0?", "-c", "copy",
        "-movflags", "+faststart", "-f", "mp4", "clip.mp4",
    ]
    remaining = max(1, deadline - time.monotonic())
    if not run_limited(command, folder, canceled, max_bytes=max_bytes, timeout=remaining, report_bytes=report_bytes):
        return None
    for path in folder.iterdir():
        if path.name != "clip.mp4":
            path.unlink(missing_ok=True)
    media = folder / "clip.mp4"
    if not media.is_file() or media.stat().st_size == 0:
        raise ClipFailure("Couldn't fetch this clip from Twitch or Kick. Try exporting again.")
    video = probe_video(media)
    # Each HLS segment starts on a keyframe, so the clip begins this far into the fetched window.
    return {
        "offset": round(start - segment_start + video["start_time"], 6),
        "width": video["width"],
        "height": video["height"],
        "fps": video["fps"],
    }


@dataclass
class ClipJob:
    owner_id: str
    url: str
    start: float
    end: float
    folder: Path
    max_bytes: int
    id: str = field(default_factory=lambda: uuid4().hex)
    canceled: Event = field(default_factory=Event)
    state: str = "fetching"
    error: str | None = None
    meta: dict | None = None
    peak_bytes: int = 0
    expiry: Timer | None = None
    stream: object = None

    def report_bytes(self, size):
        self.peak_bytes = max(self.peak_bytes, size)


class ClipQueue:
    def __init__(self, work_dir, fetcher, store, usage_for, *, retention, max_bytes, max_concurrent=2,
                 daily_bytes_limit, stream_factory):
        self.root = work_dir / "clips"
        self.fetcher = fetcher
        self.store = store
        self.usage_for = usage_for
        self.retention = retention
        self.max_bytes = max_bytes
        self.max_concurrent = max_concurrent
        self.daily_bytes_limit = daily_bytes_limit
        self.stream_factory = stream_factory
        self.lock = Lock()
        self.jobs = {}
        if self.root.exists():
            shutil.rmtree(self.root)
        self.root.mkdir(parents=True)

    def start(self, owner_id, url, filename, start, end):
        with self.lock:
            fetching = [job for job in self.jobs.values() if job.state == "fetching"]
            if any(job.owner_id == owner_id for job in fetching):
                return None, ("A clip is already being fetched for your account. Wait for it to finish.", 409)
            if len(fetching) >= self.max_concurrent:
                return None, ("The VOD server is busy fetching other clips. Try again shortly.", 409)
            usage = self.usage_for(owner_id)
            remaining = self.daily_bytes_limit - usage["daily_bytes_used"]
            if remaining <= 0:
                return None, (
                    f"You’ve reached your daily VOD download limit ({self.daily_bytes_limit / 1024 ** 3:.1f} GiB). "
                    "Try again later.", 429,
                )
            reserved = sum(max(0, job.max_bytes - job.peak_bytes) for job in fetching)
            available = shutil.disk_usage(self.root).free - MIN_FREE_BYTES - reserved
            if available <= 0:
                return None, ("The VOD server has no free scratch space. Try again shortly.", 503)
            job = ClipJob(owner_id, url, start, end, None, min(self.max_bytes, remaining * 2, available))
            job.folder = self.root / job.id
            job.folder.mkdir()
            self.store.record_vod_start(job.id, owner_id, url, filename, kind="clip")
            self.jobs[job.id] = job
            Thread(target=self.run, args=(job,), daemon=True).start()
            return job.id, None

    def run(self, job):
        error = meta = None
        size = 0
        try:
            meta = self.fetcher(job.url, job.start, job.end, job.folder, job.canceled, job.max_bytes, job.report_bytes)
            media = job.folder / "clip.mp4"
            if meta and media.is_file():
                size = media.stat().st_size
        except ClipFailure as exc:
            error = str(exc)
        except Exception:
            LOG.exception("Unexpected clip fetch error")
            error = "The VOD server couldn’t fetch this clip."
        with self.lock:
            # Clip bytes are metered when delivered (shared with the stream proxy), not when fetched.
            if job.canceled.is_set():
                self.store.record_vod_update(job.id, "canceled")
                self._remove_locked(job.id)
                return
            if error is None and not size:
                error = "The VOD server couldn’t fetch this clip."
            if error is None and self.usage_for(job.owner_id)["daily_bytes_used"] + size > self.daily_bytes_limit:
                error = "This clip exceeds your remaining daily download limit."
            job.state = "failed" if error else "ready"
            job.error = error
            job.meta = None if error else meta
            self.store.record_vod_update(job.id, job.state, error=error)
            if error:
                shutil.rmtree(job.folder, ignore_errors=True)
            job.expiry = Timer(self.retention, self._expire, args=(job.id,))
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
        shutil.rmtree(job.folder, ignore_errors=True)

    def _expire(self, job_id):
        with self.lock:
            job = self.jobs.get(job_id)
            if not job:
                return
            if job.stream is not None and not job.stream.file.closed:
                job.expiry = Timer(self.retention, self._expire, args=(job_id,))
                job.expiry.daemon = True
                job.expiry.start()
                return
            if job.state == "ready":
                self.store.record_vod_update(job.id, "completed")
            self._remove_locked(job_id)

    def status(self, job_id, owner_id):
        with self.lock:
            job = self.jobs.get(job_id)
            if not job or job.owner_id != owner_id or job.canceled.is_set():
                return None
            status = {"state": job.state, "error": job.error}
            if job.state == "ready":
                status.update(job.meta)
            return status

    def cancel(self, job_id, owner_id):
        with self.lock:
            job = self.jobs.get(job_id)
            if not job or job.owner_id != owner_id:
                return False
            if job.state == "fetching":
                job.canceled.set()
            else:
                if job.state == "ready":
                    self.store.record_vod_update(job.id, "completed")
                self._remove_locked(job_id)
            return True

    def open_media(self, job_id, owner_id):
        with self.lock:
            job = self.jobs.get(job_id)
            if not job or job.owner_id != owner_id or job.state != "ready":
                return None
            path = job.folder / "clip.mp4"
            if not path.is_file():
                return None
            if job.stream is not None and not job.stream.file.closed:
                return False
            job.stream = self.stream_factory(path.open("rb"))
            return job.stream, path.stat().st_size
