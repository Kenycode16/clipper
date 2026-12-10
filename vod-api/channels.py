import json
import logging
import re
from contextlib import closing
from dataclasses import dataclass
from datetime import datetime, timezone
from fcntl import LOCK_EX, LOCK_NB, flock
from threading import Event, Lock, Thread

from curl_cffi import requests
from yt_dlp import YoutubeDL
from yt_dlp.extractor.twitch import TwitchBaseIE

LOG = logging.getLogger(__name__)
PLATFORMS = {"twitch.tv": "twitch", "kick.com": "kick"}
HANDLE = r"[a-z0-9_-]{1,64}"
CHANNEL = re.compile(
    rf"(?:https?://)?(?:www\.)?(twitch\.tv|kick\.com)/({HANDLE})/?(?:[?#][^\s]*)?",
    re.ASCII | re.IGNORECASE,
)
TWITCH_ID = re.compile(r"[0-9]{1,20}")
KICK_ID = re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}")
MAX_RESPONSE_BYTES = 2 * 1024 * 1024
CATALOG_PAGE_SIZE = 12


def parse_channel(value, platform=None):
    if not isinstance(value, str):
        return None
    value = value.strip().lower()
    match = CHANNEL.fullmatch(value)
    if match:
        platform, value = PLATFORMS[match[1]], match[2]
    if platform in PLATFORMS.values() and re.fullmatch(HANDLE, value, re.ASCII):
        if platform != "twitch" or "-" not in value:
            return platform, value
    return None


@dataclass(frozen=True)
class Archive:
    id: str
    broadcast: str | None
    started_at: int
    title: str
    url: str
    duration: int = 0
    thumbnail: str | None = None


@dataclass(frozen=True)
class Snapshot:
    live_broadcast: str | None
    archives: list[Archive]
    next_cursor: str | None = None


class ChannelNotFound(Exception):
    pass


def timestamp(value):
    dt = datetime.fromisoformat(value)
    return int((dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)).timestamp())


def get_json(session, url, *, timeout=12, **options):
    with closing(session.request(url=url, allow_redirects=False, timeout=timeout, stream=True, **options)) as response:
        if response.status_code == 404:
            raise ChannelNotFound
        if not 200 <= response.status_code < 300:
            raise ValueError("Channel lookup failed.")
        body = bytearray()
        for chunk in response.iter_content():
            body.extend(chunk)
            if len(body) > MAX_RESPONSE_BYTES:
                raise ValueError("Channel response was too large.")
        return json.loads(body)


def twitch_snapshot(session, handle, *, catalog=False, cursor=None):
    videos = {"channelOwnerLogin": handle, "broadcastType": None if catalog else "ARCHIVE",
              "videoSort": "TIME", "limit": CATALOG_PAGE_SIZE if catalog else 30}
    if cursor:
        videos["cursor"] = cursor
    with YoutubeDL() as ydl:
        twitch = TwitchBaseIE(ydl)
        queries = [
            ("StreamMetadata", {"channelLogin": handle, "includeIsDJ": True}),
            ("FilterableVideoTower_Videos", videos),
        ]
        body = [{
            "operationName": name, "variables": variables,
            "extensions": {"persistedQuery": {"version": 1, "sha256Hash": twitch._OPERATION_HASHES[name]}},
        } for name, variables in queries]
        results = get_json(
            session, "https://gql.twitch.tv/gql", method="POST", json=body, headers={"Client-ID": twitch._CLIENT_ID},
        )
    stream_result, archive_result = results
    stream_user = stream_result["data"]["user"]
    archive_user = archive_result["data"]["user"]
    if stream_user is None and not stream_result.get("errors"):
        raise ChannelNotFound
    if not stream_user or not archive_user or stream_user["id"] != archive_user["id"]:
        raise ValueError("Inconsistent Twitch response.")
    stream = stream_user["stream"]
    live = stream["id"] if stream else None
    archives = []
    listing = archive_user["videos"]
    edges = listing["edges"]
    for edge in edges:
        node = edge["node"]
        vod_id = node["id"]
        broadcast = (node.get("broadcastIdentifier") or {}).get("id")
        thumbnail = node.get("previewThumbnailURL") or ""
        if (not TWITCH_ID.fullmatch(vod_id) or (live and broadcast == live)
                or (not catalog and (not broadcast or not thumbnail))
                or "/404_processing_" in thumbnail or not node.get("lengthSeconds")
                or node.get("resourceRestriction") or (node.get("self") or {}).get("isRestricted")):
            continue
        archives.append(Archive(vod_id, broadcast, timestamp(node["publishedAt"]),
                                node.get("title") or "", f"https://www.twitch.tv/videos/{vod_id}",
                                node["lengthSeconds"], thumbnail or None))
    next_cursor = edges[-1].get("cursor") if catalog and edges and listing["pageInfo"]["hasNextPage"] else None
    return Snapshot(live, archives, next_cursor if next_cursor != cursor else None)


