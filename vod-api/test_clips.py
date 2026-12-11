import io
import sqlite3
import tempfile
import time
import unittest
from pathlib import Path
from threading import Barrier, Event, Lock
from unittest.mock import patch

from yt_dlp import YoutubeDL, parse_options

import clips
from clips import ClipFailure, clip_format_args, parse_clip_range, window_playlist
from server import create_app
from test_server import KICK_ID, ORIGIN, TWITCH_URL, FakeGoogleOAuth

TWITCH_PLAYLIST = """#EXTM3U
#EXT-X-VERSION:6
#EXT-X-TARGETDURATION:10
#EXT-X-MAP:URI="init-0.mp4"
#EXTINF:10.000,
0.mp4
#EXTINF:10.000,
1.mp4
#EXTINF:10.000,
2.mp4
#EXTINF:10.000,
3.mp4
#EXTINF:4.500,
4.mp4
#EXT-X-ENDLIST
"""

KICK_PLAYLIST = """#EXTM3U
#EXT-X-TARGETDURATION:13
#EXTINF:12.5,
https://stream.kick.com/a/1080p60/0.ts
#EXT-X-DISCONTINUITY
#EXTINF:12.5,
https://stream.kick.com/a/1080p60/1.ts
#EXTINF:12.5,
https://stream.kick.com/a/1080p60/2.ts
"""


class WindowPlaylistTests(unittest.TestCase):
    def test_twitch_window_keeps_init_map_and_resolves_relative_segments(self):
        playlist, first = window_playlist(TWITCH_PLAYLIST, "https://vod.twitch.tv/abc/chunked/index-dvr.m3u8", 12.5, 27)
        self.assertEqual(first, 10)
        lines = playlist.splitlines()
        self.assertEqual(lines[:4], ["#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-TARGETDURATION:10", "#EXT-X-PLAYLIST-TYPE:VOD"])
        self.assertIn('#EXT-X-MAP:URI="https://vod.twitch.tv/abc/chunked/init-0.mp4"', lines)
        segments = [line for line in lines if not line.startswith("#")]
        self.assertEqual(segments, [
            "https://vod.twitch.tv/abc/chunked/1.mp4", "https://vod.twitch.tv/abc/chunked/2.mp4",
        ])
        self.assertEqual(lines[-1], "#EXT-X-ENDLIST")

    def test_kick_window_keeps_absolute_segments_and_inner_discontinuity(self):
        playlist, first = window_playlist(KICK_PLAYLIST, "https://stream.kick.com/a/1080p60/playlist.m3u8", 5, 20)
        self.assertEqual(first, 0)
        self.assertNotIn("#EXT-X-MAP", playlist)
        self.assertEqual(playlist.count("#EXT-X-DISCONTINUITY"), 1)
        self.assertEqual([line for line in playlist.splitlines() if not line.startswith("#")], [
            "https://stream.kick.com/a/1080p60/0.ts", "https://stream.kick.com/a/1080p60/1.ts",
        ])

    def test_window_rejects_out_of_range_unsafe_and_encrypted_playlists(self):
        base = "https://vod.example/index.m3u8"
        for text, start, end in (
            (TWITCH_PLAYLIST, 50, 60),
            ("#EXTM3U\n#EXTINF:10,\nhttp://insecure.example/0.ts\n", 0, 5),
            ("#EXTM3U\n#EXTINF:10,\nfile:///etc/passwd\n", 0, 5),
            ('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k"\n#EXTINF:10,\n0.ts\n', 0, 5),
            ("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nvariant.m3u8\n", 0, 5),
            ("not a playlist", 0, 5),
        ):
            with self.subTest(text=text[:40]), self.assertRaises(ClipFailure):
                window_playlist(text, base, start, end)

    def test_clip_range_validation(self):
        self.assertEqual(parse_clip_range(1, 31.5), (1.0, 31.5))
        self.assertEqual(parse_clip_range(0.10, 0.35), (0.10, 0.35))
        self.assertEqual(parse_clip_range(0, 1800), (0.0, 1800.0))
        for start, end in ((5, 5), (-1, 3), (0, 1801), ("1", 3), (True, 3), (0, float("nan")), (0, None)):
            with self.subTest(start=start, end=end):
                self.assertIsNone(parse_clip_range(start, end))

    def test_clip_format_prefers_native_1080p60_without_exceeding_it(self):
        formats = [{
            "format_id": fmt, "url": f"https://example.com/{fmt}.m3u8", "protocol": "m3u8_native",
            "height": height, "fps": fps, "ext": "mp4", "vcodec": "avc1", "acodec": "mp4a",
        } for fmt, height, fps in (
            ("480p", 480, 30), ("720p60", 720, 60), ("1080p30", 1080, 30), ("1080p60", 1080, 60), ("1440p60", 1440, 60),
        )]
        options = parse_options(["--ignore-config", "--skip-download", "--quiet", *clip_format_args()]).ydl_opts
        with YoutubeDL(options) as ydl:
            result = ydl.process_video_result({"id": "vod", "title": "VOD", "formats": formats, "is_live": False})
        self.assertEqual(result["format_id"], "1080p60")

    def test_clip_format_never_selects_above_1080p(self):
        formats = [{
            "format_id": "1440p60", "url": "https://example.com/1440p60.m3u8", "protocol": "m3u8_native",
            "height": 1440, "fps": 60, "ext": "mp4", "vcodec": "avc1", "acodec": "mp4a",
        }]
        options = parse_options(["--ignore-config", "--skip-download", "--quiet", *clip_format_args()]).ydl_opts
        with YoutubeDL(options) as ydl, self.assertRaises(Exception):
            ydl.process_video_result({"id": "vod", "title": "VOD", "formats": formats, "is_live": False})


