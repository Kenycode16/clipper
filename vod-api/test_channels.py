import unittest
from unittest.mock import patch

from channels import CATALOG_PAGE_SIZE, kick_snapshot, twitch_snapshot


class DiscoveryTests(unittest.TestCase):
    @patch("channels.get_json")
    def test_twitch_ignores_current_processing_and_restricted_archives(self, get_json):
        def video(vod_id, broadcast, thumbnail="https://example.com/thumb.jpg", restricted=False):
            return {"node": {
                "id": vod_id, "title": "Archive", "broadcastIdentifier": {"id": broadcast},
                "previewThumbnailURL": thumbnail, "lengthSeconds": 100,
                "publishedAt": "2026-12-09T23:00:00Z", "self": {"isRestricted": restricted},
            }}

        get_json.return_value = [
            {"data": {"user": {"id": "1", "stream": {"id": "live"}}}},
            {"data": {"user": {"id": "1", "videos": {"edges": [
                video("123", "live"), video("456", "ended"), video("789", "restricted", restricted=True),
                video("987", "processing", "https://example.com/404_processing_320x180.png"),
            ]}}}},
        ]
        report = twitch_snapshot(None, "clipper")
        self.assertEqual(report.live_broadcast, "live")
        self.assertEqual([vod.url for vod in report.archives], ["https://www.twitch.tv/videos/456"])
        queries = get_json.call_args.kwargs["json"]
        self.assertEqual(queries[1]["variables"]["broadcastType"], "ARCHIVE")

    @patch("channels.get_json")
    def test_twitch_catalog_requests_all_vod_types_and_keeps_pagination_after_filtering(self, get_json):
        thumbnail = "https://static-cdn.jtvnw.net/vod.jpg"
        get_json.return_value = [
            {"data": {"user": {"id": "1", "stream": None}}},
            {"data": {"user": {"id": "1", "videos": {"edges": [
                {"cursor": "first", "node": {"id": "123", "title": "Highlight", "lengthSeconds": 35,
                                             "publishedAt": "2026-12-09T23:00:00Z", "previewThumbnailURL": thumbnail}},
                {"cursor": "next", "node": {"id": "456", "lengthSeconds": 12, "self": {"isRestricted": True}}},
            ], "pageInfo": {"hasNextPage": True}}}}},
        ]
        page = twitch_snapshot(None, "clipper", catalog=True, cursor="previous")
        self.assertEqual(page.next_cursor, "next")
        self.assertEqual([(v.id, v.title, v.duration, v.thumbnail) for v in page.archives],
                         [("123", "Highlight", 35, thumbnail)])
        variables = get_json.call_args.kwargs["json"][1]["variables"]
        self.assertIsNone(variables["broadcastType"])
        self.assertEqual(variables["cursor"], "previous")

    @patch("channels.get_json")
    def test_kick_uses_playback_ids_for_public_ended_archives(self, get_json):
        def video(vod_id, start, live, status="public"):
            return {"id": vod_id, "is_live": live, "status": status, "title": "Archive",
                    "start_time": start, "duration": 1234}

        current = "2026-12-09T23:00:00Z"
        prior = "2026-12-08T23:00:00Z"
        archived_id = "01a25772-e408-7433-a9a7-4fc7a1417baa"
        get_json.side_effect = [
            {"id": 668, "slug": "xqc", "livestream": {"is_live": True, "start_time": current}},
            {"data": [
                video("01a25d3b-8ed0-7caf-8dd1-42e5aed02af5", current, True),
                video("01a25d3b-8ed0-7caf-8dd1-42e5aed02af6", current, False),
                video(archived_id, prior, False),
                video("01a24db9-fbe0-74dd-9cbf-b0f7d4fc49ad", prior, False, "sub_only"),
            ]},
        ]
        report = kick_snapshot(None, "xqc")
        self.assertEqual([vod.url for vod in report.archives], [f"https://kick.com/xqc/videos/{archived_id}"])
        self.assertEqual(get_json.call_args.args[1], "https://web.kick.com/api/v1/channels/668/videos")

    @patch("channels.get_json")
    def test_kick_catalog_pages_the_public_vod_list(self, get_json):
        thumbnail = "https://web.kick.com/api/v1/videos/example/thumbnails/large"
        listing = {"data": [
            {"id": f"01a25772-e408-7433-a9a7-{i:012x}", "is_live": False, "status": "public",
             "start_time": "2026-12-09T23:00:00Z", "title": f"Archive {i}", "duration": 1234,
             "thumbnail": {"src": thumbnail}}
            for i in range(CATALOG_PAGE_SIZE + 1)
        ]}
        channel = {"id": 668, "slug": "xqc", "livestream": None}
        get_json.side_effect = [channel, listing, channel, listing]
        first = kick_snapshot(None, "xqc", catalog=True)
        second = kick_snapshot(None, "xqc", catalog=True, cursor=first.next_cursor)
        self.assertEqual(len(first.archives), CATALOG_PAGE_SIZE)
        self.assertEqual(first.next_cursor, str(CATALOG_PAGE_SIZE))
        self.assertIsNone(second.next_cursor)
        self.assertEqual([(v.title, v.duration, v.thumbnail) for v in second.archives],
                         [(f"Archive {CATALOG_PAGE_SIZE}", 1234, thumbnail)])
