import os
import tempfile
import time
import unittest
from pathlib import Path
from threading import Event
from unittest.mock import patch

from server import ImportFailure, create_app, download_vod, parse_vod_url

ORIGIN = "https://kenycode16.github.io"
HEADERS = {"Authorization": "Bearer test-key", "Origin": ORIGIN}
TWITCH_URL = "https://www.twitch.tv/videos/12345"
KICK_ID = "ccc6eadf-b085-439b-8a69-9897830a348d"


class DownloaderTests(unittest.TestCase):
    def test_child_file_size_limit_and_no_api_key(self):
        with tempfile.TemporaryDirectory() as work:
            folder = Path(work) / "output"
            folder.mkdir()
            (Path(work) / "yt_dlp.py").write_text(
                "import os\n"
                "assert 'VOD_API_KEY' not in os.environ\n"
                "with open('recording.mp4', 'wb') as output:\n"
                "    output.write(b'x' * 8192)\n",
                encoding="utf-8",
            )
            with patch.dict(os.environ, {"PYTHONPATH": work, "VOD_API_KEY": "test-key"}):
                with self.assertRaisesRegex(ImportFailure, "available storage"):
                    download_vod(TWITCH_URL, folder, Event(), max_bytes=4096, timeout=5)
            self.assertEqual((folder / "recording.mp4").stat().st_size, 4096)


class ImportTests(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.allowed_to_download = Event()
        self.app = create_app({
            "TESTING": True, "VOD_API_KEY": "test-key", "VOD_WORK_DIR": work.name,
            "VOD_ALLOWED_ORIGINS": ORIGIN, "VOD_RETENTION": 60,
        }, downloader=self.download)
        self.client = self.app.test_client()
        self.folder = Path(work.name) / "active-vod"
        self.recording = b"mp4 fixture"

    def download(self, url, folder, canceled):
        while not self.allowed_to_download.wait(0.01):
            if canceled.is_set():
                return
        if url.endswith("/99"):
            raise ImportFailure("This VOD was unavailable.")
        (folder / "recording.mp4").write_bytes(self.recording)

    def post(self, url=TWITCH_URL):
        return self.client.post("/v1/imports", json={"url": url}, headers=HEADERS)

    def start(self, url=TWITCH_URL):
        response = self.post(url)
        self.assertEqual(response.status_code, 202)
        path = f"/v1/imports/{response.json['id']}"
        self.addCleanup(self.client.delete, path, headers=HEADERS)
        return path

    def expect(self, check):
        for _ in range(100):
            if check():
                return
            time.sleep(0.02)
        self.fail("Job state did not change")

    def test_url_allowlist(self):
        self.assertEqual(parse_vod_url(" HTTP://TWITCH.TV/videos/12345/?t=1h#foo "), (TWITCH_URL, "twitch-12345.mp4"))
        self.assertEqual(parse_vod_url(f"https://www.kick.com/XqC/videos/{KICK_ID.upper()}"),
                         (f"https://kick.com/xqc/videos/{KICK_ID}", f"kick-{KICK_ID}.mp4"))
        for bad in (
            None, "https://www.twitch.tv/somechannel", "https://www.twitch.tv/clips/12345",
            "https://twitch.tv.evil.example/videos/12345", "https://a@twitch.tv/videos/12345",
            "https://twitch.tv:8080/videos/12345", "https://www.twitch.tv/videos/12345\n6",
            "https://kick.com/user", "https://kick.com/xqc/videos/not-a-uuid",
        ):
            with self.subTest(bad=bad):
                self.assertIsNone(parse_vod_url(bad))
                self.assertEqual(self.post(bad).status_code, 400)

    def test_preflight_and_key(self):
        response = self.client.options("/v1/imports", headers={"Origin": ORIGIN})
        self.assertEqual(response.status_code, 204)
        self.assertEqual(response.headers["Access-Control-Allow-Origin"], ORIGIN)
        self.assertIn("Authorization", response.headers["Access-Control-Allow-Headers"])
        denied = self.client.options("/v1/imports", headers={"Origin": "https://example.net"})
        self.assertEqual(denied.status_code, 403)
        self.assertNotIn("Access-Control-Allow-Origin", denied.headers)
        self.assertEqual(self.client.post("/v1/imports").status_code, 401)
        self.assertEqual(self.client.get("/healthz").status_code, 200)

    def test_download_full_file_then_release_slot(self):
        path = self.start(f"https://kick.com/xqc/videos/{KICK_ID}")
        self.assertEqual(self.client.get(path, headers=HEADERS).json["state"], "fetching")
        self.assertEqual(self.client.get(f"{path}/video", headers=HEADERS).status_code, 404)
        self.assertEqual(self.post().status_code, 409)
        self.allowed_to_download.set()
        self.expect(lambda: self.client.get(path, headers=HEADERS).json["state"] == "ready")
        with self.client.get(f"{path}/video", headers=HEADERS) as response:
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.mimetype, "video/mp4")
            self.assertEqual(response.data, b"mp4 fixture")
            self.assertEqual(response.content_length, len(response.data))
            self.assertEqual(response.headers["Access-Control-Allow-Origin"], ORIGIN)
            self.assertIn(f"kick-{KICK_ID}.mp4", response.headers["Content-Disposition"])
        self.assertEqual(self.client.delete(path, headers=HEADERS).status_code, 204)
        self.assertEqual(self.client.get(path, headers=HEADERS).status_code, 404)
        self.assertFalse(self.folder.exists())

    def test_cancel_active_download(self):
        path = self.start()
        self.client.delete(path, headers=HEADERS)
        self.assertEqual(self.client.get(path, headers=HEADERS).status_code, 404)
        self.expect(lambda: not self.folder.exists())

    def test_only_one_video_reader_and_cancel_closes_it(self):
        self.recording = b"x" * (128 * 1024)
        path = self.start()
        self.allowed_to_download.set()
        self.expect(lambda: self.client.get(path, headers=HEADERS).json["state"] == "ready")
        url = f"{path}/video"
        with self.client.get(url, headers=HEADERS, buffered=False) as response:
            self.assertEqual(response.status_code, 200)
            self.assertEqual(self.client.get(url, headers=HEADERS).status_code, 409)
            with self.client.head(url, headers=HEADERS) as head:
                self.assertEqual(head.status_code, 200)
                self.assertEqual(head.content_length, len(self.recording))
                self.assertEqual(head.data, b"")
            self.assertLess(len(next(response.response)), len(self.recording))
        with self.client.get(url, headers=HEADERS, buffered=False) as response:
            self.assertEqual(response.status_code, 200)
            self.assertLess(len(next(response.response)), len(self.recording))
            self.assertEqual(self.client.delete(path, headers=HEADERS).status_code, 204)
            self.assertFalse(self.folder.exists())
            self.assertEqual(list(response.response), [])
            next_path = self.start()
            self.expect(lambda: self.client.get(next_path, headers=HEADERS).json["state"] == "ready")

    def test_download_failure_is_reported(self):
        path = self.start("https://www.twitch.tv/videos/99")
        self.allowed_to_download.set()
        self.expect(lambda: self.client.get(path, headers=HEADERS).json["state"] == "failed")
        self.assertEqual(self.client.get(path, headers=HEADERS).json["error"], "This VOD was unavailable.")
        self.assertFalse(self.folder.exists())