class ClipFetchTests(unittest.TestCase):
    def test_fetch_clip_downloads_vetted_segments_then_runs_ffmpeg_offline(self):
        seen = {}
        opened = []

        def fake_open(url, headers=None, timeout=20):
            opened.append(url)
            return io.BytesIO(url.encode())

        def fake_run(command, folder, canceled, **kwargs):
            self.assertEqual(command[command.index("-c") + 1], "copy")
            self.assertEqual(command[command.index("-protocol_whitelist") + 1], "file")
            seen["playlist"] = (folder / "window.m3u8").read_text()
            seen["files"] = sorted(path.name for path in folder.iterdir())
            (folder / "clip.mp4").write_bytes(b"video")
            return True

        with tempfile.TemporaryDirectory() as work, \
                patch.object(clips, "resolve_stream", return_value={"url": "https://vod.twitch.tv/x/index.m3u8"}), \
                patch.object(clips, "fetch_playlist", return_value=(TWITCH_PLAYLIST, "https://vod.twitch.tv/x/index.m3u8")), \
                patch.object(clips, "safe_open", side_effect=fake_open), \
                patch.object(clips, "run_limited", side_effect=fake_run), \
                patch.object(clips, "probe_video", return_value={"width": 1920, "height": 1080, "fps": 60.0, "start_time": 0.0167}):
            meta = clips.fetch_clip(TWITCH_URL, 12.5, 27, Path(work), Event(), max_bytes=1 << 20, timeout=5)
            left = sorted(path.name for path in Path(work).iterdir())
        self.assertEqual(meta, {"offset": 2.5167, "width": 1920, "height": 1080, "fps": 60.0})
        self.assertIn("https://vod.twitch.tv/x/1.mp4", opened)
        self.assertNotIn("https://", seen["playlist"])
        self.assertIn('#EXT-X-MAP:URI="part00000.mp4"', seen["playlist"])
        self.assertIn("window.m3u8", seen["files"])
        self.assertEqual(left, ["clip.mp4"])

    def test_short_segment_reads_fail_the_export(self):
        playlist = "#EXTM3U\n#EXTINF:10,\nhttps://vod.twitch.tv/x/0.ts\n"

        def short(*args, **kwargs):
            response = io.BytesIO(b"x" * 1000)
            response.headers = {"Content-Length": "2000"}
            return response

        with tempfile.TemporaryDirectory() as work, patch.object(clips, "safe_open", side_effect=short), \
                self.assertRaises(ClipFailure):
            clips.download_window(playlist, Path(work), Event(), max_bytes=1 << 20, deadline=time.monotonic() + 5)

    def test_segments_get_half_the_scratch_budget(self):
        seen = {}

        def fake_download(playlist, folder, canceled, **kwargs):
            seen["download"] = kwargs["max_bytes"]
            return playlist

        def fake_run(command, folder, canceled, **kwargs):
            seen["remux"] = kwargs["max_bytes"]
            (folder / "clip.mp4").write_bytes(b"video")
            return True

        with tempfile.TemporaryDirectory() as work, \
                patch.object(clips, "resolve_stream", return_value={"url": "https://vod.twitch.tv/x/index.m3u8"}), \
                patch.object(clips, "fetch_playlist", return_value=(TWITCH_PLAYLIST, "https://vod.twitch.tv/x/index.m3u8")), \
                patch.object(clips, "download_window", side_effect=fake_download), \
                patch.object(clips, "run_limited", side_effect=fake_run), \
                patch.object(clips, "probe_video", return_value={"width": 1920, "height": 1080, "fps": 60.0, "start_time": 0}):
            clips.fetch_clip(TWITCH_URL, 12.5, 27, Path(work), Event(), max_bytes=1000, timeout=5)
        self.assertEqual(seen, {"download": 500, "remux": 1000})

    def test_segment_downloads_respect_the_storage_cap_and_cancel(self):
        playlist = "#EXTM3U\n#EXTINF:10,\nhttps://vod.twitch.tv/x/0.ts\n#EXTINF:10,\nhttps://vod.twitch.tv/x/1.ts\n"
        with tempfile.TemporaryDirectory() as work, \
                patch.object(clips, "safe_open", side_effect=lambda *a, **k: io.BytesIO(b"x" * 1000)):
            with self.assertRaises(ClipFailure):
                clips.download_window(playlist, Path(work), Event(), max_bytes=1500, deadline=time.monotonic() + 5)
            canceled = Event()
            canceled.set()
            self.assertIsNone(clips.download_window(playlist, Path(work), canceled, max_bytes=1 << 20,
                                                    deadline=time.monotonic() + 5))

    def test_download_window_fetches_segments_concurrently_and_deduplicates(self):
        playlist = (
            '#EXTM3U\n#EXT-X-MAP:URI="https://vod.twitch.tv/x/init.mp4"\n'
            "#EXTINF:2,\nhttps://vod.twitch.tv/x/0.mp4\n"
            "#EXTINF:2,\nhttps://vod.twitch.tv/x/1.mp4\n"
            '#EXT-X-MAP:URI="https://vod.twitch.tv/x/init.mp4"\n'
            "#EXTINF:2,\nhttps://vod.twitch.tv/x/2.mp4\n"
        )
        barrier = Barrier(4, timeout=2)
        lock = Lock()
        opened = []
        active = 0
        peak = 0

        def fake_open(url, headers=None, timeout=20):
            nonlocal active, peak
            with lock:
                opened.append(url)
                active += 1
                peak = max(peak, active)
            try:
                barrier.wait()
            finally:
                with lock:
                    active -= 1
            return io.BytesIO(url.encode())

        with tempfile.TemporaryDirectory() as work, patch.object(clips, "safe_open", side_effect=fake_open):
            local = clips.download_window(playlist, Path(work), Event(), max_bytes=1 << 20,
                                          deadline=time.monotonic() + 5)
            files = {p.name: p.read_bytes() for p in Path(work).iterdir()}
        self.assertEqual(peak, 4)
        self.assertEqual(len(opened), 4)
        self.assertEqual(local.splitlines(), [
            "#EXTM3U",
            '#EXT-X-MAP:URI="part00000.mp4"',
            "#EXTINF:2,", "part00001.mp4",
            "#EXTINF:2,", "part00002.mp4",
            '#EXT-X-MAP:URI="part00000.mp4"',
            "#EXTINF:2,", "part00003.mp4",
        ])
        self.assertEqual(files["part00000.mp4"], b"https://vod.twitch.tv/x/init.mp4")
        self.assertEqual(files["part00003.mp4"], b"https://vod.twitch.tv/x/2.mp4")

    def test_download_window_stops_on_error_or_mid_flight_cancel(self):
        playlist = "#EXTM3U\n" + "".join(f"#EXTINF:2,\nhttps://vod.twitch.tv/x/{i}.ts\n" for i in range(6))

        def failing_open(url, headers=None, timeout=20):
            if url.endswith("/1.ts"):
                raise OSError("connection reset")
            return io.BytesIO(b"x" * 100)

        with tempfile.TemporaryDirectory() as work, patch.object(clips, "safe_open", side_effect=failing_open):
            with self.assertRaises(ClipFailure):
                clips.download_window(playlist, Path(work), Event(), max_bytes=1 << 20, deadline=time.monotonic() + 5)

        canceled = Event()

        def canceling_open(url, headers=None, timeout=20):
            canceled.set()
            return io.BytesIO(b"x" * 100)

        with tempfile.TemporaryDirectory() as work, patch.object(clips, "safe_open", side_effect=canceling_open):
            self.assertIsNone(clips.download_window(playlist, Path(work), canceled, max_bytes=1 << 20,
                                                    deadline=time.monotonic() + 5))


