import math
import re
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta

from channels import ChannelNotFound, TwitchBaseIE, YoutubeDL, get_json, requests


MAX_ANCHORS = 8
MAX_OFFSET = 48 * 60 * 60
CHAT_LAG = 3
TWITCH_HASH = "b70a3591ff0f4e0313d126c6a1502d79a1c02baebb288227c582044aa76adf6a"
HYPE = re.compile(r"\b(?:lulw?|kekw|pog(?:champ)?|lmao|omg|clip\s+(?:it|that))\b", re.I)
LOOKUP_ERRORS = (ChannelNotFound, requests.RequestsError, KeyError, IndexError, TypeError, ValueError)


def replay_json(session, url, **options):
    return get_json(session, url, timeout=3, **options)


def twitch_window(session, client_id, video_id, start, end):
    options = {"contentOffsetSeconds": start}
    seen = set()
    for _ in range(3):
        result = replay_json(
            session, "https://gql.twitch.tv/gql", method="POST", headers={"Client-ID": client_id},
            json={
                "operationName": "VideoCommentsByOffsetOrCursor",
                "variables": {"videoID": video_id, **options},
                "extensions": {"persistedQuery": {"version": 1, "sha256Hash": TWITCH_HASH}},
            },
        )
        comments = result["data"]["video"]["comments"]
        for edge in comments["edges"]:
            node = edge["node"]
            second = int(node["contentOffsetSeconds"])
            if second >= end:
                return
            if second < start or node["id"] in seen:
                continue
            seen.add(node["id"])
            fragments = node["message"]["fragments"]
            yield second, any(f.get("emote") for f in fragments) or bool(
                HYPE.search("".join(f.get("text", "") for f in fragments))
            )
        if not comments["pageInfo"]["hasNextPage"]:
            return
        options = {"cursor": comments["edges"][-1]["cursor"]}
    raise ValueError("Chat replay page limit reached.")


def kick_metadata(session, channel, video_id):
    data = replay_json(session, f"https://kick.com/api/v2/channels/{channel}", method="GET")
    if data["slug"].lower() != channel:
        raise ChannelNotFound
    channel_id = int(data["id"])
    video = replay_json(
        session, f"https://web.kick.com/api/v1/channels/{channel_id}/videos/{video_id}", method="GET",
    )["data"]
    if video["id"] != video_id or video["status"] != "public" or video["is_live"] is not False:
        raise ChannelNotFound
    return channel_id, datetime.fromisoformat(video["start_time"]), int(video["duration"])


def kick_window(session, metadata, second):
    channel_id, started, duration = metadata
    if second >= duration:
        return
    date = (started + timedelta(seconds=second)).isoformat().replace("+00:00", "Z")
    data = replay_json(
        session, f"https://kick.com/api/v2/channels/{channel_id}/messages",
        method="GET", params={"start_time": date},
    )["data"]
    seen = set()
    for item in data["messages"]:
        offset = math.floor((datetime.fromisoformat(item["created_at"]) - started).total_seconds())
        if second <= offset < min(second + 5, duration) and item["id"] not in seen:
            seen.add(item["id"])
            text = item["content"]
            yield offset, "[emote:" in text or bool(HYPE.search(text))


def chat_spikes(messages, start, end):
    counts = Counter(second for second, _ in messages)
    hype = Counter(second for second, excited in messages if excited)
    peaks = []
    for second in range(start, end - 2):
        nearby = range(second, second + 3)
        baseline = [counts[s] for s in range(max(start, second - 10), min(end, second + 13)) if s not in nearby]
        if len(baseline) < 5:
            continue
        volume = sum(counts[s] for s in nearby)
        if volume < 3:
            continue
        average = sum(baseline) / len(baseline)
        deviation = math.sqrt(sum((count - average) ** 2 for count in baseline) / len(baseline))
        z = (volume / 3 - average) / max(0.5, deviation)
        reaction = sum(hype[s] for s in nearby)
        strength = min(1, max(0, z) / 4 + min(0.3, reaction / max(6, volume) * 0.6))
        if strength >= 0.35:
            peaks.append((strength, second, volume))
    if not peaks:
        return None
    strength, second, volume = max(peaks, key=lambda peak: (peak[0], peak[2]))
    last = second + 2
    while last + 1 < min(end, second + 8) and counts[last + 1] > 0:
        last += 1
    return {
        "time": max(0, second + 1 - CHAT_LAG),
        "end": max(0, last + 1 - CHAT_LAG),
        "strength": round(strength, 3),
        "messages": volume,
    }


def fetch_chat_replay(url, anchors):
    def session():
        return requests.Session(trust_env=False, impersonate="chrome")

    def read(window, *args):
        try:
            with session() as client:
                return list(window(client, *args))
        except LOOKUP_ERRORS:
            return None

    # Five-second aligned windows avoid redundant Kick requests for nearby peaks.
    starts = sorted({max(0, (anchor + CHAT_LAG - 10) // 5 * 5) for anchor in anchors})
    with ThreadPoolExecutor(max_workers=6) as pool:
        if url.startswith("https://www.twitch.tv/"):
            video_id = url.rsplit("/", 1)[-1]
            with YoutubeDL() as ydl:
                client_id = TwitchBaseIE(ydl)._CLIENT_ID
            pending = {start: pool.submit(read, twitch_window, client_id, video_id, start, start + 20) for start in starts}
            windows = [(start, start + 20, future.result()) for start, future in pending.items()]
        else:
            channel, _, video_id = url.split("/")[-3:]
            try:
                with session() as client:
                    metadata = kick_metadata(client, channel, video_id)
            except LOOKUP_ERRORS:
                return {"available": False, "spikes": []}
            duration = metadata[2]
            offsets = {offset for start in starts for offset in range(start, min(start + 20, duration), 5)}
            pending = {offset: pool.submit(read, kick_window, metadata, offset) for offset in offsets}
            pages = {offset: future.result() for offset, future in pending.items()}
            windows = []
            for start in starts:
                end = min(start + 20, duration)
                parts = [pages[offset] for offset in range(start, end, 5)]
                windows.append((start, end, None if None in parts else [msg for part in parts for msg in part]))
    spikes = {}
    for start, end, messages in windows:
        if messages and (spike := chat_spikes(messages, start, end)):
            if spike["strength"] > spikes.get(spike["time"], {}).get("strength", 0):
                spikes[spike["time"]] = spike
    return {"available": any(messages for _, _, messages in windows), "spikes": list(spikes.values())}
