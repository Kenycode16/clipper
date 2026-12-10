import os
import tempfile
import time
import unittest
import urllib.parse
from pathlib import Path
from threading import Event
from unittest.mock import Mock, patch

from yt_dlp import YoutubeDL, parse_options

from auth import GoogleOAuthClient, OAuthError, is_allowed_return_to
from channels import Archive, Snapshot
from chat_replay import ReplayBusy, ReplayDeadlineExceeded
from server import ImportFailure, RateLimiter, create_app, download_vod, parse_vod_url, vod_download_args

ORIGIN = "https://kenycode16.github.io"
RETURN_TO = f"{ORIGIN}/clipper/app/"
TWITCH_URL = "https://www.twitch.tv/videos/12345"
KICK_ID = "ccc6eadf-b085-439b-8a69-9897830a348d"


class FakeGoogleOAuth(GoogleOAuthClient):
    def __init__(self, profiles=None, fail=False):
        super().__init__("fake-client-id", "fake-client-secret")
        self.profiles = profiles or {
            "alice-code": {
                "provider_user_id": "google-sub-alice",
                "email": "alice@example.com",
                "display_name": "Alice",
            },
            "bob-code": {
                "provider_user_id": "google-sub-bob",
                "email": "bob@example.com",
                "display_name": "Bob",
            },
        }
        self.fail = fail
        self.exchanges = []

    def exchange_code(self, *, code, code_verifier, redirect_uri):
        self.exchanges.append({"code": code, "code_verifier": code_verifier, "redirect_uri": redirect_uri})
        if self.fail or code not in self.profiles:
            raise OAuthError("OAuth exchange failed.")
        return self.profiles[code]


class DownloaderTests(unittest.TestCase):
    def test_highest_quality_is_selected_or_rejected_without_downgrade(self):
        for budget, accepted in ((5000, 1), (2000, 0)):
            with self.subTest(budget=budget):
                formats = [{
                    "format_id": fmt, "url": f"https://example.com/{fmt}.mp4",
                    "height": height, "fps": fps, "ext": "mp4",
                    "vcodec": "h264", "acodec": "aac", "filesize_approx": estimate,
                } for fmt, height, fps, estimate in (
                    ("480p", 480, 30, 850), ("1080p30", 1080, 30, 900),
                    ("1080p60", 1080, 60, 1900),
                )]
                args, _ = vod_download_args(budget)
                options = parse_options(["--ignore-config", "--skip-download", "--quiet", *args]).ydl_opts
                with YoutubeDL(options) as ydl:
                    result = ydl.process_video_result({
                        "id": "vod", "title": "VOD", "formats": formats, "is_live": False,
                    })
                    self.assertEqual(result["format_id"], "1080p60")
                    self.assertEqual(ydl._num_downloads, accepted)

    def test_highest_quality_rejection_reports_limit(self):
        with tempfile.TemporaryDirectory() as work:
            folder = Path(work)
            (folder / "yt_dlp.py").write_text(
                "import sys\n"
                "size_filter = sys.argv[sys.argv.index('--match-filters') + 1]\n"
                "print(f'[download] VOD does not pass filter ({size_filter}), skipping ..')\n",
                encoding="utf-8",
            )
            with self.assertRaisesRegex(ImportFailure, "at its highest quality exceeds"):
                download_vod(TWITCH_URL, folder, Event(), max_bytes=128 * 1024, timeout=5)

    def test_verbose_diagnostics_do_not_use_scratch_or_trigger_file_limit(self):
        with tempfile.TemporaryDirectory() as work:
            folder = Path(work)
            (folder / "yt_dlp.py").write_text(
                "import sys\n"
                "sys.stderr.write('x' * (512 * 1024))\n"
                "size_filter = sys.argv[sys.argv.index('--match-filters') + 1]\n"
                "print(f'\\n[download] VOD does not pass filter ({size_filter}), skipping ..')\n",
                encoding="utf-8",
            )
            with self.assertRaisesRegex(ImportFailure, "at its highest quality exceeds"):
                download_vod(TWITCH_URL, folder, Event(), max_bytes=128 * 1024, timeout=5)

    def test_stalled_downloader_reports_failure(self):
        with tempfile.TemporaryDirectory() as work:
            folder = Path(work)
            (folder / "yt_dlp.py").write_text("import time; time.sleep(10)\n", encoding="utf-8")
            with self.assertRaisesRegex(ImportFailure, "stopped downloading"):
                download_vod(TWITCH_URL, folder, Event(), max_bytes=128 * 1024, timeout=5, stall_timeout=0.1)

    def test_child_file_size_limit_and_env_allowlist(self):
        with tempfile.TemporaryDirectory() as work:
            folder = Path(work) / "output"
            folder.mkdir()
            (folder / "yt_dlp.py").write_text(
                "import os\n"
                "allowed = {'PATH', 'HOME', 'LANG', 'TMPDIR', 'SSL_CERT_FILE'}\n"
                "assert set(os.environ).issubset(allowed), sorted(set(os.environ) - allowed)\n"
                "assert os.environ.get('TMPDIR') == '/tmp/clipper-test-tmp'\n"
                "with open('recording.mp4', 'wb') as output:\n"
                "    output.write(b'x' * 8192)\n",
                encoding="utf-8",
            )
            with patch.dict(os.environ, {
                "TMPDIR": "/tmp/clipper-test-tmp",
                "PYTHONPATH": work,
                "AWS_SECRET_ACCESS_KEY": "aws-secret",
                "VOD_API_KEY": "test-key",
                "GOOGLE_CLIENT_SECRET": "top-secret",
                "FLY_API_TOKEN": "fly-secret",
            }):
                with self.assertRaisesRegex(ImportFailure, "storage limit"):
                    download_vod(TWITCH_URL, folder, Event(), max_bytes=4096, timeout=5)
            self.assertEqual((folder / "recording.mp4").stat().st_size, 4096)


