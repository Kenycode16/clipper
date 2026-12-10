import socket
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from streams import (
    StreamFailure,
    UrlSigner,
    load_signing_key,
    open_upstream,
    pick_renditions,
    proxy_path,
    require_public_host,
    rewrite_playlist,
)

BASE = "https://cdn.example/vod/480p30/index-dvr.m3u8"


def addresses(*ips):
    return [(socket.AF_INET6 if ":" in ip else socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, 443)) for ip in ips]


class RenditionTests(unittest.TestCase):
    def test_picks_480p_preview_and_audio_only_scan(self):
        fmt = lambda fid, height, vcodec="avc1", acodec="mp4a", tbr=1: {
            "format_id": fid, "url": f"https://cdn.example/{fid}.m3u8", "protocol": "m3u8_native",
            "height": height, "vcodec": vcodec, "acodec": acodec, "tbr": tbr,
        }
        preview, scan = pick_renditions({"formats": [
            fmt("160p", 160), fmt("360p", 360), fmt("480p", 480), fmt("1080p60", 1080),
            fmt("audio", None, vcodec="none"), {"format_id": "mp4", "url": "https://x/y.mp4", "protocol": "https"},
        ]})
        self.assertEqual((preview["format_id"], scan["format_id"]), ("480p", "audio"))
        preview, scan = pick_renditions({"formats": [fmt("720p", 720), fmt("1080p", 1080)]})
        self.assertEqual((preview["format_id"], scan["format_id"]), ("720p", "720p"))
        with self.assertRaises(StreamFailure):
            pick_renditions({"formats": [fmt("audio", None, vcodec="none")]})


class PlaylistTests(unittest.TestCase):
    def rewrite(self, text):
        return rewrite_playlist(text, BASE, lambda url: f"P({url})")

    def test_rewrites_relative_twitch_and_absolute_kick_media(self):
        out = self.rewrite('#EXTM3U\n#EXT-X-MAP:URI="init-0.mp4"\n#EXTINF:10,\n0.mp4\n#EXTINF:10,\n'
                           "https://stream.kick.com/a/1.ts\n#EXT-X-ENDLIST\n")
        self.assertIn('#EXT-X-MAP:URI="P(https://cdn.example/vod/480p30/init-0.mp4)"', out)
        self.assertIn("P(https://cdn.example/vod/480p30/0.mp4)", out)
        self.assertIn("P(https://stream.kick.com/a/1.ts)", out)

    def test_rejects_unsafe_encrypted_master_and_malformed_playlists(self):
        for text in (
            "not a playlist", "#EXTM3U\n#EXTINF:10,\nhttp://cdn.example/0.ts\n",
            "#EXTM3U\n#EXTINF:10,\nhttps://user:pw@cdn.example/0.ts\n",
            '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k"\n#EXTINF:10,\n0.ts\n',
            "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nlow.m3u8\n",
            '#EXTM3U\n#EXT-X-PRELOAD-HINT:URI="https://evil.example/x"\n#EXTINF:10,\n0.ts\n',
        ):
            with self.subTest(text=text[:40]), self.assertRaises(StreamFailure):
                self.rewrite(text)


class GrantTests(unittest.TestCase):
    def test_grants_are_tamper_proof_scoped_and_expiring(self):
        now = [1000]
        signer = UrlSigner(b"k" * 32, clock=lambda: now[0])
        tokens = {}
        path = proxy_path(signer, "https://cdn.example/vod/480p30/0.mp4", "alice", "job", tokens)
        token, name = path.split("/")
        self.assertEqual(name, "0.mp4")
        self.assertEqual(proxy_path(signer, "https://cdn.example/vod/480p30/1.mp4", "alice", "job", tokens),
                         f"{token}/1.mp4")
        self.assertEqual(signer.verify(token), {"base": "https://cdn.example/vod/480p30/", "owner_id": "alice",
                                                "usage_id": "job"})
        self.assertIsNone(UrlSigner(b"x" * 32).verify(token))
        self.assertIsNone(signer.verify(token[:-1] + ("A" if token[-1] != "A" else "B")))
        exact = proxy_path(signer, "https://cdn.example/m.m3u8?sig=1", "alice", "job", {})
        self.assertEqual(signer.verify(exact.split("/")[0])["base"], "https://cdn.example/m.m3u8?sig=1")
        now[0] += 12 * 60 * 60 + 1
        self.assertIsNone(signer.verify(token))

    def test_signing_key_persists_privately(self):
        with tempfile.TemporaryDirectory() as work:
            key = load_signing_key(Path(work))
            self.assertEqual(len(key), 32)
            self.assertEqual(load_signing_key(Path(work)), key)
            self.assertEqual((Path(work) / "stream-signing.key").stat().st_mode & 0o777, 0o600)


class EgressTests(unittest.TestCase):
    def test_refuses_private_internal_and_non_https_destinations(self):
        for ips in (("10.0.0.1",), ("127.0.0.1",), ("169.254.169.254",), ("fd00::1",), ("::ffff:192.168.1.1",),
                    ("93.184.216.34", "172.16.0.5")):
            with self.subTest(ips=ips), patch("socket.getaddrinfo", return_value=addresses(*ips)):
                with self.assertRaises(StreamFailure):
                    require_public_host("cdn.example")
        with patch("socket.getaddrinfo", return_value=addresses("93.184.216.34")):
            require_public_host("cdn.example")
        for url in ("http://cdn.example/a.ts", "https://user:pw@cdn.example/a.ts", "file:///etc/passwd"):
            with self.subTest(url=url), self.assertRaises(StreamFailure):
                open_upstream(url)
        with patch("socket.getaddrinfo", return_value=addresses("10.1.2.3")), self.assertRaises(StreamFailure):
            open_upstream("https://cdn.example/a.ts")


if __name__ == "__main__":
    unittest.main()
