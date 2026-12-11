import tempfile
import unittest
from unittest.mock import Mock, patch
import http.client
import sqlite3
import urllib.error
import urllib.parse
from email.message import Message
from pathlib import Path
from threading import Event, Thread

from auth import GoogleOAuthClient, OAuthError, is_allowed_return_to
from channels import Archive, Snapshot
from chat_replay import ReplayBusy, ReplayDeadlineExceeded
from server import RateLimiter, create_app, parse_vod_url
from streams import GRANT_TTL, StreamFailure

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
        self.assertEqual(payload["usage"]["daily_vods_used"], 0)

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


class FakeUpstream:
    def __init__(self, url, content_type, body, status=200, sized=True, truncated=False):
        self.url = url
        self.status = status
        self.headers = Message()
        self.headers["Content-Type"] = content_type
        if sized:
            self.headers["Content-Length"] = str(len(body))
        self.body = body
        self.offset = 0
        self.closed = False
        self.truncated = truncated
        self.close_fails = False

    def read(self, size=-1):
        if self.truncated:
            raise http.client.IncompleteRead(self.body[:10], len(self.body))
        size = len(self.body) - self.offset if size < 0 else size
        chunk = self.body[self.offset:self.offset + size]
        self.offset += len(chunk)
        return chunk

    def geturl(self):
        return self.url

    def close(self):
        self.closed = True
        if self.close_fails:
            raise OSError("close failed")


PREVIEW = "https://cdn.example/vod/480p30/index-dvr.m3u8"
SCAN = "https://cdn.example/vod/audio_only/index-dvr.m3u8"
PLAYLIST = (
    "#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXT-X-MAP:URI=\"init-0.mp4\"\n#EXTINF:10.000,\n0.mp4\n"
    "#EXTINF:10.000,\nhttps://other.example/seg/1.mp4\n#EXT-X-ENDLIST\n"
)