class AuthTests(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.now = 1_700_000_000
        self.oauth = FakeGoogleOAuth()
        self.app = create_app(
            {
                "TESTING": True,
                "VOD_WORK_DIR": work.name,
                "VOD_ALLOWED_ORIGINS": ORIGIN,
                "VOD_PUBLIC_BASE_URL": "https://clipper-vod-kenycode16.fly.dev",
            },
            oauth_client=self.oauth,
            clock=lambda: self.now,
        )
        self.client = self.app.test_client()

    def sign_in(self, code="alice-code", nonce="browser-nonce-1234567890"):
        start = self.client.get(
            f"/v1/auth/google/start?return_to={urllib.parse.quote(RETURN_TO, safe='')}&nonce={nonce}"
        )
        self.assertEqual(start.status_code, 302)
        auth_query = urllib.parse.parse_qs(urllib.parse.urlsplit(start.headers["Location"]).query)
        self.assertEqual(auth_query["redirect_uri"], ["https://clipper-vod-kenycode16.fly.dev/v1/auth/google/callback"])
        self.assertEqual(auth_query["code_challenge_method"], ["S256"])
        state = auth_query["state"][0]

        callback = self.client.get(f"/v1/auth/google/callback?state={state}&code={code}")
        self.assertEqual(callback.status_code, 302)
        self.assertEqual(callback.headers["Cache-Control"], "no-store")
        self.assertEqual(callback.headers["Referrer-Policy"], "no-referrer")
        fragment = urllib.parse.parse_qs(urllib.parse.urlsplit(callback.headers["Location"]).fragment)
        handoff = fragment["auth"][0]

        exchange = self.client.post(
            "/v1/auth/exchange",
            json={"code": handoff, "nonce": nonce},
            headers={"Origin": ORIGIN},
        )
        self.assertEqual(exchange.status_code, 200)
        return exchange.json, handoff, state

    def test_providers_endpoint_and_unconfigured_redirect(self):
        resp = self.client.get("/v1/auth/providers", headers={"Origin": ORIGIN})
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.json, {"providers": {"google": True}})

        with tempfile.TemporaryDirectory() as work:
            unconfigured = create_app({"TESTING": True, "VOD_WORK_DIR": work, "VOD_ALLOWED_ORIGINS": ORIGIN})
            client = unconfigured.test_client()
            self.assertEqual(client.get("/v1/auth/providers", headers={"Origin": ORIGIN}).json, {"providers": {"google": False}})
            start = client.get(
                f"/v1/auth/google/start?return_to={urllib.parse.quote(RETURN_TO, safe='')}&nonce=browser-nonce-1234567890"
            )
            self.assertEqual(start.status_code, 302)
            self.assertEqual(start.headers["Location"], f"{RETURN_TO}#auth_error=not_configured")

    def test_rejects_disallowed_return_to_and_missing_nonce(self):
        for bad in (
            "",
            "https://evil.example/app/",
            "javascript:alert(1)",
            f"{ORIGIN}/app/#frag",
            f"{ORIGIN}/",
            f"{ORIGIN}/other-repo/",
            f"{ORIGIN}/clipper-evil/",
            f"{ORIGIN}/clipper/../other/",
            f"{ORIGIN}/clipper/%2e./other/",
            f"{ORIGIN}/clipper/..%2fother/",
            f"{ORIGIN}/clipper/..\\other/",
            f"{ORIGIN}/clipper",
            f"{ORIGIN}/clipper/?{'x' * 2048}",
            "https://[malformed/clipper/",
        ):
            resp = self.client.get(
                f"/v1/auth/google/start?return_to={urllib.parse.quote(bad, safe='')}&nonce=browser-nonce-1234567890"
            )
            self.assertEqual(resp.status_code, 400, bad)
        self.assertEqual(
            self.client.get(f"/v1/auth/google/start?return_to={urllib.parse.quote(RETURN_TO, safe='')}").status_code,
            400,
        )

    def test_return_paths_are_clipper_only_on_local_origins_too(self):
        origin = "http://localhost:8000"
        self.assertFalse(is_allowed_return_to(f"{origin}/app/", {origin}))
        self.assertTrue(is_allowed_return_to(f"{origin}/clipper/app/?theme=dark", {origin}))

    def test_google_start_rate_limit_and_oauth_state_cap(self):
        with tempfile.TemporaryDirectory() as work:
            now = [1_700_000_000]
            app = create_app(
                {
                    "TESTING": True,
                    "VOD_WORK_DIR": work,
                    "VOD_ALLOWED_ORIGINS": ORIGIN,
                    "VOD_AUTH_START_RATE_LIMIT": 2,
                    "VOD_AUTH_START_RATE_WINDOW": 60,
                    "VOD_MAX_OAUTH_STATES": 3,
                    "VOD_TRUST_FLY_PROXY": True,
                },
                oauth_client=self.oauth,
                clock=lambda: now[0],
            )
            client = app.test_client()
            url = f"/v1/auth/google/start?return_to={urllib.parse.quote(RETURN_TO, safe='')}&nonce=browser-nonce-1234567890"
            # Per-IP rate limit triggers on the 3rd request from IP 1.1.1.1
            self.assertEqual(client.get(url, headers={"Fly-Client-IP": "1.1.1.1"}).status_code, 302)
            self.assertEqual(client.get(url, headers={"Fly-Client-IP": "1.1.1.1"}).status_code, 302)
            self.assertEqual(client.get(url, headers={"Fly-Client-IP": "1.1.1.1"}).status_code, 429)
            # Different IP fills the 3rd global oauth_states slot; 4th hits global cap
            self.assertEqual(client.get(url, headers={"Fly-Client-IP": "2.2.2.2"}).status_code, 302)
            self.assertEqual(client.get(url, headers={"Fly-Client-IP": "2.2.2.2"}).status_code, 429)
            # After TTL expires, new sign-in succeeds again
            now[0] += 601
            self.assertEqual(client.get(url, headers={"Fly-Client-IP": "1.1.1.1"}).status_code, 302)

    def test_oauth_start_ignores_untrusted_forwarding_headers(self):
        with tempfile.TemporaryDirectory() as work:
            app = create_app({
                "TESTING": True,
                "VOD_WORK_DIR": work,
                "VOD_TRUST_FLY_PROXY": False,
                "VOD_AUTH_START_RATE_LIMIT": 1,
            }, oauth_client=self.oauth)
            client = app.test_client()
            query = {"return_to": RETURN_TO, "nonce": "browser-nonce-1234567890"}
            for address, expected in (("1.1.1.1", 302), ("2.2.2.2", 429)):
                resp = client.get("/v1/auth/google/start", query_string=query, headers={
                    "Fly-Client-IP": address,
                    "X-Forwarded-For": address,
                })
                self.assertEqual(resp.status_code, expected)

    def test_oauth_start_groups_ipv6_addresses_by_network(self):
        with tempfile.TemporaryDirectory() as work:
            app = create_app({
                "TESTING": True,
                "VOD_WORK_DIR": work,
                "VOD_TRUST_FLY_PROXY": True,
                "VOD_AUTH_START_RATE_LIMIT": 1,
            }, oauth_client=self.oauth)
            client = app.test_client()
            query = {"return_to": RETURN_TO, "nonce": "browser-nonce-1234567890"}
            for address, expected in (("2001:db8:0:1::1", 302), ("2001:db8:0:1::2", 429), ("2001:db8:0:2::1", 302)):
                resp = client.get("/v1/auth/google/start", query_string=query, headers={"Fly-Client-IP": address})
                self.assertEqual(resp.status_code, expected)

    def test_rate_limiter_does_not_evict_live_keys(self):
        limiter = RateLimiter(limit=1, max_keys=1, clock=lambda: self.now)
        self.assertTrue(limiter.allow("first"))
        self.assertFalse(limiter.allow("second"))
        self.assertFalse(limiter.allow("first"))
        self.now += 60
        self.assertTrue(limiter.allow("second"))

    def test_callback_rejects_return_path_from_legacy_state(self):
        store = self.app.extensions["account_store"]
        state, _ = store.create_oauth_state("google", f"{ORIGIN}/clipper/%2e%2e/other", "browser-nonce-1234567890")
        resp = self.client.get("/v1/auth/google/callback", query_string={"state": state, "code": "alice-code"})
        self.assertEqual(resp.status_code, 400)

    def test_handoff_rejects_mismatched_browser_nonce(self):
        start = self.client.get(
            f"/v1/auth/google/start?return_to={urllib.parse.quote(RETURN_TO, safe='')}&nonce=attacker-nonce-1234567890"
        )
        state = urllib.parse.parse_qs(urllib.parse.urlsplit(start.headers["Location"]).query)["state"][0]
        callback = self.client.get(f"/v1/auth/google/callback?state={state}&code=alice-code")
        handoff = urllib.parse.parse_qs(urllib.parse.urlsplit(callback.headers["Location"]).fragment)["auth"][0]
        rejected = self.client.post(
            "/v1/auth/exchange",
            json={"code": handoff, "nonce": "victim-nonce-0987654321"},
            headers={"Origin": ORIGIN},
        )
        self.assertEqual(rejected.status_code, 401)

    def test_google_signin_handoff_session_and_logout(self):
        payload, handoff, state = self.sign_in("alice-code")
        token = payload["token"]
        self.assertEqual(payload["user"]["email"], "alice@example.com")
        self.assertEqual(payload["user"]["display_name"], "Alice")
        self.assertEqual(payload["user"]["providers"], ["google"])
        self.assertEqual(payload["usage"]["daily_imports_used"], 0)

        # Handoff code and OAuth state are strictly single-use
        self.assertEqual(
            self.client.post(
                "/v1/auth/exchange",
                json={"code": handoff, "nonce": "browser-nonce-1234567890"},
                headers={"Origin": ORIGIN},
            ).status_code,
            401,
        )
        self.assertEqual(self.client.get(f"/v1/auth/google/callback?state={state}&code=alice-code").status_code, 400)

        headers = {"Authorization": f"Bearer {token}", "Origin": ORIGIN}
        me = self.client.get("/v1/auth/me", headers=headers)
        self.assertEqual(me.status_code, 200)
        self.assertEqual(me.json["user"]["id"], payload["user"]["id"])

        # Returning sign-in keeps the same user_id
        self.oauth.profiles["alice-code"]["display_name"] = "Alice Updated"
        second, _, _ = self.sign_in("alice-code")
        self.assertEqual(second["user"]["id"], payload["user"]["id"])
        self.assertEqual(second["user"]["display_name"], "Alice Updated")

        # Logout revokes the token
        self.assertEqual(self.client.post("/v1/auth/logout", headers=headers).status_code, 204)
        self.assertEqual(self.client.get("/v1/auth/me", headers=headers).status_code, 401)

    def test_session_expires(self):
        payload, _, _ = self.sign_in("alice-code")
        headers = {"Authorization": f"Bearer {payload['token']}", "Origin": ORIGIN}
        self.assertEqual(self.client.get("/v1/auth/me", headers=headers).status_code, 200)
        self.now += 31 * 24 * 60 * 60
        self.assertEqual(self.client.get("/v1/auth/me", headers=headers).status_code, 401)

    def test_callback_uri_derives_from_forwarded_host_when_public_base_unset(self):
        with tempfile.TemporaryDirectory() as work:
            app = create_app(
                {"TESTING": True, "VOD_WORK_DIR": work, "VOD_ALLOWED_ORIGINS": ORIGIN},
                oauth_client=self.oauth,
            )
            client = app.test_client()
            start = client.get(
                f"/v1/auth/google/start?return_to={urllib.parse.quote(RETURN_TO, safe='')}&nonce=browser-nonce-1234567890",
                headers={"X-Forwarded-Proto": "https"},
                base_url="http://custom-clipper.fly.dev",
            )
            self.assertEqual(start.status_code, 302)
            auth_query = urllib.parse.parse_qs(urllib.parse.urlsplit(start.headers["Location"]).query)
            self.assertEqual(auth_query["redirect_uri"], ["https://custom-clipper.fly.dev/v1/auth/google/callback"])

    def test_upgrades_existing_db_missing_client_nonce_hash(self):
        import sqlite3

        with tempfile.TemporaryDirectory() as work:
            db_path = Path(work) / "clipper.db"
            with sqlite3.connect(db_path) as conn:
                conn.executescript(
                    """
                    CREATE TABLE oauth_states (
                        state TEXT PRIMARY KEY,
                        provider TEXT NOT NULL,
                        code_verifier TEXT NOT NULL,
                        return_to TEXT NOT NULL,
                        expires_at INTEGER NOT NULL
                    );
                    CREATE TABLE auth_handoffs (
                        code_hash TEXT PRIMARY KEY,
                        user_id TEXT NOT NULL,
                        expires_at INTEGER NOT NULL
                    );
                    """
                )
            app = create_app(
                {"TESTING": True, "VOD_WORK_DIR": work, "VOD_ALLOWED_ORIGINS": ORIGIN},
                oauth_client=self.oauth,
            )
            client = app.test_client()
            nonce = "upgrade-nonce-1234567890"
            start = client.get(
                f"/v1/auth/google/start?return_to={urllib.parse.quote(RETURN_TO, safe='')}&nonce={nonce}"
            )
            self.assertEqual(start.status_code, 302)
            state = urllib.parse.parse_qs(urllib.parse.urlsplit(start.headers["Location"]).query)["state"][0]
            cb = client.get(f"/v1/auth/google/callback?state={state}&code=alice-code")
            handoff = urllib.parse.parse_qs(urllib.parse.urlsplit(cb.headers["Location"]).fragment)["auth"][0]
            ex = client.post("/v1/auth/exchange", json={"code": handoff, "nonce": nonce}, headers={"Origin": ORIGIN})
            self.assertEqual(ex.status_code, 200)

    def test_oauth_cancel_and_exchange_error(self):
        start = self.client.get(
            f"/v1/auth/google/start?return_to={urllib.parse.quote(RETURN_TO, safe='')}&nonce=browser-nonce-1234567890"
        )
        state = urllib.parse.parse_qs(urllib.parse.urlsplit(start.headers["Location"]).query)["state"][0]
        canceled = self.client.get(f"/v1/auth/google/callback?state={state}&error=access_denied")
        self.assertEqual(canceled.status_code, 302)
        self.assertEqual(canceled.headers["Location"], f"{RETURN_TO}#auth_error=canceled")

        self.oauth.fail = True
        start2 = self.client.get(
            f"/v1/auth/google/start?return_to={urllib.parse.quote(RETURN_TO, safe='')}&nonce=browser-nonce-1234567890"
        )
        state2 = urllib.parse.parse_qs(urllib.parse.urlsplit(start2.headers["Location"]).query)["state"][0]
        failed = self.client.get(f"/v1/auth/google/callback?state={state2}&code=alice-code")
        self.assertEqual(failed.status_code, 302)
        self.assertEqual(failed.headers["Location"], f"{RETURN_TO}#auth_error=failed")