def kick_snapshot(session, handle, *, catalog=False, cursor=None):
    base = f"https://kick.com/api/v2/channels/{handle}"
    channel = get_json(session, base, method="GET")
    if channel["slug"].lower() != handle:
        raise ChannelNotFound
    stream = channel["livestream"]
    live = str(timestamp(stream["start_time"])) if stream and stream["is_live"] else None
    creator_id = int(channel["id"])
    archives = []
    url = f"https://web.kick.com/api/v1/channels/{creator_id}/videos"
    for entry in get_json(session, url, method="GET")["data"]:
        vod_id = entry["id"].lower()
        if (not KICK_ID.fullmatch(vod_id) or entry.get("is_live") is not False
                or not entry.get("duration") or entry.get("status") != "public"):
            continue
        started_at = timestamp(entry["start_time"])
        if str(started_at) == live:
            continue
        archives.append(Archive(vod_id, str(started_at), started_at,
                                entry.get("title") or "", f"https://kick.com/{handle}/videos/{vod_id}",
                                entry["duration"], (entry.get("thumbnail") or {}).get("src")))
    if catalog:
        offset = int(cursor or "0")
        end = offset + CATALOG_PAGE_SIZE
        return Snapshot(live, archives[offset:end], str(end) if end < len(archives) else None)
    return Snapshot(live, archives)


def discover_channel(platform, handle, *, catalog=False, cursor=None):
    if parse_channel(handle, platform) != (platform, handle):
        raise ValueError("Invalid channel.")
    snapshot = twitch_snapshot if platform == "twitch" else kick_snapshot
    with requests.Session(trust_env=False, impersonate="chrome") as session:
        return snapshot(session, handle, catalog=catalog, cursor=cursor)


class ChannelWatcher:
    def __init__(self, store, queue, work_dir, *, poll_interval, discover=discover_channel):
        self.store = store
        self.queue = queue
        self.lock_path = work_dir / "channel-watcher.lock"
        self.poll_interval = poll_interval
        self.discover = discover
        self.lock = Lock()
        self.wake = Event()

    def start(self):
        Thread(target=self.run, name="channel-watcher", daemon=True).start()

    def run(self):
        with self.lock_path.open("a") as leader:
            while True:
                try:
                    flock(leader, LOCK_EX | LOCK_NB)
                    break
                except BlockingIOError:
                    self.wake.wait(5)
                    self.wake.clear()
            while True:
                try:
                    self.tick()
                except Exception:
                    LOG.exception("Channel watcher iteration failed")
                self.wake.wait(5)
                self.wake.clear()

    def unlink(self, owner_id, channel_id):
        with self.lock:
            return self.store.unlink_channel(owner_id, channel_id)

    def tick(self):
        snapshots = {}
        for channel in self.store.due_channels(self.poll_interval):
            key = channel["platform"], channel["handle"]
            if key not in snapshots:
                try:
                    snapshots[key] = self.discover(*key), None
                except ChannelNotFound:
                    snapshots[key] = None, "Channel not found. Check the username or channel URL."
                except Exception:
                    LOG.warning("Could not check %s channel %s", *key)
                    snapshots[key] = None, "Couldn’t check this channel. Clipper will try again."
            snapshot, error = snapshots[key]
            self.store.record_channel_check(channel["id"], snapshot, error)
        for archive in self.store.pending_archives():
            with self.lock:
                if not self.store.archive_pending(archive["id"]):
                    continue
                filename = f"{archive['platform']}-{archive['vod_id']}.mp4"
                _, error = self.queue.start(
                    archive["user_id"], archive["vod_url"], filename, archive_id=archive["id"],
                )
                if error and error[1] != 409:
                    self.store.fail_archive(archive["id"], error[0])
