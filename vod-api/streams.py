import base64
import hashlib
import hmac
import ipaddress
import json
import logging
import math
import os
import re
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from threading import BoundedSemaphore

from clips import MAP_URI, MAX_PLAYLIST_BYTES, MAX_VOD_SECONDS, USER_AGENT, ClipFailure, child_env, https_uri

LOG = logging.getLogger(__name__)
PREVIEW_HEIGHT = 480
TOKEN_TTL = 12 * 60 * 60
MAX_SEGMENT_BYTES = 64 * 1024 ** 2
CHUNK_BYTES = 64 * 1024
PROXY_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}")
BYTE_RANGE = re.compile(r"bytes=[0-9]{0,15}-[0-9]{0,15}")
MEDIA_TYPES = {"video/mp4", "video/mp2t", "audio/mp4", "audio/aac", "audio/mpeg", "application/octet-stream"}
PLAYLIST_TYPE = "application/vnd.apple.mpegurl"


class StreamFailure(Exception):
    pass


def _rank(fmt):
    return fmt["height"], fmt.get("fps") or 0, fmt.get("tbr") or 0


def pick_renditions(info):
    """Preview: the best rendition at or under 480p (else the smallest). Scan: audio-only, else the smallest video."""
    formats = [
        fmt for fmt in info.get("formats") or ()
        if isinstance(fmt, dict) and str(fmt.get("protocol", "")).startswith("m3u8") and isinstance(fmt.get("url"), str)
    ]
    video = [
        fmt for fmt in formats
        if fmt.get("vcodec") not in (None, "none") and isinstance(fmt.get("height"), int) and fmt["height"] > 0
    ]
    if not video:
        raise StreamFailure("This VOD has no playable stream.")
    small = [fmt for fmt in video if fmt["height"] <= PREVIEW_HEIGHT]
    preview = max(small, key=_rank) if small else min(video, key=_rank)
    audio = [fmt for fmt in formats if fmt.get("vcodec") == "none" and fmt.get("acodec") not in (None, "none")]
    scan = min(audio, key=lambda fmt: fmt.get("tbr") or 0) if audio else min(video, key=_rank)
    return preview, scan


def resolve_vod(vod_url, timeout=90):
    command = [
        sys.executable, "-m", "yt_dlp", "--ignore-config", "--no-playlist", "--skip-download", "--no-warnings",
        "--socket-timeout", "20", "--dump-single-json", "--", vod_url,
    ]
    try:
        result = subprocess.run(command, env=child_env(), capture_output=True, timeout=timeout, check=False)
    except subprocess.TimeoutExpired as exc:
        raise StreamFailure("Twitch or Kick took too long to respond. Try again.") from exc
    try:
        info = json.loads(result.stdout) if result.returncode == 0 else None
    except ValueError:
        info = None
    if not isinstance(info, dict):
        LOG.warning("VOD stream lookup failed (exit status %s)", result.returncode)
        raise StreamFailure("Couldn't open this VOD. Check that it's public and still available.")
    if info.get("is_live"):
        raise StreamFailure("This broadcast is still live. Open it once the VOD is available.")
    duration = info.get("duration")
    if not isinstance(duration, (int, float)) or not math.isfinite(duration) or not 0 < duration <= MAX_VOD_SECONDS:
        raise StreamFailure("Couldn't read this VOD's length.")
    preview, scan = pick_renditions(info)
    for fmt in (preview, scan):
        try:
            https_uri(fmt["url"], fmt["url"])
        except ClipFailure as exc:
            raise StreamFailure(str(exc)) from None
    title = info.get("title") if isinstance(info.get("title"), str) else ""
    return {"title": title[:300], "duration": float(duration), "preview": preview, "scan": scan}