class ImportTests(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.work_dir = Path(work.name)
        self.now = 1_700_000_000
        self.allowed_to_download = Event()
        self.chat_replay = Mock(
            side_effect=lambda url, anchors: {"available": url == TWITCH_URL and anchors == [60], "spikes": []},
        )
        self.app = create_app(
            {
                "TESTING": True,
                "VOD_WORK_DIR": work.name,
                "VOD_ALLOWED_ORIGINS": ORIGIN,
                "VOD_RETENTION": 60,
                "VOD_MAX_CONCURRENT": 2,
                "VOD_USER_MAX_CONCURRENT": 1,
                "VOD_USER_DAILY_IMPORTS": 2,
                "VOD_USER_DAILY_BYTES": 256 * 1024,
            },
            downloader=self.download,
            oauth_client=FakeGoogleOAuth(),
            clock=lambda: self.now,
            channel_catalog=lambda *args, **kwargs: self.channel_catalog(*args, **kwargs),
            chat_replay=self.chat_replay,
        )
        self.client = self.app.test_client()
        self.recording = b"mp4 fixture"
        store = self.app.extensions["account_store"]
        alice = store.upsert_oauth_user("google", "sub-alice", "Alice", "alice@example.com")
        bob = store.upsert_oauth_user("google", "sub-bob", "Bob", "bob@example.com")
        self.alice_token, _ = store.create_session(alice["id"])
        self.bob_token, _ = store.create_session(bob["id"])
        self.alice_headers = {"Authorization": f"Bearer {self.alice_token}", "Origin": ORIGIN}
        self.bob_headers = {"Authorization": f"Bearer {self.bob_token}", "Origin": ORIGIN}

    def download(self, url, folder, canceled):
        while not self.allowed_to_download.wait(0.01):
            if canceled.is_set():
                return
        if url.endswith("/99"):
            raise ImportFailure("This VOD was unavailable.")
        (folder / "recording.mp4").write_bytes(self.recording)

    def post(self, url=TWITCH_URL, headers=None):
        return self.client.post("/v1/imports", json={"url": url}, headers=headers or self.alice_headers)

    def start(self, url=TWITCH_URL, headers=None):
        hdrs = headers or self.alice_headers
        response = self.post(url, headers=hdrs)
        self.assertEqual(response.status_code, 202, response.get_json(silent=True))
        job_id = response.json["id"]
        path = f"/v1/imports/{job_id}"
        self.addCleanup(self.client.delete, path, headers=hdrs)
        return path, job_id

    def expect(self, check):
        for _ in range(100):
            if check():
                return
            time.sleep(0.02)
        self.fail("Job state did not change")

    def test_url_allowlist(self):
        self.assertEqual(parse_vod_url(" HTTP://TWITCH.TV/videos/12345/?t=1h#foo "), (TWITCH_URL, "twitch-12345.mp4"))
        self.assertEqual(
            parse_vod_url(f"https://www.kick.com/XqC/videos/{KICK_ID.upper()}"),
            (f"https://kick.com/xqc/videos/{KICK_ID}", f"kick-{KICK_ID}.mp4"),
        )
        for bad in (
            None, "https://www.twitch.tv/somechannel", "https://www.twitch.tv/clips/12345",
            "https://twitch.tv.evil.example/videos/12345", "https://a@twitch.tv/videos/12345",
            "https://twitch.tv:8080/videos/12345", "https://www.twitch.tv/videos/12345\n6",
            "https://kick.com/user", "https://kick.com/xqc/videos/not-a-uuid",
        ):
            with self.subTest(bad=bad):
                self.assertIsNone(parse_vod_url(bad))
                self.assertEqual(self.post(bad).status_code, 400)

    def test_linked_channels_are_private_and_input_is_allowlisted(self):
        def link(value, platform="twitch"):
            return self.client.post("/v1/channels", headers=self.alice_headers, json={
                "channel": value, "platform": platform,
            })

        self.assertEqual(self.client.get("/v1/channels").status_code, 401)
        for url in ("http://127.0.0.1/user", "https://twitch.tv.evil.test/user",
                    "https://user@kick.com/channel", "https://kick.com:443/channel",
                    "https://www.twitch.tv/videos/123", "https://kick.com/../private"):
            self.assertEqual(link(url).status_code, 400)
        response = link(" HTTPS://WWW.KICK.COM/XqC/?ref=profile ")
        self.assertEqual(response.status_code, 201)
        channel_id = response.json["id"]
        self.assertEqual(link("xqc", "kick").json["id"], channel_id)
        self.assertEqual(self.client.get("/v1/channels", headers=self.bob_headers).json["channels"], [])
        self.assertEqual(self.client.delete(f"/v1/channels/{channel_id}", headers=self.bob_headers).status_code, 404)
        self.assertEqual(self.client.delete(f"/v1/channels/{channel_id}", headers=self.alice_headers).status_code, 204)

    def test_channel_vods_paginate_and_done_survives_expiry_without_leaking_to_other_accounts(self):
        first = Archive("12345", "old", self.now, "First VOD", TWITCH_URL, 42, "https://static-cdn.jtvnw.net/v.jpg")
        second = Archive("54321", "new", self.now, "Second VOD", "https://www.twitch.tv/videos/54321")
        seen = []
        cursor_token = "2942368039|179904|2026-11-27T17:06:16Z|23200"

        def discover(platform, handle, *, catalog, cursor):
            seen.append((platform, handle, catalog, cursor))
            return Snapshot(None, [second] if cursor else [first], None if cursor else cursor_token)

        with patch.object(self, "channel_catalog", discover, create=True):
            def link(headers):
                return self.client.post("/v1/channels", headers=headers, json={"channel": "https://twitch.tv/test"}).json["id"]

            path = f"/v1/channels/{link(self.alice_headers)}/vods"
            self.assertEqual(self.client.get(path).status_code, 401)
            self.assertEqual(self.client.get(path, headers=self.bob_headers).status_code, 404)
            self.assertEqual(self.client.get(path, query_string={"cursor": "bad cursor"}, headers=self.alice_headers).status_code, 400)
            page = self.client.get(path, headers=self.alice_headers).json
            self.assertEqual(page["vods"], [{
                "id": first.id, "title": first.title, "url": first.url, "date": first.started_at,
                "duration": 42, "thumbnail": first.thumbnail, "status": "new",
            }])
            self.assertEqual(page["next_cursor"], cursor_token)
            completion = self.client.post("/v1/vod-completion", headers=self.alice_headers, json={
                "url": second.url, "done": True,
            })
            self.assertEqual(completion.json["status"], "done")
            next_page = self.client.get(path, query_string={"cursor": cursor_token}, headers=self.alice_headers).json
            self.assertEqual(next_page["vods"][0]["id"], second.id)
            self.assertEqual(next_page["vods"][0]["status"], "done")
            self.assertIsNone(next_page["next_cursor"])
            self.assertEqual(seen, [("twitch", "test", True, None), ("twitch", "test", True, cursor_token)])
            job, _ = self.start()
            self.allowed_to_download.set()
            self.expect(lambda: self.client.get(job, headers=self.alice_headers).json["state"] == "ready")
            self.assertEqual(self.client.get(path, headers=self.alice_headers).json["vods"][0]["status"], "imported")
            canonical = "http://twitch.tv/videos/12345/?t=1h"
            completion = self.client.post("/v1/vod-completion", headers=self.alice_headers, json={"url": canonical, "done": True})
            self.assertEqual(completion.json["status"], "done")
            self.app.extensions["import_queue"]._expire(job.rsplit("/", 1)[1])
            self.assertEqual(self.client.get(job, headers=self.alice_headers).status_code, 404)
            self.assertEqual(self.client.get(path, headers=self.alice_headers).json["vods"][0]["status"], "done")
            bob_path = f"/v1/channels/{link(self.bob_headers)}/vods"
            self.assertEqual(self.client.get(bob_path, headers=self.bob_headers).json["vods"][0]["status"], "new")
            completion = self.client.post("/v1/vod-completion", headers=self.alice_headers, json={"url": canonical, "done": False})
            self.assertEqual(completion.json["status"], "imported")
            self.assertEqual(self.client.get(path, headers=self.alice_headers).json["vods"][0]["status"], "imported")

    def test_vod_completion_rejects_invalid_requests(self):
        for body in ([], {}, {"url": TWITCH_URL, "done": 1}, {"url": "https://example.com", "done": True}):
            with self.subTest(body=body):
                self.assertEqual(self.client.post("/v1/vod-completion", headers=self.alice_headers, json=body).status_code, 400)
        self.assertEqual(self.client.post("/v1/vod-completion", json={"url": TWITCH_URL, "done": True}).status_code, 401)
        self.assertEqual(self.client.post("/v1/imports", headers=self.alice_headers, json=[]).status_code, 400)

    def test_catalog_import_reuses_owner_job_before_quotas_without_crossing_accounts(self):
        path, job_id = self.start()
        payload = {"url": TWITCH_URL, "reuse": True}
        response = self.client.post("/v1/imports", headers=self.alice_headers, json=payload)
        self.assertEqual(response.status_code, 202)
        self.assertEqual(response.json["id"], job_id)
        self.assertEqual(response.json["usage"]["daily_imports_used"], 1)
        self.allowed_to_download.set()
        self.expect(lambda: self.client.get(path, headers=self.alice_headers).json["state"] == "ready")
        self.assertEqual(self.client.post("/v1/imports", headers=self.alice_headers, json=payload).json["id"], job_id)
        response = self.client.post("/v1/imports", headers=self.bob_headers, json=payload)
        self.assertEqual(response.status_code, 202)
        self.assertNotEqual(response.json["id"], job_id)
        bob_path = f"/v1/imports/{response.json['id']}"
        self.addCleanup(self.client.delete, bob_path, headers=self.bob_headers)
        self.expect(lambda: self.client.get(bob_path, headers=self.bob_headers).json["state"] == "ready")

    def test_automatic_import_baseline_delayed_archive_deduplication_and_playback(self):
        watcher = self.app.extensions["channel_watcher"]
        start = self.now
        old = Archive("123", "old", start - 600, "Old stream", "https://www.twitch.tv/videos/123")
        delayed = Archive("456", "live", start - 100, "New stream", "https://www.twitch.tv/videos/456")
        watcher.discover = lambda *_: snapshot
        snapshot = Snapshot("live", [old])
        self.client.post("/v1/channels", headers=self.alice_headers, json={
            "channel": "some_streamer", "platform": "twitch",
        })

        def channel():
            return self.client.get("/v1/channels", headers=self.alice_headers).json["channels"][0]

        def imports():
            return self.client.get("/v1/imports", headers=self.alice_headers).json["imports"]

        watcher.tick()
        self.assertEqual(channel()["state"], "live")
        self.assertEqual(channel()["last_checked_at"], self.now)
        self.assertEqual(imports(), [])
        self.now += 181
        snapshot = Snapshot(None, [old])
        watcher.tick()
        self.assertEqual(channel()["state"], "offline")
        self.assertEqual(imports(), [])
        self.now += 181
        snapshot = Snapshot(None, [old, delayed])
        self.allowed_to_download.set()
        watcher.tick()
        self.expect(lambda: imports()[0]["status"] == "ready")
        item = imports()[0]
        self.assertEqual(item["auto_title"], "New stream")
        self.assertEqual(channel()["last_imported_vod_url"], delayed.url)
        path = f"/v1/imports/{item['id']}/video"
        self.assertEqual(self.client.get(path, headers=self.bob_headers).status_code, 404)
        video = self.client.get(path, headers=self.alice_headers)
        self.assertEqual(video.data, self.recording)
        video.close()
        self.now += 181
        watcher.tick()
        self.assertEqual([job["id"] for job in imports()], [item["id"]])

        # Ready automatic recordings remain available after restart.
        restored = create_app(dict(self.app.config), clock=lambda: self.now).test_client()
        video = restored.get(path, headers=self.alice_headers)
        self.assertEqual(video.data, self.recording)
        video.close()
        self.assertEqual(restored.delete(path.removesuffix("/video"), headers=self.alice_headers).status_code, 204)

    def test_pasted_import_cleanup_keeps_a_job_shared_with_the_catalog(self):
        path, job = self.start()
        body = {"url": TWITCH_URL, "reuse": True}
        self.assertEqual(self.client.post("/v1/imports", json=body, headers=self.alice_headers).json["id"], job)
        self.assertEqual(self.client.delete(path, headers=self.alice_headers).status_code, 204)
        self.assertEqual(self.client.get(path, headers=self.alice_headers).json["state"], "fetching")
        self.allowed_to_download.set()
        self.expect(lambda: self.client.get(path, headers=self.alice_headers).json["state"] == "ready")
        with self.client.get(f"{path}/video", headers=self.alice_headers, buffered=False) as reading:
            self.assertEqual(reading.status_code, 200)
            busy = self.client.get(f"{path}/video", headers=self.alice_headers)
            self.assertEqual((busy.status_code, busy.json["code"]), (409, "recording_busy"))
            self.assertEqual(self.client.delete(path, headers=self.alice_headers).status_code, 204)
            self.assertEqual(reading.data, self.recording)
        self.assertEqual(self.client.get(f"{path}/video", headers=self.alice_headers).data, self.recording)
        self.assertEqual(self.client.post("/v1/imports", json=body, headers=self.alice_headers).json["id"], job)

    def test_shared_catalog_open_survives_original_expiry_and_a_busy_reader(self):
        path, job_id = self.start()
        self.allowed_to_download.set()
        self.expect(lambda: self.client.get(path, headers=self.alice_headers).json["state"] == "ready")
        queue = self.app.extensions["import_queue"]
        job = queue.jobs[job_id]
        first_expiry = time.monotonic() + queue.retention
        with patch("server.time.monotonic", return_value=first_expiry - 1):
            receipt = self.client.post("/v1/imports", json={"url": TWITCH_URL, "reuse": True}, headers=self.alice_headers)
        self.assertEqual(receipt.json["id"], job_id)
        self.assertEqual(receipt.json["usage"]["daily_imports_used"], 1)
        video = f"{path}/video"
        with self.client.get(video, headers=self.alice_headers) as first_tab:
            self.assertEqual(first_tab.data, self.recording)
        self.assertEqual(self.client.delete(path, headers=self.alice_headers).status_code, 204)
        job.expiry.cancel()
        with patch("server.time.monotonic", return_value=first_expiry):
            queue._expire(job_id)
        self.assertEqual(self.client.get(path, headers=self.alice_headers).status_code, 200)

        join_expiry = first_expiry - 1 + queue.retention
        with self.client.get(video, headers=self.alice_headers, buffered=False) as first_tab:
            self.assertEqual(first_tab.status_code, 200)
            with patch("server.time.monotonic", return_value=join_expiry - 1):
                busy = self.client.get(video, headers=self.alice_headers)
            self.assertEqual((busy.status_code, busy.json["code"]), (409, "recording_busy"))
        job.expiry.cancel()
        with patch("server.time.monotonic", return_value=join_expiry):
            queue._expire(job_id)
        with self.client.get(video, headers=self.alice_headers) as catalog_tab:
            self.assertEqual((catalog_tab.status_code, catalog_tab.data), (200, self.recording))

        job.expiry.cancel()
        with patch("server.time.monotonic", return_value=join_expiry + queue.retention):
            queue._expire(job_id)
        self.assertEqual(self.client.get(path, headers=self.alice_headers).status_code, 404)

    def test_first_successful_check_imports_archives_started_after_linking(self):
        watcher = self.app.extensions["channel_watcher"]
        linked_at = self.now
        old = Archive("123", "old", linked_at - 600, "Old stream", "https://www.twitch.tv/videos/123")
        new = Archive("456", "new", linked_at + 60, "New stream", "https://www.twitch.tv/videos/456")
        self.client.post("/v1/channels", headers=self.alice_headers, json={
            "channel": "some_streamer", "platform": "twitch",
        })
        with patch.object(watcher, "discover", side_effect=ValueError):
            watcher.tick()

        self.now += 181
        watcher.discover = lambda *_: Snapshot(None, [old, new])
        self.allowed_to_download.set()
        watcher.tick()
        jobs = self.client.get("/v1/imports", headers=self.alice_headers).json["imports"]
        self.assertEqual([job["vod_url"] for job in jobs], [new.url])
        path = f"/v1/imports/{jobs[0]['id']}"
        self.addCleanup(self.client.delete, path, headers=self.alice_headers)
        self.expect(lambda: self.client.get(path, headers=self.alice_headers).json["state"] == "ready")

    def test_watcher_reuses_catalog_job_before_and_after_expiry(self):
        watcher = self.app.extensions["channel_watcher"]
        queue = self.app.extensions["import_queue"]
        for headers in (self.alice_headers, self.bob_headers):
            response = self.client.post("/v1/channels", headers=headers, json={"channel": "https://twitch.tv/test"})
            self.assertEqual(response.status_code, 201)
        archive = Archive("12345", "new", self.now + 1, "New stream", TWITCH_URL)
        self.now += 2
        jobs = []
        for headers in (self.alice_headers, self.bob_headers):
            result = self.client.post("/v1/imports", headers=headers, json={"url": TWITCH_URL, "reuse": True})
            self.assertEqual(result.status_code, 202)
            jobs.append(result.json["id"])
        self.allowed_to_download.set()
        for headers, job in zip((self.alice_headers, self.bob_headers), jobs):
            self.expect(lambda: self.client.get(f"/v1/imports/{job}", headers=headers).json["state"] == "ready")
        queue._expire(jobs[1])
        watcher.discover = lambda *_: Snapshot(None, [archive])
        watcher.tick()
        watcher.tick()
        for headers, job, status in zip((self.alice_headers, self.bob_headers), jobs, ("ready", "completed")):
            history = self.client.get("/v1/imports?automatic=1", headers=headers).json["imports"]
            self.assertEqual([(row["id"], row["status"], row["auto_title"]) for row in history],
                             [(job, status, "New stream")])
            all_jobs = self.client.get("/v1/imports", headers=headers).json["imports"]
            self.assertEqual([row["id"] for row in all_jobs], [job])
        self.assertTrue(queue.jobs[jobs[0]].automatic)

    def test_automatic_history_filters_manual_imports_before_the_limit(self):
        store = self.app.extensions["account_store"]
        owner = store.authenticate_session(self.alice_token)["id"]
        channel_id, _ = store.link_channel(owner, "twitch", "some_streamer", limit=5)
        archive = Archive("12345", "new", self.now + 1, "New stream", TWITCH_URL)
        self.now += 10
        store.record_channel_check(channel_id, Snapshot(None, [archive]), None)
        archive_id = store.pending_archives()[0]["id"]
        store.record_import_start("auto-job", owner, TWITCH_URL, "twitch-12345.mp4", archive_id)
        store.record_import_update("auto-job", "completed")
        for i in range(10):
            self.now += 1
            store.record_import_start(f"manual-{i}", owner, TWITCH_URL, "twitch-12345.mp4")

        recent = self.client.get("/v1/imports", headers=self.alice_headers).json["imports"]
        self.assertEqual(len(recent), 10)
        self.assertTrue(all(item["auto_title"] is None for item in recent))
        automatic = self.client.get("/v1/imports?automatic=1", headers=self.alice_headers).json["imports"]
        self.assertEqual([item["id"] for item in automatic], ["auto-job"])
        self.assertEqual(self.client.get("/v1/imports?automatic=1", headers=self.bob_headers).json["imports"], [])

    def test_automatic_import_reports_limit_and_retries_temporary_busy_slot(self):
        watcher = self.app.extensions["channel_watcher"]
        start = self.now
        watcher.discover = lambda *_: snapshot
        snapshot = Snapshot(None, [])
        self.client.post("/v1/channels", headers=self.alice_headers, json={
            "channel": "some_streamer", "platform": "twitch",
        })
        watcher.tick()
        path, _ = self.start()
        self.now += 181
        snapshot = Snapshot(None, [
            Archive(str(i), str(i), start + i, "", f"https://www.twitch.tv/videos/{i}") for i in (2, 3)
        ])
        watcher.tick()
        self.assertEqual(len(watcher.store.pending_archives()), 2)
        self.allowed_to_download.set()
        self.expect(lambda: self.client.get(path, headers=self.alice_headers).json["state"] == "ready")
        watcher.tick()
        self.expect(lambda: self.client.get("/v1/imports", headers=self.alice_headers).json["imports"][0]["status"]
                    == "ready")
        watcher.tick()
        channel = self.client.get("/v1/channels", headers=self.alice_headers).json["channels"][0]
        self.assertEqual(channel["latest_status"], "failed")
        self.assertIn("daily limit", channel["latest_error"])
        self.assertEqual(watcher.store.pending_archives(), [])

    def test_preflight_and_auth_required(self):
        response = self.client.options("/v1/imports", headers={"Origin": ORIGIN})
        self.assertEqual(response.status_code, 204)
        self.assertEqual(response.headers["Access-Control-Allow-Origin"], ORIGIN)
        self.assertIn("Authorization", response.headers["Access-Control-Allow-Headers"])
        denied = self.client.options("/v1/imports", headers={"Origin": "https://example.net"})
        self.assertEqual(denied.status_code, 403)
        self.assertNotIn("Access-Control-Allow-Origin", denied.headers)
        self.assertEqual(self.client.post("/v1/imports", headers={"Origin": ORIGIN}).status_code, 401)
        self.assertEqual(self.client.get("/healthz").status_code, 200)

    def test_private_vod_imports_isolated_between_users(self):
        path, job_id = self.start(f"https://kick.com/xqc/videos/{KICK_ID}", headers=self.alice_headers)
        # Bob cannot inspect, cancel, or download Alice's import
        self.assertEqual(self.client.get(path, headers=self.bob_headers).status_code, 404)
        self.assertEqual(self.client.delete(path, headers=self.bob_headers).status_code, 404)
        self.assertEqual(self.client.get("/v1/imports", headers=self.bob_headers).json["imports"], [])

        # Bob CAN start his own concurrent import
        bob_path, _ = self.start(TWITCH_URL, headers=self.bob_headers)
        self.allowed_to_download.set()
        self.expect(lambda: self.client.get(path, headers=self.alice_headers).json["state"] == "ready")
        self.expect(lambda: self.client.get(bob_path, headers=self.bob_headers).json["state"] == "ready")

        # Bob still cannot download Alice's finished video
        self.assertEqual(self.client.get(f"{path}/video", headers=self.bob_headers).status_code, 404)
        self.assertEqual(self.client.head(f"{path}/video", headers=self.bob_headers).status_code, 404)

        # Alice downloads and releases her own video
        with self.client.get(f"{path}/video", headers=self.alice_headers) as response:
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.data, b"mp4 fixture")
            self.assertIn(f"kick-{KICK_ID}.mp4", response.headers["Content-Disposition"])
        self.assertEqual(self.client.delete(path, headers=self.alice_headers).status_code, 204)
        self.assertFalse((self.work_dir / "jobs" / job_id).exists())

    def test_chat_replay_requires_auth_and_valid_public_vod_offsets(self):
        path = "/v1/chat-replay"
        body = {"url": "https://TWITCH.TV/videos/12345/?t=1h", "anchors": [60]}
        self.assertEqual(self.client.post(path, json=body).status_code, 401)
        for invalid in (
            {**body, "url": "http://127.0.0.1/videos/12345"},
            {**body, "anchors": [True]},
            {**body, "anchors": [60] * 9},
            {**body, "anchors": [-1]},
        ):
            self.assertEqual(self.client.post(path, json=invalid, headers=self.alice_headers).status_code, 400)
        for _ in range(3):
            response = self.client.post(path, json=body, headers=self.alice_headers)
            self.assertEqual(response.json, {"available": True, "spikes": []})
        self.assertEqual(self.client.post(path, json=body, headers=self.alice_headers).status_code, 429)

    def test_chat_replay_returns_retryable_errors_and_releases_slot(self):
        body = {"url": TWITCH_URL, "anchors": [60]}
        self.chat_replay.side_effect = [ReplayBusy, ReplayDeadlineExceeded, {"available": True, "spikes": []}]
        for expected in (429, 503, 200):
            response = self.client.post("/v1/chat-replay", json=body, headers=self.alice_headers)
            self.assertEqual(response.status_code, expected)
            if expected != 200:
                self.assertIn("Try again", response.json["error"])

    def test_reports_partial_download_size_to_owner(self):
        path, job_id = self.start()
        (self.work_dir / "jobs" / job_id / "recording.mp4.part").write_bytes(b"partial")
        self.assertEqual(self.client.get(path, headers=self.alice_headers).json["received_bytes"], 7)
        self.assertEqual(self.client.get(path, headers=self.bob_headers).status_code, 404)
        self.allowed_to_download.set()
        self.expect(lambda: self.client.get(path, headers=self.alice_headers).json["state"] == "ready")

    def test_only_fetching_jobs_count_against_the_global_limit(self):
        queue = self.app.extensions["import_queue"]
        queue.max_concurrent = 1
        failed_path, _ = self.start("https://www.twitch.tv/videos/99")
        blocked = self.post(headers=self.bob_headers)
        self.assertEqual(blocked.status_code, 409)
        self.assertIn("server is busy", blocked.json["error"])

        self.allowed_to_download.set()
        self.expect(lambda: self.client.get(failed_path, headers=self.alice_headers).json["state"] == "failed")
        bob_path, _ = self.start(headers=self.bob_headers)
        self.expect(lambda: self.client.get(bob_path, headers=self.bob_headers).json["state"] == "ready")
        self.assertEqual(self.client.get("/v1/auth/me", headers=self.bob_headers).json["usage"]["active_imports"], 0)
        path, _ = self.start()
        self.expect(lambda: self.client.get(path, headers=self.alice_headers).json["state"] == "ready")
        self.assertEqual(self.client.head(f"{bob_path}/video", headers=self.bob_headers).status_code, 200)

    def test_retained_recordings_reduce_the_next_imports_scratch_budget(self):
        queue = self.app.extensions["import_queue"]
        queue.max_concurrent = 1
        path, _ = self.start()
        self.allowed_to_download.set()
        self.expect(lambda: self.client.get(path, headers=self.alice_headers).json["state"] == "ready")
        with patch("server.shutil.disk_usage") as disk_usage:
            disk_usage.return_value.free = 256 * 1024 ** 2
            self.assertEqual(self.post(headers=self.bob_headers).status_code, 503)
            disk_usage.return_value.free += 1024
            bob_path, bob_job = self.start(headers=self.bob_headers)
            self.assertEqual(queue.jobs[bob_job].max_bytes, 1024)
            self.expect(lambda: self.client.get(bob_path, headers=self.bob_headers).json["state"] == "ready")

    def test_scratch_reservation_only_subtracts_unwritten_bytes_from_active_fetches(self):
        queue = self.app.extensions["import_queue"]
        path, job_id = self.start()
        first = queue.jobs[job_id]
        written_bytes = 256 * 1024
        (first.folder / "recording.mp4.part").write_bytes(b"x" * written_bytes)
        remaining_bytes = first.max_bytes - written_bytes
        second_budget = 300 * 1024
        with patch("server.shutil.disk_usage") as disk_usage:
            disk_usage.return_value.free = 256 * 1024 ** 2 + remaining_bytes + second_budget
            bob_path, bob_job = self.start(headers=self.bob_headers)
            self.assertEqual(queue.jobs[bob_job].max_bytes, second_budget)
        self.allowed_to_download.set()
        self.expect(lambda: self.client.get(path, headers=self.alice_headers).json["state"] == "ready")
        self.expect(lambda: self.client.get(bob_path, headers=self.bob_headers).json["state"] == "ready")

    def test_per_user_concurrent_and_daily_import_limits(self):
        path1, _ = self.start(headers=self.alice_headers)
        # Same user cannot start a second concurrent import
        second = self.post(headers=self.alice_headers)
        self.assertEqual(second.status_code, 409)
        self.assertIn("already have a VOD import", second.json["error"])

        self.allowed_to_download.set()
        self.expect(lambda: self.client.get(path1, headers=self.alice_headers).json["state"] == "ready")
        self.assertEqual(self.client.delete(path1, headers=self.alice_headers).status_code, 204)

        # Failed import should not consume Alice's daily quota
        failed_path, _ = self.start("https://www.twitch.tv/videos/99", headers=self.alice_headers)
        self.expect(lambda: self.client.get(failed_path, headers=self.alice_headers).json["state"] == "failed")
        self.assertEqual(self.client.delete(failed_path, headers=self.alice_headers).status_code, 204)

        # Second successful import reaches Alice's daily limit of 2
        path2, _ = self.start(headers=self.alice_headers)
        self.expect(lambda: self.client.get(path2, headers=self.alice_headers).json["state"] == "ready")
        self.assertEqual(self.client.delete(path2, headers=self.alice_headers).status_code, 204)

        limited = self.post(headers=self.alice_headers)
        self.assertEqual(limited.status_code, 429)
        self.assertEqual(limited.json["usage"]["daily_imports_used"], 2)
        self.assertEqual(limited.json["usage"]["daily_imports_limit"], 2)

        # Bob is unaffected by Alice's daily limit
        bob_path, _ = self.start(headers=self.bob_headers)
        self.expect(lambda: self.client.get(bob_path, headers=self.bob_headers).json["state"] == "ready")

        # After 24h window passes, Alice can import again
        self.now += 24 * 60 * 60 + 1
        path3, _ = self.start(headers=self.alice_headers)
        self.expect(lambda: self.client.get(path3, headers=self.alice_headers).json["state"] == "ready")

    def test_per_user_daily_bytes_limit(self):
        self.recording = b"x" * (256 * 1024)
        path, _ = self.start(headers=self.alice_headers)
        self.allowed_to_download.set()
        self.expect(lambda: self.client.get(path, headers=self.alice_headers).json["state"] == "ready")
        self.assertEqual(self.client.delete(path, headers=self.alice_headers).status_code, 204)

        limited = self.post(headers=self.alice_headers)
        self.assertEqual(limited.status_code, 429)
        self.assertIn("download limit", limited.json["error"])

    def test_concurrent_imports_cannot_exceed_daily_bytes_and_remux_headroom(self):
        with tempfile.TemporaryDirectory() as work:
            release = Event()
            seen_caps = []

            def fake_dl(url, folder, canceled):
                while not release.wait(0.01):
                    if canceled.is_set():
                        return
                (folder / "recording.mp4").write_bytes(b"x" * (160 * 1024))

            app = create_app(
                {
                    "TESTING": True,
                    "VOD_WORK_DIR": work,
                    "VOD_ALLOWED_ORIGINS": ORIGIN,
                    "VOD_MAX_CONCURRENT": 2,
                    "VOD_USER_MAX_CONCURRENT": 2,
                    "VOD_USER_DAILY_IMPORTS": 5,
                    "VOD_USER_DAILY_BYTES": 256 * 1024,
                    "VOD_MAX_BYTES": 1024 * 1024,
                },
                downloader=fake_dl,
                oauth_client=FakeGoogleOAuth(),
            )
            store = app.extensions["account_store"]
            queue = app.extensions["import_queue"]
            user = store.upsert_oauth_user("google", "sub-c", "Conc", "conc@example.com")
            token, _ = store.create_session(user["id"])
            hdrs = {"Authorization": f"Bearer {token}", "Origin": ORIGIN}
            client = app.test_client()

            r1 = client.post("/v1/imports", json={"url": TWITCH_URL}, headers=hdrs)
            r2 = client.post("/v1/imports", json={"url": "https://www.twitch.tv/videos/54321"}, headers=hdrs)
            self.assertEqual(r1.status_code, 202)
            self.assertEqual(r2.status_code, 202)
            # Each job gets 2x remaining quota for remuxing headroom (512 KiB)
            seen_caps.extend(job.max_bytes for job in queue.jobs.values())
            self.assertEqual(seen_caps, [512 * 1024, 512 * 1024])

            release.set()
            p1, p2 = f"/v1/imports/{r1.json['id']}", f"/v1/imports/{r2.json['id']}"
            self.expect(
                lambda: client.get(p1, headers=hdrs).json["state"] != "fetching"
                and client.get(p2, headers=hdrs).json["state"] != "fetching"
            )
            states = sorted([client.get(p1, headers=hdrs).json["state"], client.get(p2, headers=hdrs).json["state"]])
            self.assertEqual(states, ["failed", "ready"])
            usage = client.get("/v1/auth/me", headers=hdrs).json["usage"]
            # Both downloaded payloads count against daily bytes, blocking further imports
            self.assertEqual(usage["daily_imports_used"], 1)
            self.assertEqual(usage["daily_bytes_used"], 320 * 1024)
            self.assertEqual(client.delete(p1, headers=hdrs).status_code, 204)
            self.assertEqual(client.delete(p2, headers=hdrs).status_code, 204)
            self.assertEqual(client.post("/v1/imports", json={"url": TWITCH_URL}, headers=hdrs).status_code, 429)

    def test_failed_oversized_import_counts_downloaded_bytes_against_daily_quota(self):
        with tempfile.TemporaryDirectory() as work:
            def oversized_dl(url, folder, canceled):
                (folder / "recording.part").write_bytes(b"x" * (256 * 1024))
                raise ImportFailure("This VOD exceeds the available storage limit.")

            app = create_app(
                {
                    "TESTING": True,
                    "VOD_WORK_DIR": work,
                    "VOD_ALLOWED_ORIGINS": ORIGIN,
                    "VOD_USER_DAILY_IMPORTS": 5,
                    "VOD_USER_DAILY_BYTES": 256 * 1024,
                },
                downloader=oversized_dl,
                oauth_client=FakeGoogleOAuth(),
            )
            store = app.extensions["account_store"]
            user = store.upsert_oauth_user("google", "sub-o", "Over", "over@example.com")
            token, _ = store.create_session(user["id"])
            hdrs = {"Authorization": f"Bearer {token}", "Origin": ORIGIN}
            client = app.test_client()

            r = client.post("/v1/imports", json={"url": TWITCH_URL}, headers=hdrs)
            self.assertEqual(r.status_code, 202)
            path = f"/v1/imports/{r.json['id']}"
            self.expect(lambda: client.get(path, headers=hdrs).json["state"] == "failed")
            self.assertEqual(client.delete(path, headers=hdrs).status_code, 204)

            usage = client.get("/v1/auth/me", headers=hdrs).json["usage"]
            self.assertEqual(usage["daily_imports_used"], 0)
            self.assertEqual(usage["daily_bytes_used"], 256 * 1024)
            self.assertEqual(client.post("/v1/imports", json={"url": TWITCH_URL}, headers=hdrs).status_code, 429)

    def test_failed_import_counts_bytes_even_if_downloader_removed_partial_file(self):
        def download(url, folder, canceled, *, max_bytes, timeout, report_bytes):
            partial_file = folder / "recording.mp4.part"
            partial_file.write_bytes(b"x" * (256 * 1024))
            report_bytes(partial_file.stat().st_size)
            partial_file.unlink()
            raise ImportFailure("Download failed.")

        with patch("server.download_vod", side_effect=download):
            app = create_app({
                "TESTING": True,
                "VOD_WORK_DIR": self.work_dir / "partial-cleanup",
                "VOD_USER_DAILY_BYTES": 256 * 1024,
            })
            store = app.extensions["account_store"]
            user = store.upsert_oauth_user("google", "sub-p", "Partial")
            token, _ = store.create_session(user["id"])
            headers = {"Authorization": f"Bearer {token}"}
            client = app.test_client()
            start = client.post("/v1/imports", json={"url": TWITCH_URL}, headers=headers)
            self.assertEqual(start.status_code, 202)
            path = f"/v1/imports/{start.json['id']}"
            self.expect(lambda: client.get(path, headers=headers).json["state"] == "failed")
            self.assertEqual(client.delete(path, headers=headers).status_code, 204)
            self.assertEqual(client.get("/v1/auth/me", headers=headers).json["usage"]["daily_bytes_used"], 256 * 1024)
            self.assertEqual(client.post("/v1/imports", json={"url": TWITCH_URL}, headers=headers).status_code, 429)

    def test_restart_marks_interrupted_fetching_imports_failed(self):
        with tempfile.TemporaryDirectory() as work:
            app1 = create_app(
                {"TESTING": True, "VOD_WORK_DIR": work, "VOD_ALLOWED_ORIGINS": ORIGIN},
                oauth_client=FakeGoogleOAuth(),
            )
            store1 = app1.extensions["account_store"]
            user = store1.upsert_oauth_user("google", "sub-r", "Restart", "restart@example.com")
            store1.record_import_start("interrupted-job", user["id"], TWITCH_URL, "twitch-12345.mp4")
            folder = Path(work) / "jobs" / "interrupted-job"
            folder.mkdir()
            (folder / "recording.mp4.part").write_bytes(b"x" * 1024)
            token, _ = store1.create_session(user["id"])

            # Simulate server restart on the same work_dir
            app2 = create_app(
                {"TESTING": True, "VOD_WORK_DIR": work, "VOD_ALLOWED_ORIGINS": ORIGIN},
                oauth_client=FakeGoogleOAuth(),
            )
            client2 = app2.test_client()
            hdrs = {"Authorization": f"Bearer {token}", "Origin": ORIGIN}
            me = client2.get("/v1/auth/me", headers=hdrs)
            self.assertEqual(me.status_code, 200)
            self.assertEqual(me.json["usage"]["daily_imports_used"], 0)
            self.assertEqual(me.json["usage"]["daily_bytes_used"], 1024)
            self.assertFalse(folder.exists())
            imports = client2.get("/v1/imports", headers=hdrs).json["imports"]
            self.assertEqual(imports[0]["status"], "failed")

    def test_cancel_active_download(self):
        path, job_id = self.start()
        self.assertEqual(self.client.delete(path, headers=self.alice_headers).status_code, 204)
        self.assertEqual(self.client.get(path, headers=self.alice_headers).status_code, 404)
        self.expect(lambda: not (self.work_dir / "jobs" / job_id).exists())

    def test_canceled_import_holds_user_slot_until_bytes_are_charged(self):
        release = Event()

        def download(url, folder, canceled):
            (folder / "recording.mp4.part").write_bytes(b"x" * (256 * 1024))
            release.wait(5)

        app = create_app({
            "TESTING": True,
            "VOD_WORK_DIR": self.work_dir / "cancel-quota",
            "VOD_USER_DAILY_BYTES": 256 * 1024,
        }, downloader=download)
        store = app.extensions["account_store"]
        user = store.upsert_oauth_user("google", "sub-c", "Canceled")
        token, _ = store.create_session(user["id"])
        headers = {"Authorization": f"Bearer {token}"}
        client = app.test_client()
        try:
            start = client.post("/v1/imports", json={"url": TWITCH_URL}, headers=headers)
            self.assertEqual(start.status_code, 202)
            path = f"/v1/imports/{start.json['id']}"
            self.assertEqual(client.delete(path, headers=headers).status_code, 204)
            self.assertEqual(client.post("/v1/imports", json={"url": TWITCH_URL}, headers=headers).status_code, 409)
        finally:
            release.set()
        self.expect(lambda: client.get("/v1/auth/me", headers=headers).json["usage"]["daily_bytes_used"] == 256 * 1024)
        self.assertEqual(client.post("/v1/imports", json={"url": TWITCH_URL}, headers=headers).status_code, 429)

    def test_only_one_video_reader_and_cancel_closes_it(self):
        self.recording = b"x" * (128 * 1024)
        path, job_id = self.start()
        self.allowed_to_download.set()
        self.expect(lambda: self.client.get(path, headers=self.alice_headers).json["state"] == "ready")
        url = f"{path}/video"
        with self.client.get(url, headers=self.alice_headers, buffered=False) as response:
            self.assertEqual(response.status_code, 200)
            self.assertEqual(self.client.get(url, headers=self.alice_headers).status_code, 409)
            with self.client.head(url, headers=self.alice_headers) as head:
                self.assertEqual(head.status_code, 200)
                self.assertEqual(head.content_length, len(self.recording))
                self.assertEqual(head.data, b"")
            self.assertLess(len(next(response.response)), len(self.recording))
        with self.client.get(url, headers=self.alice_headers, buffered=False) as response:
            self.assertEqual(response.status_code, 200)
            self.assertLess(len(next(response.response)), len(self.recording))
            self.assertEqual(self.client.delete(path, headers=self.alice_headers).status_code, 204)
            self.assertFalse((self.work_dir / "jobs" / job_id).exists())
            self.assertEqual(list(response.response), [])
            next_path, _ = self.start()
            self.expect(lambda: self.client.get(next_path, headers=self.alice_headers).json["state"] == "ready")

    def test_retention_defers_cleanup_until_video_transfer_closes(self):
        self.recording = b"x" * (128 * 1024)
        path, job_id = self.start()
        self.allowed_to_download.set()
        self.expect(lambda: self.client.get(path, headers=self.alice_headers).json["state"] == "ready")
        queue = self.app.extensions["import_queue"]
        job = queue.jobs[job_id]
        with self.client.get(f"{path}/video", headers=self.alice_headers, buffered=False) as response:
            self.assertEqual(response.status_code, 200)
            expiry = job.expiry
            expiry.cancel()
            queue._expire(job_id)
            self.assertIsNot(job.expiry, expiry)
            self.assertEqual(response.get_data(), self.recording)

        job.expiry.cancel()
        queue._expire(job_id)
        self.assertEqual(self.client.get(path, headers=self.alice_headers).status_code, 404)
        self.assertFalse(job.folder.exists())

    def test_delivery_limit_keeps_control_requests_and_ready_recordings_available(self):
        self.allowed_to_download.set()
        a, _ = self.start()
        self.expect(lambda: self.client.get(a, headers=self.alice_headers).json["state"] == "ready")
        b, _ = self.start()
        self.expect(lambda: self.client.get(b, headers=self.alice_headers).json["state"] == "ready")
        c, waiting_job_id = self.start(headers=self.bob_headers)
        self.expect(lambda: self.client.get(c, headers=self.bob_headers).json["state"] == "ready")
        queue = self.app.extensions["import_queue"]
        waiting_job = queue.jobs[waiting_job_id]

        with (
            self.client.get(f"{a}/video", headers=self.alice_headers, buffered=False) as first,
            self.client.get(f"{b}/video", headers=self.alice_headers, buffered=False) as second,
        ):
            self.assertEqual((first.status_code, second.status_code), (200, 200))
            busy = self.client.get(f"{c}/video", headers=self.bob_headers)
            self.assertEqual((busy.status_code, busy.json["code"]), (503, "delivery_busy"))
            expiry = waiting_job.expiry
            expiry.cancel()
            queue._expire(waiting_job_id)
            self.assertIsNot(waiting_job.expiry, expiry)
            self.assertTrue(waiting_job.folder.exists())
            self.assertEqual(self.client.get("/healthz").status_code, 200)
            self.assertEqual(self.client.head(f"{c}/video", headers=self.bob_headers).status_code, 200)
            self.assertEqual(self.client.delete(a, headers=self.alice_headers).status_code, 204)
            self.assertEqual(self.client.get(f"{c}/video", headers=self.bob_headers).status_code, 503)

        with self.client.get(f"{c}/video", headers=self.bob_headers) as available:
            self.assertEqual((available.status_code, available.data), (200, self.recording))

    def test_waiting_recording_expires_after_browser_stops_retrying(self):
        path, job_id = self.start()
        self.allowed_to_download.set()
        self.expect(lambda: self.client.get(path, headers=self.alice_headers).json["state"] == "ready")
        queue = self.app.extensions["import_queue"]
        job = queue.jobs[job_id]
        with patch("server.MAX_ACTIVE_DELIVERIES", 0):
            self.assertEqual(self.client.get(f"{path}/video", headers=self.alice_headers).status_code, 503)
        job.expiry.cancel()
        with patch("server.time.monotonic", return_value=job.delivery_wait_until + 1):
            queue._expire(job_id)
        self.assertFalse(job.folder.exists())
        self.assertEqual(self.client.get(path, headers=self.alice_headers).status_code, 404)