class StreamTests(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.work_dir = Path(work.name)
        self.now = 1_700_000_000
        self.resolved = []
        self.fetched = []
        self.unsized = set()
        self.truncated = set()
        self.close_fails = set()
        self.resolve_hook = None
        self.channel_catalog = None
        self.upstream = {
            PREVIEW: ("application/vnd.apple.mpegurl", PLAYLIST.encode()),
            "https://cdn.example/vod/480p30/init-0.mp4": ("video/mp4", b"init"),
            "https://cdn.example/vod/480p30/0.mp4": ("video/mp4", b"segment-zero" * 100),
            "https://other.example/seg/1.mp4": ("text/html", b"segment-one"),
        }
        self.chat_replay = Mock(
            side_effect=lambda url, anchors: {"available": url == TWITCH_URL and anchors == [60], "spikes": []},
        )
        self.app = create_app(
            {
                "TESTING": True,
                "VOD_WORK_DIR": work.name,
                "VOD_ALLOWED_ORIGINS": ORIGIN,
                "VOD_USER_DAILY_VODS": 2,
                "VOD_USER_DAILY_BYTES": 256 * 1024,
                "VOD_MAX_DELIVERIES": 3,
                "VOD_USER_MAX_DELIVERIES": 2,
            },
            oauth_client=FakeGoogleOAuth(),
            clock=lambda: self.now,
            channel_catalog=lambda *args, **kwargs: self.channel_catalog(*args, **kwargs),
            chat_replay=self.chat_replay,
            stream_resolver=lambda url: (self.resolve_hook or self.resolve)(url),
            upstream_opener=self.open_upstream,
        )
        self.client = self.app.test_client()
        store = self.app.extensions["account_store"]
        alice = store.upsert_oauth_user("google", "sub-alice", "Alice", "alice@example.com")
        bob = store.upsert_oauth_user("google", "sub-bob", "Bob", "bob@example.com")
        self.alice_token, _ = store.create_session(alice["id"])
        self.bob_token, _ = store.create_session(bob["id"])
        self.alice_headers = {"Authorization": f"Bearer {self.alice_token}", "Origin": ORIGIN}
        self.bob_headers = {"Authorization": f"Bearer {self.bob_token}", "Origin": ORIGIN}

    def resolve(self, url):
        self.resolved.append(url)
        if url.endswith("/99"):
            raise StreamFailure("This VOD was unavailable.")
        return {
            "title": "Big stream", "duration": 3600.0,
            "preview": {"url": PREVIEW, "height": 480, "fps": 30.0}, "scan": {"url": SCAN, "height": None},
        }

    def open_upstream(self, url, byte_range=None):
        self.fetched.append((url, byte_range))
        if url not in self.upstream:
            raise urllib.error.HTTPError(url, 403, "Forbidden", Message(), None)
        upstream = FakeUpstream(url, *self.upstream[url], sized=url not in self.unsized, truncated=url in self.truncated)
        upstream.close_fails = url in self.close_fails
        return upstream

    def post(self, url=TWITCH_URL, headers=None):
        return self.open(url, headers)

    def open(self, url=TWITCH_URL, headers=None, **body):
        return self.client.post("/v1/streams", json=body or {"url": url}, headers=headers or self.alice_headers)

    def test_preflight_and_auth_required(self):
        response = self.client.options("/v1/streams", headers={"Origin": ORIGIN})
        self.assertEqual(response.status_code, 204)
        self.assertEqual(response.headers["Access-Control-Allow-Origin"], ORIGIN)
        self.assertIn("Authorization", response.headers["Access-Control-Allow-Headers"])
        self.assertIn("Range", response.headers["Access-Control-Allow-Headers"])
        denied = self.client.options("/v1/streams", headers={"Origin": "https://example.net"})
        self.assertEqual(denied.status_code, 403)
        self.assertNotIn("Access-Control-Allow-Origin", denied.headers)
        self.assertEqual(self.client.post("/v1/streams", headers={"Origin": ORIGIN}).status_code, 401)
        self.assertEqual(self.client.get("/healthz").status_code, 200)
        self.assertEqual(self.client.post("/v1/library", headers=self.alice_headers).status_code, 405)

    def test_opens_a_stream_without_downloading_and_proxies_a_rewritten_playlist(self):
        self.assertEqual(self.open("https://example.com/videos/1").status_code, 400)
        response = self.open(" https://TWITCH.tv/videos/12345?t=1 ")
        self.assertEqual(response.status_code, 201, response.json)
        data = response.json
        self.assertEqual(self.resolved, [TWITCH_URL])
        self.assertEqual(self.fetched, [])
        self.assertEqual((data["url"], data["title"], data["duration"]), (TWITCH_URL, "Big stream", 3600.0))
        self.assertEqual(data["preview"]["url"], PREVIEW)
        self.assertEqual(data["preview"]["height"], 480)
        self.assertTrue(data["preview"]["proxy"].startswith("/v1/hls/"))
        self.assertTrue(data["preview"]["proxy"].endswith("/index-dvr.m3u8"))
        self.assertEqual(data["usage"]["daily_vods_used"], 1)

        playlist = self.client.get(data["preview"]["proxy"], headers={"Origin": ORIGIN})
        self.assertEqual(playlist.status_code, 200)
        self.assertEqual(playlist.mimetype, "application/vnd.apple.mpegurl")
        self.assertEqual(playlist.headers["Access-Control-Allow-Origin"], ORIGIN)
        lines = playlist.get_data(as_text=True).splitlines()
        self.assertNotIn("cdn.example", playlist.get_data(as_text=True))
        media = [line for line in lines if not line.startswith("#")]
        self.assertEqual(len(media), 2)
        self.assertTrue(all(line.startswith("../") for line in media))
        base = data["preview"]["proxy"].rsplit("/", 2)[0]
        init = next(line for line in lines if line.startswith("#EXT-X-MAP"))
        self.assertIn('URI="../', init)

        segment = self.client.get(f"{base}/{media[0][3:]}", headers={"Origin": ORIGIN, "Range": "bytes=0-99"})
        self.assertEqual(segment.status_code, 200)
        self.assertEqual(segment.mimetype, "video/mp4")
        self.assertEqual(segment.data, b"segment-zero" * 100)
        segment.close()
        self.assertEqual(self.fetched[-1], ("https://cdn.example/vod/480p30/0.mp4", "bytes=0-99"))
        other = self.client.get(f"{base}/{media[1][3:]}", headers={"Range": "items=1"})
        self.assertEqual(other.mimetype, "application/octet-stream")
        other.close()
        self.assertEqual(self.fetched[-1], ("https://other.example/seg/1.mp4", None))

        usage = self.client.get("/v1/auth/me", headers=self.alice_headers).json["usage"]
        self.assertGreater(len(playlist.data), len(PLAYLIST))
        self.assertEqual(usage["daily_bytes_used"], len(playlist.data) + 1200 + len(b"segment-one"))
        self.assertEqual({path.name.split("-")[0] for path in self.work_dir.iterdir() if path.is_file()},
                         {"clipper.db", "stream"})

    def segment_paths(self, proxy, headers=None):
        playlist = self.client.get(proxy, headers=headers or {})
        self.assertEqual(playlist.status_code, 200, playlist.data)
        lines = playlist.get_data(as_text=True).splitlines()
        self.playlist_bytes = len(playlist.data)
        return ["/v1/hls/" + line[3:] for line in lines if not line.startswith("#")], lines

    def test_proxy_grants_are_exact_session_bound_and_inherit_expiry(self):
        proxy = self.open().json["preview"]["proxy"]
        token, name = proxy.removeprefix("/v1/hls/").split("/")
        body, _, mac = token.partition(".")
        forged = body[:-2] + ("AA" if body[-2:] != "AA" else "BB")
        self.assertEqual(self.client.get(f"/v1/hls/{forged}.{mac}/{name}").status_code, 404)
        self.assertEqual(self.client.get(f"/v1/hls/{token}/..").status_code, 404)
        segments, _ = self.segment_paths(proxy)
        fetched = len(self.fetched)
        segment_token = segments[0].split("/")[3]
        for sibling in (f"/v1/hls/{token}/0.mp4", f"/v1/hls/{segment_token}/1.mp4", f"/v1/hls/{token}/missing.mp4"):
            with self.subTest(sibling=sibling):
                self.assertEqual(self.client.get(sibling).status_code, 404)
        self.assertEqual(len(self.fetched), fetched)
        media = self.client.get(segments[0])
        self.assertEqual(media.status_code, 200)
        media.close()
        self.now += GRANT_TTL - 60
        self.assertEqual(self.client.get(segments[0]).status_code, 200)
        self.now += 61
        self.assertEqual(self.client.get(segments[0]).status_code, 404)
        self.assertEqual(self.client.get(proxy).status_code, 404)

    def test_signing_out_revokes_proxy_links(self):
        proxy = self.open().json["preview"]["proxy"]
        segments, _ = self.segment_paths(proxy)
        self.assertEqual(self.client.post("/v1/auth/logout", headers=self.alice_headers).status_code, 204)
        self.assertEqual(self.client.get(proxy).status_code, 404)
        self.assertEqual(self.client.get(segments[0]).status_code, 404)

    def test_daily_limits_reopen_from_library_and_isolation(self):
        first = self.open().json["id"]
        self.assertEqual(self.open(f"https://kick.com/xqc/videos/{KICK_ID}").status_code, 201)
        limited = self.open("https://www.twitch.tv/videos/777")
        self.assertEqual(limited.status_code, 429)
        self.assertIn("daily limit", limited.json["error"])
        reopened = self.open(library_id=first)
        self.assertEqual(reopened.status_code, 201)
        self.assertEqual(reopened.json["id"], first)
        self.assertEqual(self.open(library_id=first, headers=self.bob_headers).status_code, 404)
        self.assertEqual(self.client.get("/v1/library", headers=self.bob_headers).json["library"], [])
        failed = self.open("https://www.twitch.tv/videos/99", headers=self.bob_headers)
        self.assertEqual(failed.status_code, 502)
        self.assertEqual(self.client.get("/v1/auth/me", headers=self.bob_headers).json["usage"]["daily_vods_used"], 0)

    def test_bytes_are_metered_when_sent_even_for_old_library_items(self):
        first = self.open().json["id"]
        self.now += 2 * 24 * 60 * 60
        usage = self.client.get("/v1/auth/me", headers=self.alice_headers).json["usage"]
        self.assertEqual((usage["daily_vods_used"], usage["daily_bytes_used"]), (0, 0))
        proxy = self.open(library_id=first).json["preview"]["proxy"]
        segments, _ = self.segment_paths(proxy)
        segment = self.client.get(segments[0])
        self.assertEqual(len(segment.data), 1200)
        segment.close()
        usage = self.client.get("/v1/auth/me", headers=self.alice_headers).json["usage"]
        self.assertEqual(usage["daily_bytes_used"], self.playlist_bytes + 1200)
        self.upstream["https://cdn.example/vod/480p30/0.mp4"] = ("video/mp4", b"x" * 300 * 1024)
        over = self.client.get(segments[0])
        self.assertEqual(over.status_code, 429)
        self.assertEqual(self.client.get("/v1/auth/me", headers=self.alice_headers).json["usage"]["daily_bytes_used"],
                         self.playlist_bytes + 1200)
        self.unsized.add("https://cdn.example/vod/480p30/0.mp4")
        capped = self.client.get(segments[0])
        self.assertEqual(capped.status_code, 200)
        self.assertEqual(len(capped.data), 256 * 1024 - self.playlist_bytes - 1200)
        capped.close()
        self.assertEqual(self.client.get("/v1/auth/me", headers=self.alice_headers).json["usage"]["daily_bytes_used"],
                         256 * 1024)
        self.assertEqual(self.client.get(segments[0]).status_code, 429)
        reopened = self.open(library_id=first)
        self.assertEqual(reopened.status_code, 429)
        self.assertIn("streaming limit", reopened.json["error"])

    def test_done_writes_are_rate_limited(self):
        for _ in range(60):
            self.client.post("/v1/vod-completion", headers=self.alice_headers, json={"url": TWITCH_URL, "done": False})
        limited = self.client.post("/v1/vod-completion", headers=self.alice_headers, json={"url": TWITCH_URL, "done": False})
        self.assertEqual(limited.status_code, 429)
        bob = self.client.post("/v1/vod-completion", headers=self.bob_headers, json={"url": TWITCH_URL, "done": False})
        self.assertEqual(bob.status_code, 200)

    def test_open_racing_the_channel_watcher_reuses_its_row(self):
        store = self.app.extensions["account_store"]
        owner = store.authenticate_session(self.alice_token)["id"]
        resolve = self.resolve

        def watcher_registers_first(url):
            store.record_vod_start("f" * 32, owner, url, "twitch-12345.mp4", None)
            store.record_vod_update("f" * 32, "ready")
            return resolve(url)

        self.resolve_hook = watcher_registers_first
        opened = self.open()
        self.assertEqual(opened.status_code, 201)
        self.assertEqual((opened.json["id"], opened.json["usage"]["daily_vods_used"]), ("f" * 32, 1))

    def test_encoded_playlist_size_must_fit_the_allowance(self):
        proxy = self.open().json["preview"]["proxy"]
        store = self.app.extensions["account_store"]
        owner = store.authenticate_session(self.alice_token)["id"]
        store.add_transfer_bytes(owner, 256 * 1024 - len(PLAYLIST) - 1)
        self.assertEqual(self.client.get(proxy).status_code, 429)
        self.assertEqual(self.client.get("/v1/auth/me", headers=self.alice_headers).json["usage"]["daily_bytes_used"],
                         256 * 1024 - len(PLAYLIST) - 1)

    def assert_released(self):
        self.assertEqual(self.app.extensions["transfer_budget"].reserved, {})
        self.assertEqual(self.app.extensions["delivery_gate"].active, {})

    def test_settlement_failure_still_releases_the_reservation_and_slot(self):
        segments, _ = self.segment_paths(self.open().json["preview"]["proxy"])
        store = self.app.extensions["account_store"]
        with patch.object(store, "add_transfer_bytes", side_effect=sqlite3.OperationalError("database is locked")):
            response = self.client.get(segments[0])
            self.assertEqual(len(response.data), 1200)
            with self.assertRaises(sqlite3.OperationalError):
                response.close()
        self.assert_released()
        self.assertEqual(self.client.get(segments[0]).status_code, 200)

    def test_upstream_close_failure_still_releases_the_reservation_and_slot(self):
        proxy = self.open().json["preview"]["proxy"]
        segments, _ = self.segment_paths(proxy)
        self.close_fails = {"https://cdn.example/vod/480p30/0.mp4", PREVIEW}
        response = self.client.get(segments[0])
        with self.assertRaises(OSError):
            response.close()
        self.assert_released()
        with self.assertRaises(OSError):
            self.client.get(proxy)
        self.assert_released()

    def test_playlist_head_requests_are_free(self):
        proxy = self.open().json["preview"]["proxy"]
        head = self.client.head(proxy)
        self.assertEqual(head.status_code, 200)
        self.assertEqual(head.data, b"")
        self.assertEqual(self.client.get("/v1/auth/me", headers=self.alice_headers).json["usage"]["daily_bytes_used"], 0)
        self.assert_released()
        self.assertEqual(head.content_length, len(self.client.get(proxy).data))

    def test_old_import_table_is_migrated_to_the_vod_library(self):
        first = self.open().json["id"]
        store = self.app.extensions["account_store"]
        with store._connect() as conn:
            conn.execute("ALTER TABLE vod_library RENAME TO import_usage")
            conn.execute("UPDATE import_usage SET kind = 'import' WHERE kind = 'vod'")
        migrated = type(store)(store.db_path, clock=store.clock)
        with migrated._connect() as conn:
            tables = {row["name"] for row in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
            archives = conn.execute("SELECT sql FROM sqlite_master WHERE name = 'channel_archives'").fetchone()["sql"]
        self.assertIn("vod_library", tables)
        self.assertNotIn("import_usage", tables)
        self.assertIn("vod_library", archives)
        self.assertNotIn("import_usage", archives)
        owner = migrated.authenticate_session(self.alice_token)["id"]
        self.assertEqual([row["id"] for row in migrated.list_user_vods(owner)], [first])

    def test_busy_slots_are_bounded_per_account_and_released_on_truncated_playlists(self):
        proxy = self.open().json["preview"]["proxy"]
        bob_proxy = self.open(headers=self.bob_headers).json["preview"]["proxy"]
        segments, _ = self.segment_paths(proxy)
        held = [self.client.get(segments[0]), self.client.get(segments[1])]
        busy = self.client.get(segments[0])
        self.assertEqual(busy.status_code, 503)
        self.assertEqual(busy.json["code"], "delivery_busy")
        self.assertEqual(self.client.get(bob_proxy).status_code, 200)
        for response in held:
            response.close()
        self.truncated.add(PREVIEW)
        for _ in range(4):
            self.assertEqual(self.client.get(proxy).status_code, 502)
        self.truncated.clear()
        self.assertEqual(self.client.get(proxy).status_code, 200)
        self.assertEqual(self.client.get("/healthz").status_code, 200)

    def test_vod_resolution_is_one_at_a_time_per_account(self):
        started, release = Event(), Event()
        resolve = self.resolve

        def slow(url):
            started.set()
            release.wait(5)
            return resolve(url)

        self.resolve_hook = slow
        results = []
        worker = Thread(target=lambda: results.append(self.open().status_code))
        worker.start()
        self.assertTrue(started.wait(5))
        self.resolve_hook = None
        second = self.open(f"https://kick.com/xqc/videos/{KICK_ID}")
        self.assertEqual((second.status_code, second.json["code"]), (429, "resolve_busy"))
        self.assertEqual(self.open(headers=self.bob_headers).status_code, 201)
        release.set()
        worker.join(5)
        self.assertEqual(results, [201])
        self.assertEqual(self.open(f"https://kick.com/xqc/videos/{KICK_ID}").status_code, 201)

    def test_channel_vods_paginate_and_done_survives_without_leaking_to_other_accounts(self):
        first = Archive("12345", "old", self.now, "First VOD", TWITCH_URL, 42, "https://static-cdn.jtvnw.net/v.jpg")
        second = Archive("54321", "new", self.now, "Second VOD", "https://www.twitch.tv/videos/54321")
        seen = []
        cursor_token = "2942368039|179904|2026-11-27T17:06:16Z|23200"

        def discover(platform, handle, *, catalog, cursor):
            seen.append((platform, handle, catalog, cursor))
            return Snapshot(None, [second] if cursor else [first], None if cursor else cursor_token)

        self.channel_catalog = discover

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
        unopened = self.client.post("/v1/vod-completion", headers=self.alice_headers, json={"url": second.url, "done": True})
        self.assertEqual(unopened.status_code, 404)
        self.assertEqual(self.open(second.url).status_code, 201)
        completion = self.client.post("/v1/vod-completion", headers=self.alice_headers, json={"url": second.url, "done": True})
        self.assertEqual(completion.json["status"], "done")
        next_page = self.client.get(path, query_string={"cursor": cursor_token}, headers=self.alice_headers).json
        self.assertEqual((next_page["vods"][0]["id"], next_page["vods"][0]["status"]), (second.id, "done"))
        self.assertIsNone(next_page["next_cursor"])
        self.assertEqual(seen, [("twitch", "test", True, None), ("twitch", "test", True, cursor_token)])
        self.assertEqual(self.open().status_code, 201)
        self.assertEqual(self.client.get(path, headers=self.alice_headers).json["vods"][0]["status"], "opened")
        canonical = "http://twitch.tv/videos/12345/?t=1h"
        completion = self.client.post("/v1/vod-completion", headers=self.alice_headers, json={"url": canonical, "done": True})
        self.assertEqual(completion.json["status"], "done")
        self.assertEqual(self.client.get(path, headers=self.alice_headers).json["vods"][0]["status"], "done")
        bob_path = f"/v1/channels/{link(self.bob_headers)}/vods"
        self.assertEqual(self.client.get(bob_path, headers=self.bob_headers).json["vods"][0]["status"], "new")
        completion = self.client.post("/v1/vod-completion", headers=self.alice_headers, json={"url": canonical, "done": False})
        self.assertEqual(completion.json["status"], "opened")

    def test_vod_completion_rejects_invalid_requests(self):
        for body in ([], {}, {"url": TWITCH_URL, "done": 1}, {"url": "https://example.com", "done": True}):
            with self.subTest(body=body):
                self.assertEqual(self.client.post("/v1/vod-completion", headers=self.alice_headers, json=body).status_code, 400)
        self.assertEqual(self.client.post("/v1/vod-completion", json={"url": TWITCH_URL, "done": True}).status_code, 401)

    def test_reopening_a_catalog_vod_streams_again_without_a_new_daily_import(self):
        first = self.open()
        again = self.open()
        self.assertEqual(again.status_code, 201)
        self.assertEqual(again.json["id"], first.json["id"])
        self.assertEqual(again.json["usage"]["daily_vods_used"], 1)
        self.assertEqual(self.resolved, [TWITCH_URL, TWITCH_URL])
        bob = self.open(headers=self.bob_headers)
        self.assertNotEqual(bob.json["id"], first.json["id"])

    def test_watcher_reuses_an_earlier_stream_row_for_a_new_archive(self):
        watcher = self.app.extensions["channel_watcher"]
        self.client.post("/v1/channels", headers=self.alice_headers, json={"channel": "https://twitch.tv/test"})
        archive = Archive("12345", "new", self.now + 1, "New stream", TWITCH_URL)
        self.now += 2
        opened = self.open().json["id"]
        watcher.discover = lambda *_: Snapshot(None, [archive])
        watcher.tick()
        watcher.tick()
        history = self.client.get("/v1/library?automatic=1", headers=self.alice_headers).json["library"]
        self.assertEqual([(row["id"], row["auto_title"]) for row in history], [(opened, "New stream")])
        self.assertEqual([row["id"] for row in self.client.get("/v1/library", headers=self.alice_headers).json["library"]],
                         [opened])

    def test_channel_vods_register_without_downloading_and_open_as_streams(self):
        watcher = self.app.extensions["channel_watcher"]
        start = self.now
        archive = Archive("456", "new", start + 60, "New stream", "https://www.twitch.tv/videos/456")
        self.client.post("/v1/channels", headers=self.alice_headers, json={
            "channel": "some_streamer", "platform": "twitch",
        })
        watcher.discover = lambda *_: Snapshot(None, [])
        watcher.tick()
        self.now += 181
        watcher.discover = lambda *_: Snapshot(None, [archive])
        watcher.tick()
        item = self.client.get("/v1/library?automatic=1", headers=self.alice_headers).json["library"][0]
        self.assertEqual((item["status"], item["auto_title"]), ("ready", "New stream"))
        self.assertEqual(self.resolved, [])
        opened = self.open(library_id=item["id"])
        self.assertEqual(opened.status_code, 201)
        self.assertEqual(self.resolved, [archive.url])
        channel = self.client.get("/v1/channels", headers=self.alice_headers).json["channels"][0]
        self.assertEqual(channel["last_vod_url"], archive.url)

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

    def test_automatic_history_filters_manual_opens_before_the_limit(self):
        store = self.app.extensions["account_store"]
        owner = store.authenticate_session(self.alice_token)["id"]
        channel_id, _ = store.link_channel(owner, "twitch", "some_streamer", limit=5)
        archive = Archive("12345", "new", self.now + 1, "New stream", TWITCH_URL)
        self.now += 10
        store.record_channel_check(channel_id, Snapshot(None, [archive]), None)
        archive_id = store.pending_archives()[0]["id"]
        store.record_vod_start("auto-job", owner, TWITCH_URL, "twitch-12345.mp4", archive_id)
        store.record_vod_update("auto-job", "completed")
        for i in range(10):
            self.now += 1
            store.record_vod_start(f"manual-{i}", owner, TWITCH_URL, "twitch-12345.mp4")

        recent = self.client.get("/v1/library", headers=self.alice_headers).json["library"]
        self.assertEqual(len(recent), 10)
        self.assertTrue(all(item["auto_title"] is None for item in recent))
        automatic = self.client.get("/v1/library?automatic=1", headers=self.alice_headers).json["library"]
        self.assertEqual([item["id"] for item in automatic], ["auto-job"])
        self.assertEqual(self.client.get("/v1/library?automatic=1", headers=self.bob_headers).json["library"], [])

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


if __name__ == "__main__":
    unittest.main()