def _b64(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def _unb64(text):
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def load_signing_key(work_dir):
    path = work_dir / "stream-signing.key"
    try:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        key = path.read_bytes()
        if len(key) >= 32:
            return key
        path.unlink()
        return load_signing_key(work_dir)
    with os.fdopen(fd, "wb") as file:
        key = os.urandom(32)
        file.write(key)
    return key


class UrlSigner:
    """Stateless proxy grants: an HMAC over an upstream URL prefix, its owner and the usage row it is billed to."""

    def __init__(self, key, clock=time.time):
        self.key = key
        self.clock = clock

    def _mac(self, body):
        return _b64(hmac.new(self.key, body.encode(), hashlib.sha256).digest()[:18])

    def sign(self, base, owner_id, usage_id, ttl=TOKEN_TTL):
        body = _b64(json.dumps([base, owner_id, usage_id, int(self.clock() + ttl)], separators=(",", ":")).encode())
        return f"{body}.{self._mac(body)}"

    def verify(self, token):
        body, _, mac = token.partition(".")
        if not body or not hmac.compare_digest(mac, self._mac(body)):
            return None
        try:
            base, owner_id, usage_id, expires = json.loads(_unb64(body))
        except (ValueError, TypeError):
            return None
        if expires < self.clock():
            return None
        return {"base": base, "owner_id": owner_id, "usage_id": usage_id}


def upstream_url(base, name):
    return base + name if base.endswith("/") else base


def proxy_path(signer, url, owner_id, usage_id, tokens):
    """Returns `<token>/<name>`: a directory grant shared by sibling segments, or an exact-URL grant."""
    parts = urllib.parse.urlsplit(url)
    directory, _, name = parts.path.rpartition("/")
    if parts.query or parts.fragment or not PROXY_NAME.fullmatch(name):
        base, name = url, "media.m3u8" if parts.path.endswith(".m3u8") else "media"
    else:
        base = urllib.parse.urlunsplit((parts.scheme, parts.netloc, directory + "/", "", ""))
    if base not in tokens:
        tokens[base] = signer.sign(base, owner_id, usage_id)
    return f"{tokens[base]}/{name}"


def rewrite_playlist(text, playlist_url, to_proxy):
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    if not lines or lines[0] != "#EXTM3U":
        raise StreamFailure("The VOD returned an unreadable stream playlist.")
    output = []
    try:
        for line in lines:
            if line.startswith(("#EXT-X-STREAM-INF", "#EXT-X-I-FRAME-STREAM-INF", "#EXT-X-MEDIA:")):
                raise StreamFailure("The VOD returned an unsupported stream playlist.")
            if line.startswith(("#EXT-X-KEY", "#EXT-X-SESSION-KEY")):
                if "METHOD=NONE" not in line:
                    raise StreamFailure("This VOD's stream is encrypted and can't be played.")
            elif line.startswith("#EXT-X-MAP:"):
                line = MAP_URI.sub(lambda match: f'URI="{to_proxy(https_uri(playlist_url, match[1]))}"', line)
            elif line.startswith("#"):
                if 'URI="' in line:
                    raise StreamFailure("The VOD returned an unsupported stream playlist.")
            else:
                line = to_proxy(https_uri(playlist_url, line))
            output.append(line)
    except ClipFailure as exc:
        raise StreamFailure(str(exc)) from None
    return "\n".join(output) + "\n"


def require_public_host(hostname):
    try:
        addresses = {info[4][0] for info in socket.getaddrinfo(hostname, 443, type=socket.SOCK_STREAM)}
    except OSError as exc:
        raise StreamFailure("Couldn't reach the VOD host.") from exc
    for address in addresses:
        ip = ipaddress.ip_address(address.split("%", 1)[0])
        if getattr(ip, "ipv4_mapped", None):
            ip = ip.ipv4_mapped
        if not ip.is_global:
            raise StreamFailure("The VOD host is not reachable from this server.")


class HttpsOnlyRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        parts = urllib.parse.urlsplit(newurl)
        if parts.scheme != "https" or not parts.hostname:
            raise urllib.error.HTTPError(newurl, code, "Refusing a non-HTTPS redirect", headers, fp)
        require_public_host(parts.hostname)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


_OPENER = urllib.request.build_opener(HttpsOnlyRedirects)


def open_upstream(url, byte_range=None, timeout=20):
    parts = urllib.parse.urlsplit(url)
    if parts.scheme != "https" or not parts.hostname or parts.username or parts.password:
        raise StreamFailure("The VOD returned an unsupported stream address.")
    require_public_host(parts.hostname)
    headers = {"User-Agent": USER_AGENT}
    if byte_range:
        headers["Range"] = byte_range
    return _OPENER.open(urllib.request.Request(url, headers=headers), timeout=timeout)


class UpstreamBody:
    """Relays an upstream body in chunks; `close` runs exactly once even if the client never reads."""

    def __init__(self, upstream, on_close, limit=MAX_SEGMENT_BYTES):
        self.upstream = upstream
        self.on_close = on_close
        self.limit = limit
        self.sent = 0
        self.closed = False

    def __iter__(self):
        return self

    def __next__(self):
        if self.closed or self.sent >= self.limit:
            raise StopIteration
        try:
            chunk = self.upstream.read(min(CHUNK_BYTES, self.limit - self.sent))
        except OSError:
            chunk = b""
        if not chunk:
            raise StopIteration
        self.sent += len(chunk)
        return chunk

    def close(self):
        if self.closed:
            return
        self.closed = True
        try:
            self.upstream.close()
        finally:
            self.on_close(self.sent)


class DeliveryGate:
    def __init__(self, limit):
        self.slots = BoundedSemaphore(limit)

    def acquire(self):
        return self.slots.acquire(blocking=False)

    def release(self):
        self.slots.release()


def media_type(upstream):
    content_type = upstream.headers.get_content_type().lower()
    return content_type if content_type in MEDIA_TYPES else "application/octet-stream"


def is_playlist(upstream, name):
    return name.endswith(".m3u8") or "mpegurl" in upstream.headers.get_content_type().lower()


def read_playlist(upstream):
    body = upstream.read(MAX_PLAYLIST_BYTES + 1)
    if len(body) > MAX_PLAYLIST_BYTES:
        raise StreamFailure("This VOD's stream playlist is too large.")
    return body.decode("utf-8", "replace")
