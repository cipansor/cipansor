"""Uji untuk .github/scripts/gate-target.py.

Keputusan "layak ditinjau" diuji tanpa jaringan: `api` disuntikkan sebagai
fungsi yang mengembalikan jawaban tetap, jadi setiap cabang benar-benar
dijalankan, bukan diganti mock.
"""

from __future__ import annotations

import importlib.util
import pathlib
import unittest

SCRIPT = pathlib.Path(__file__).resolve().parents[1] / "gate-target.py"


def load_module():
    spec = importlib.util.spec_from_file_location("gate_target", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


gate = load_module()

REPO = "cipansor/cipansor"
SHA = "a" * 40
OTHER = "b" * 40


def api_from(routes):
    """Jawab berdasarkan awalan path; path tak dikenal adalah kesalahan uji."""

    def api(path):
        matches = [prefix for prefix in routes if path.startswith(prefix)]
        if not matches:
            raise AssertionError(f"path tidak diduga: {path}")
        # The longest prefix wins: `/pulls/7` must not answer `/pulls/7/reviews`.
        return routes[max(matches, key=len)]

    return api


def payload_pull(number=7, sha=SHA, action="review_requested", draft=False):
    return {
        "action": action,
        "repository": {"full_name": REPO},
        "pull_request": {"number": number, "head": {"sha": sha}},
        "_draft": draft,
    }


def green_checks(**overrides):
    """Semua pemeriksaan wajib hijau; `overrides` mengganti sebagian."""
    checks = [
        {"id": index + 1, "name": name, "status": "completed", "conclusion": "success"}
        for index, name in enumerate(gate.REQUIRED_CHECKS)
    ]
    for name, (status, conclusion) in overrides.items():
        checks = [check for check in checks if check["name"] != name]
        checks.append(
            {"id": 99, "name": name, "status": status, "conclusion": conclusion}
        )
    return checks


def routes(number=7, sha=SHA, draft=False, state="open", checks=None, reviews=None):
    if checks is None:
        checks = green_checks()
    return {
        f"/repos/{REPO}/pulls/{number}": {
            "number": number,
            "state": state,
            "draft": draft,
            "head": {"sha": sha},
        },
        f"/repos/{REPO}/commits/{sha}/check-runs": {"check_runs": checks},
        f"/repos/{REPO}/pulls/{number}/reviews": reviews or [],
    }


class MarkerTest(unittest.TestCase):
    def test_foreign_marker_does_not_silence_the_gate(self):
        # Anyone can post a review body carrying the marker; only the bot's own
        # review may count (CWE-345).
        reviews = [
            {
                "user": {"login": "someone"},
                "body": f"<!-- {gate.MARKER.format(pr=7, sha=SHA)} -->",
            }
        ]
        result = gate.decide("workflow_run", payload_pull(action="completed"), "", api_from(routes(reviews=reviews)))
        self.assertFalse(result["skip"], result["reason"])
        self.assertEqual(result["pr"], 7)
        self.assertEqual(result["sha"], SHA)

    def test_bot_marker_skips_the_head(self):
        reviews = [
            {
                "user": {"login": gate.BOT_LOGIN},
                "body": f"<!-- {gate.MARKER.format(pr=7, sha=SHA)} -->",
            }
        ]
        result = gate.decide("workflow_run", payload_pull(action="completed"), "", api_from(routes(reviews=reviews)))
        self.assertTrue(result["skip"])
        self.assertIn("sudah meninjau", result["reason"])


class BotReviewTest(unittest.TestCase):
    def test_marker_only_counts_the_bot(self):
        forged = [{"user": {"login": "someone"}, "body": gate.MARKER.format(pr=7, sha=SHA)}]
        own = [{"user": {"login": gate.BOT_LOGIN}, "body": gate.MARKER.format(pr=7, sha=SHA)}]
        self.assertFalse(gate.has_bot_review(api_from(routes(reviews=forged)), REPO, 7, SHA))
        self.assertTrue(gate.has_bot_review(api_from(routes(reviews=own)), REPO, 7, SHA))

    def test_bot_review_without_marker_counts_by_commit_id(self):
        # pr-lifecycle.sh treats `user.login == gate` and `commit_id == head` as
        # reviewed, marker or not; the gate must agree or it reviews twice.
        reviews = [{"user": {"login": gate.BOT_LOGIN}, "commit_id": SHA, "body": ""}]
        self.assertTrue(gate.has_bot_review(api_from(routes(reviews=reviews)), REPO, 7, SHA))

    def test_bot_review_of_another_commit_does_not_count(self):
        reviews = [{"user": {"login": gate.BOT_LOGIN}, "commit_id": OTHER, "body": ""}]
        self.assertFalse(
            gate.has_bot_review(api_from(routes(reviews=reviews)), REPO, 7, SHA)
        )

    def test_marker_wins_over_a_moved_commit_id(self):
        # The agent read A, the head moved to B, GitHub attached the review to B.
        # The marker names A, so only A is reviewed: B must be reviewed on its own.
        reviews = [
            {
                "user": {"login": gate.BOT_LOGIN},
                "commit_id": OTHER,
                "body": gate.MARKER.format(pr=7, sha=SHA),
            }
        ]
        api = api_from(routes(reviews=reviews))
        self.assertTrue(gate.has_bot_review(api, REPO, 7, SHA))
        self.assertFalse(gate.has_bot_review(api_from(routes(reviews=reviews)), REPO, 7, OTHER))

    def test_marker_for_another_commit_does_not_count(self):
        other = [
            {
                "user": {"login": gate.BOT_LOGIN},
                "body": gate.MARKER.format(pr=7, sha=OTHER),
            }
        ]
        self.assertFalse(gate.has_bot_review(api_from(routes(reviews=other)), REPO, 7, SHA))


class ReadinessTest(unittest.TestCase):
    def test_green_head_is_ready(self):
        result = gate.decide("workflow_run", payload_pull(action="completed"), "", api_from(routes()))
        self.assertFalse(result["skip"], result["reason"])

    def test_pending_required_check_skips(self):
        checks = green_checks(**{"E2E Tests (Chromium)": ("in_progress", None)})
        result = gate.decide("workflow_run", payload_pull(action="completed"), "", api_from(routes(checks=checks)))
        self.assertTrue(result["skip"])
        self.assertIn("belum selesai", result["reason"])

    def test_red_required_check_skips(self):
        checks = green_checks(**{"Tests": ("completed", "failure")})
        result = gate.decide("workflow_run", payload_pull(action="completed"), "", api_from(routes(checks=checks)))
        self.assertTrue(result["skip"])
        self.assertIn("merah", result["reason"])

    def test_missing_required_check_skips(self):
        checks = [c for c in green_checks() if c["name"] != "Security"]
        result = gate.decide("workflow_run", payload_pull(action="completed"), "", api_from(routes(checks=checks)))
        self.assertTrue(result["skip"])
        self.assertIn("belum muncul", result["reason"])

    def test_optional_check_failure_does_not_block(self):
        # `Issue claim` fails on fork PRs and is not a required check; waiting on
        # it would hold the review forever.
        checks = green_checks()
        checks.append(
            {"id": 98, "name": "Issue claim", "status": "completed", "conclusion": "failure"}
        )
        checks.append(
            {"id": 97, "name": "SDLC agent · gerbang", "status": "in_progress", "conclusion": None}
        )
        result = gate.decide("workflow_run", payload_pull(action="completed"), "", api_from(routes(checks=checks)))
        self.assertFalse(result["skip"], result["reason"])

    def test_draft_is_skipped_for_automatic_runs(self):
        result = gate.decide("workflow_run", payload_pull(action="completed"), "", api_from(routes(draft=True)))
        self.assertTrue(result["skip"])
        self.assertIn("draf", result["reason"])

    def test_draft_is_reviewed_when_a_human_asks(self):
        result = gate.decide("pull_request_target", payload_pull(action="review_requested"), "", api_from(routes(draft=True)))
        self.assertFalse(result["skip"], result["reason"])

    def test_head_that_moved_since_ci_skips(self):
        result = gate.decide(
            "workflow_run", payload_pull(sha=OTHER, action="completed"), "", api_from(routes(sha=SHA))
        )
        self.assertTrue(result["skip"])
        self.assertIn("head bergerak", result["reason"])

    def test_closed_pr_skips(self):
        result = gate.decide("workflow_run", payload_pull(action="completed"), "", api_from(routes(state="closed")))
        self.assertTrue(result["skip"])


class ForkTest(unittest.TestCase):
    def test_fork_run_without_pull_requests_resolves_the_unique_pr(self):
        payload = {
            "repository": {"full_name": REPO},
            "workflow_run": {"head_sha": SHA, "pull_requests": []},
        }
        table = routes()
        table[f"/repos/{REPO}/commits/{SHA}/pulls"] = [{"number": 7, "state": "open"}]
        result = gate.decide("workflow_run", payload, "", api_from(table))
        self.assertFalse(result["skip"], result["reason"])
        self.assertEqual(result["pr"], 7)

    def test_ambiguous_commit_skips(self):
        payload = {
            "repository": {"full_name": REPO},
            "workflow_run": {"head_sha": SHA, "pull_requests": []},
        }
        table = {
            f"/repos/{REPO}/commits/{SHA}/pulls": [
                {"number": 7, "state": "open"},
                {"number": 8, "state": "open"},
            ]
        }
        result = gate.decide("workflow_run", payload, "", api_from(table))
        self.assertTrue(result["skip"])
        self.assertIn("tidak menunjuk tepat satu", result["reason"])


if __name__ == "__main__":
    unittest.main()
