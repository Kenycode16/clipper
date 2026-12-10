import json
import unittest
from datetime import datetime
from threading import Event
from time import monotonic
from unittest.mock import Mock, patch

from curl_cffi import CurlOpt

from channels import MAX_RESPONSE_BYTES, TwitchBaseIE, YoutubeDL, requests
from chat_replay import (
    ReplayBudget, ReplayBusy, ReplayDeadlineExceeded, ReplaySession, chat_spikes, fetch_chat_replay,
    kick_window, replay_json, twitch_window,
)

TWITCH_URL = "https://www.twitch.tv/videos/12345"
KICK_ID = "ccc6eadf-b085-439b-8a69-9897830a348d"
KICK_URL = f"https://kick.com/xqc/videos/{KICK_ID}"


def comment(id, second, *fragments):
    return {"cursor": str(id), "node": {
        "id": id, "contentOffsetSeconds": second, "message": {"fragments": fragments},
    }}


def upstream_response(body=None, status=200):
    response = Mock(status_code=status)
    response.iter_content.return_value = [json.dumps(body).encode()]
    return response


class ChatReplayTests(unittest.TestCase):
    def test_twitch_replay_uses_default_client_id_without_loading_extractors(self):
        with YoutubeDL() as ydl:
            client_id = TwitchBaseIE(ydl)._CLIENT_ID
        page = {"data": {"video": {"comments": {
            "edges": [comment(1, 12, {"text": "POG"})], "pageInfo": {"hasNextPage": False},
        }}}}

        with patch("chat_replay.YoutubeDL", wraps=YoutubeDL) as downloader, \
                patch.dict("chat_replay.UPSTREAM_BUDGETS", twitch=ReplayBudget()), \
                patch.object(requests.Session, "request", return_value=upstream_response(page)) as fetch:
            replay = fetch_chat_replay(TWITCH_URL, [15])

        self.assertEqual(replay, {"available": True, "spikes": []})
        downloader.assert_called_once_with(auto_init=False)
        fetch.assert_called_once()
        self.assertEqual(fetch.call_args.kwargs["headers"], {"Client-ID": client_id})

    def test_twitch_pagination_shares_a_budget_across_replays(self):
        page = {"data": {"video": {"comments": {
            "edges": [comment(1, 10, {"text": "POG"})], "pageInfo": {"hasNextPage": True},
        }}}}
        with patch.dict("chat_replay.UPSTREAM_BUDGETS", twitch=ReplayBudget(limit=3)), \
                patch.object(requests.Session, "request", side_effect=lambda **_: upstream_response(page)) as fetch:
            self.assertEqual(fetch_chat_replay(TWITCH_URL, [20]), {"available": True, "spikes": []})
            self.assertEqual(fetch.call_count, 3)
            with self.assertRaises(ReplayBusy):
                fetch_chat_replay(TWITCH_URL, [20])
            self.assertEqual(fetch.call_count, 3)

    def test_kick_metadata_and_message_requests_use_one_budget(self):
        responses = [
            upstream_response({"slug": "xqc", "id": 668}),
            upstream_response({"data": {"id": KICK_ID, "status": "public", "is_live": False,
                                        "start_time": "2026-12-09T23:55:14Z", "duration": 120}}),
            upstream_response({"data": {"messages": []}}),
        ]
        with patch.dict("chat_replay.UPSTREAM_BUDGETS", kick=ReplayBudget(limit=3)), \
                patch.object(requests.Session, "request", side_effect=responses) as fetch:
            with self.assertRaises(ReplayBusy):
                fetch_chat_replay(KICK_URL, [20])
            self.assertEqual(fetch.call_count, 3)
            self.assertTrue(fetch.call_args.kwargs["url"].endswith("/668/messages"))

    def test_provider_backoff_stops_replays_and_expires_without_blocking_other_provider(self):
        limited = upstream_response(status=429)
        not_found = upstream_response(status=404)
        now = 100
        with patch("chat_replay.monotonic", side_effect=lambda: now), \
                patch.dict("chat_replay.UPSTREAM_BUDGETS", twitch=ReplayBudget(), kick=ReplayBudget()), \
                patch.object(requests.Session, "request", side_effect=[limited, not_found, not_found]) as fetch:
            with self.assertRaises(ReplayBusy):
                fetch_chat_replay(TWITCH_URL, [20])
            limited.close.assert_called_once_with()
            with self.assertRaises(ReplayBusy):
                fetch_chat_replay(TWITCH_URL, [20])
            self.assertEqual(fetch.call_count, 1)
            self.assertEqual(fetch_chat_replay(KICK_URL, [20]), {"available": False, "spikes": []})
            now += 60
            self.assertEqual(fetch_chat_replay(TWITCH_URL, [20]), {"available": False, "spikes": []})
            self.assertEqual(fetch.call_count, 3)

    def test_streaming_transfer_is_capped_by_overall_replay_deadline(self):
        now = 100
        timeouts = []

        def request(session, **options):
            self.assertTrue(options["stream"])
            self.assertFalse(options["allow_redirects"])
            timeouts.append(session.curl_options[CurlOpt.TIMEOUT_MS])
            return upstream_response({})

        with patch("chat_replay.monotonic", side_effect=lambda: now), \
                patch.object(requests.Session, "request", autospec=True, side_effect=request), \
                ReplaySession(ReplayBudget(), 120, Event()) as session:
            replay_json(session, TWITCH_URL, method="POST")
            now = 119.5
            replay_json(session, TWITCH_URL, method="POST")
            now = 120
            with self.assertRaises(ReplayDeadlineExceeded):
                replay_json(session, TWITCH_URL, method="POST")
        self.assertEqual(timeouts, [3000, 500])

    def test_replay_cannot_complete_after_the_overall_deadline(self):
        now = 100

        def request(**_):
            nonlocal now
            now += 20
            return upstream_response(status=404)

        with patch("chat_replay.monotonic", side_effect=lambda: now), \
                patch.dict("chat_replay.UPSTREAM_BUDGETS", twitch=ReplayBudget()), \
                patch.object(requests.Session, "request", side_effect=request) as fetch:
            with self.assertRaises(ReplayDeadlineExceeded):
                fetch_chat_replay(TWITCH_URL, [20])
        self.assertEqual(fetch.call_count, 1)

    def test_replay_retains_streamed_response_size_cap(self):
        response = upstream_response({})
        response.iter_content.return_value = [b" " * MAX_RESPONSE_BYTES, b" "]
        with patch.object(requests.Session, "request", return_value=response), \
                ReplaySession(ReplayBudget(), monotonic() + 20, Event()) as session:
            with self.assertRaisesRegex(ValueError, "response was too large"):
                replay_json(session, TWITCH_URL, method="POST")
        response.close.assert_called_once_with()

    def test_twitch_follows_cursor_and_filters_to_window(self):
        def page(edges):
            return {"data": {"video": {"comments": {"edges": edges, "pageInfo": {"hasNextPage": True}}}}}

        with patch("chat_replay.replay_json", side_effect=[
            page([comment(0, 0), comment(1, 12, {"text": "clip "}, {"text": "it"})]),
            page([comment(1, 12), comment(2, 13, {"text": "other", "emote": {"emoteID": "1"}}), comment(3, 30)]),
        ]) as fetch:
            self.assertEqual(list(twitch_window(None, "client", "123", 10, 30)), [(12, True), (13, True)])
        self.assertEqual(fetch.call_args_list[0].kwargs["json"]["variables"], {"videoID": "123", "contentOffsetSeconds": 10})
        self.assertEqual(fetch.call_args_list[1].kwargs["json"]["variables"], {"videoID": "123", "cursor": "1"})

    def test_twitch_keeps_collected_messages_at_the_page_cap(self):
        pages = [{"data": {"video": {"comments": {
            "edges": [comment(i, i, {"text": "POG"})], "pageInfo": {"hasNextPage": True},
        }}}} for i in (10, 11, 12)]
        with patch("chat_replay.replay_json", side_effect=pages) as fetch:
            self.assertEqual(list(twitch_window(None, "client", "123", 10, 30)), [(10, True), (11, True), (12, True)])
        self.assertEqual(fetch.call_count, 3)

    def test_kick_translates_wall_time_and_excludes_adjacent_windows(self):
        def message(id, second, text):
            return {"id": id, "created_at": f"2026-12-09T23:56:{second:02}Z", "content": text}

        with patch("chat_replay.replay_json", return_value={"data": {"messages": [
            message(1, 13, "POG"), message(2, 14, "[emote:12:GG]"), message(2, 14, "duplicate"),
            message(3, 18, "normal chat"), message(4, 19, "outside"),
        ]}}) as fetch:
            start = datetime.fromisoformat("2026-12-09T23:55:14Z")
            self.assertEqual(list(kick_window(None, (668, start, 250), 60)), [(60, True), (64, False)])
        self.assertEqual(fetch.call_args.args[1], "https://kick.com/api/v2/channels/668/messages")
        self.assertEqual(fetch.call_args.kwargs["params"], {"start_time": "2026-12-09T23:56:14Z"})

    def test_rate_spike_beats_flat_chat_and_corrects_reaction_lag(self):
        self.assertIsNone(chat_spikes([(i, False) for i in range(20) for _ in range(3)], 0, 20))
        self.assertIsNone(chat_spikes([(10, True)], 0, 20))
        messages = [(i, False) for i in range(20)] + [(i, True) for i in (11, 12, 13) for _ in range(4)]
        spike = chat_spikes(messages, 0, 20)
        self.assertEqual(spike["time"], 9)
        self.assertGreater(spike["end"], spike["time"])
        self.assertEqual(spike["messages"], 15)
        self.assertEqual(spike["strength"], 1)

    def test_kick_tail_does_not_treat_time_after_the_vod_as_silent_chat(self):
        start = datetime.fromisoformat("2026-12-09T23:55:14Z")
        counts = [3, 6, 2, 6, 3, 5, 5, 6]

        def read_page(session, metadata, offset):
            self.assertLess(offset, len(counts))
            return [(second, False) for second in range(offset, min(offset + 5, len(counts))) for _ in range(counts[second])]

        with patch("chat_replay.kick_metadata", return_value=(668, start, len(counts))), \
                patch("chat_replay.kick_window", side_effect=read_page):
            replay = fetch_chat_replay("https://kick.com/xqc/videos/example", [4])
        self.assertEqual(replay, {"available": True, "spikes": []})