class ClipApiTests(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.release = Event()
        self.calls = []
        self.app = create_app(
            {
                "TESTING": True, "VOD_WORK_DIR": work.name, "VOD_ALLOWED_ORIGINS": ORIGIN,
                "VOD_RETENTION": 60, "VOD_USER_DAILY_VODS": 1, "VOD_USER_DAILY_BYTES": 256 * 1024,
                "VOD_CLIP_RATE_LIMIT": 3,
            },
            oauth_client=FakeGoogleOAuth(),
            clip_fetcher=self.fetch,
        )
        self.client = self.app.test_client()
        store = self.app.extensions["account_store"]
        alice = store.upsert_oauth_user("google", "sub-alice", "Alice", "alice@example.com")
        bob = store.upsert_oauth_user("google", "sub-bob", "Bob", "bob@example.com")
        self.alice = {"Authorization": f"Bearer {store.create_session(alice['id'])[0]}", "Origin": ORIGIN}
        self.bob = {"Authorization": f"Bearer {store.create_session(bob['id'])[0]}", "Origin": ORIGIN}

    def fetch(self, url, start, end, folder, canceled, max_bytes, report_bytes):
        self.calls.append((url, start, end))
        while not self.release.wait(0.01):
            if canceled.is_set():
                return None
        if start >= 1000:
            raise ClipFailure("This clip is outside the VOD's recorded length.")
        (folder / "clip.mp4").write_bytes(b"native clip")
        return {"offset": 2.5, "width": 1920, "height": 1080, "fps": 60.0}

    def wait_for(self, path, headers, state):
        for _ in range(200):
            body = self.client.get(path, headers=headers).json
            if body["state"] == state:
                return body
            time.sleep(0.01)
        self.fail(f"clip never reached {state}")

    def test_clip_window_is_fetched_owned_and_delivered(self):
        response = self.client.post("/v1/clips", json={
            "url": f"https://kick.com/XQC/videos/{KICK_ID}?t=1", "start": 12.5, "end": 27}, headers=self.alice)
        self.assertEqual(response.status_code, 202, response.json)
        path = f"/v1/clips/{response.json['id']}"
        self.assertEqual(self.client.get(path, headers=self.alice).json["state"], "fetching")
        self.assertEqual(self.client.get(path, headers=self.bob).status_code, 404)
        busy = self.client.post("/v1/clips", json={"url": TWITCH_URL, "start": 0, "end": 5}, headers=self.alice)
        self.assertEqual(busy.status_code, 409)
        self.release.set()
        status = self.wait_for(path, self.alice, "ready")
        self.assertEqual(status, {"state": "ready", "error": None, "offset": 2.5, "width": 1920, "height": 1080, "fps": 60.0})
        self.assertEqual(self.calls, [(f"https://kick.com/xqc/videos/{KICK_ID}", 12.5, 27.0)])
        self.assertEqual(self.client.get(f"{path}/video", headers=self.bob).status_code, 404)
        video = self.client.get(f"{path}/video", headers=self.alice)
        self.assertEqual(video.status_code, 200)
        self.assertEqual(video.mimetype, "video/mp4")
        self.assertEqual(video.data, b"native clip")
        video.close()
        library = self.client.get("/v1/library", headers=self.alice).json
        self.assertEqual(library["library"], [])
        self.assertEqual(library["usage"]["daily_vods_used"], 0)
        self.assertEqual(library["usage"]["daily_bytes_used"], len(b"native clip"))
        again = self.client.get(f"{path}/video", headers=self.alice)
        self.assertEqual(again.data, b"native clip")
        again.close()
        usage = self.client.get("/v1/library", headers=self.alice).json["usage"]
        self.assertEqual(usage["daily_bytes_used"], 2 * len(b"native clip"))
        self.assertEqual(self.client.delete(path, headers=self.alice).status_code, 204)
        self.assertEqual(self.client.get(path, headers=self.alice).status_code, 404)

    def test_clip_requests_are_validated_authenticated_and_rate_limited(self):
        self.assertEqual(self.client.post("/v1/clips", json={"url": TWITCH_URL, "start": 0, "end": 5},
                                          headers={"Origin": ORIGIN}).status_code, 401)
        for body in (
            {"url": "https://example.com/videos/1", "start": 0, "end": 5},
            {"url": TWITCH_URL, "start": 5, "end": 2},
            {"url": TWITCH_URL, "start": 0, "end": 1801},
            {"url": TWITCH_URL},
        ):
            with self.subTest(body=body):
                self.assertEqual(self.client.post("/v1/clips", json=body, headers=self.alice).status_code, 400)
        self.release.set()
        for _ in range(3):
            response = self.client.post("/v1/clips", json={"url": TWITCH_URL, "start": 1000, "end": 1005}, headers=self.alice)
            self.assertEqual(response.status_code, 202)
            status = self.wait_for(f"/v1/clips/{response.json['id']}", self.alice, "failed")
            self.assertIn("outside", status["error"])
        limited = self.client.post("/v1/clips", json={"url": TWITCH_URL, "start": 0, "end": 5}, headers=self.alice)
        self.assertEqual(limited.status_code, 429)

    def test_clip_delivery_shares_the_stream_budget_and_failures_cost_nothing(self):
        self.release.set()
        failed = self.client.post("/v1/clips", json={"url": TWITCH_URL, "start": 1000, "end": 1005}, headers=self.alice)
        self.wait_for(f"/v1/clips/{failed.json['id']}", self.alice, "failed")
        self.assertEqual(self.client.get("/v1/auth/me", headers=self.alice).json["usage"]["daily_bytes_used"], 0)
        response = self.client.post("/v1/clips", json={"url": TWITCH_URL, "start": 0, "end": 5}, headers=self.alice)
        path = f"/v1/clips/{response.json['id']}"
        self.wait_for(path, self.alice, "ready")
        store = self.app.extensions["account_store"]
        owner = store.authenticate_session(self.alice["Authorization"].split()[1])["id"]
        budget = self.app.extensions["transfer_budget"]
        held = budget.reserve(owner, 256 * 1024 - 4)
        self.assertEqual(self.client.get(f"{path}/video", headers=self.alice).status_code, 429)
        budget.settle(owner, held, 0)
        self.assertEqual(self.app.extensions["delivery_gate"].active, {})
        self.assertEqual(self.client.get(f"{path}/video", headers=self.alice).data, b"native clip")

    def test_reservation_failure_closes_the_clip_file(self):
        self.release.set()
        response = self.client.post("/v1/clips", json={"url": TWITCH_URL, "start": 0, "end": 5}, headers=self.alice)
        path = f"/v1/clips/{response.json['id']}"
        self.wait_for(path, self.alice, "ready")
        budget = self.app.extensions["transfer_budget"]
        with patch.object(budget, "reserve", side_effect=sqlite3.OperationalError("database is locked")), \
                self.assertRaises(sqlite3.OperationalError):
            self.client.get(f"{path}/video", headers=self.alice)
        self.assertEqual((budget.reserved, self.app.extensions["delivery_gate"].active), ({}, {}))
        job = self.app.extensions["clip_queue"].jobs[response.json["id"]]
        self.assertTrue(job.stream.file.closed)
        self.assertEqual(self.client.get(f"{path}/video", headers=self.alice).data, b"native clip")

    def test_canceled_clip_disappears(self):
        response = self.client.post("/v1/clips", json={"url": TWITCH_URL, "start": 0, "end": 5}, headers=self.alice)
        path = f"/v1/clips/{response.json['id']}"
        self.assertEqual(self.client.delete(path, headers=self.alice).status_code, 204)
        self.assertEqual(self.client.get(path, headers=self.alice).status_code, 404)


if __name__ == "__main__":
    unittest.main()
