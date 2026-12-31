"""Uji unit untuk .github/scripts/sdlc-agent.py.

Dijalankan oleh langkah "Uji skrip agen" di `agent-triage.yml` sebelum agen
memakai token LLM: kesalahan di sini harus gagal cepat, bukan membakar token.
"""

from __future__ import annotations

import importlib.util
import os
import pathlib
import sys
import types
from unittest import TestCase, mock as umock

SCRIPT = pathlib.Path(__file__).resolve().parents[1] / "sdlc-agent.py"


def load_module():
    spec = importlib.util.spec_from_file_location("sdlc_agent", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


sdlc = load_module()


class EnvTest(TestCase):
    def test_unset_uses_default(self):
        with umock.patch.dict(os.environ, {}, clear=True):
            self.assertEqual(sdlc.env("MISSING", "bawaan"), "bawaan")

    def test_empty_uses_default(self):
        # A repository variable that is not set reaches the step as "".
        with umock.patch.dict(os.environ, {"LLM_MODEL": ""}, clear=True):
            self.assertEqual(sdlc.env("LLM_MODEL", "anthropic/model"), "anthropic/model")

    def test_value_wins_over_default(self):
        with umock.patch.dict(os.environ, {"LLM_MODEL": "openai/gpt-5"}, clear=True):
            self.assertEqual(sdlc.env("LLM_MODEL", "anthropic/model"), "openai/gpt-5")

    def test_required_empty_exits(self):
        with umock.patch.dict(os.environ, {"LLM_API_KEY": ""}, clear=True):
            with self.assertRaises(SystemExit):
                sdlc.env("LLM_API_KEY", required=True)


class TargetTest(TestCase):
    def test_issue_number_from_payload(self):
        payload = {
            "repository": {"full_name": "cipansor/cipansor"},
            "issue": {"number": 12},
        }
        self.assertEqual(sdlc.target_of(payload), ("cipansor/cipansor", 12, None))

    def test_manual_dispatch_falls_back_to_env(self):
        # `SDLC_TARGET_NUMBER` is a string; the PR number is a number, and
        # GraphQL rejects a string for `Int!`.
        with umock.patch.dict(os.environ, {"SDLC_TARGET_NUMBER": "77"}, clear=True):
            self.assertEqual(sdlc.target_of({}), ("", 77, None))

    def test_block_carries_head_and_pr_ref(self):
        payload = {
            "repository": {"full_name": "cipansor/cipansor"},
            "pull_request": {"number": 5, "head": {"sha": "abc123"}},
            "action": "review_requested",
            "sender": {"login": "analisaperlengkapan"},
        }
        with umock.patch.dict(os.environ, {"SDLC_PR_REF": "FETCH_HEAD"}, clear=True):
            block = sdlc.target_block(payload)
        self.assertIn("- nomor: 5", block)
        self.assertIn("- head_sha: abc123", block)
        self.assertIn("kode_pr: FETCH_HEAD", block)
        self.assertIn("analisaperlengkapan", block)

    def test_reason_is_carried(self):
        payload = {
            "repository": {"full_name": "cipansor/cipansor"},
            "issue": {"number": 9},
        }
        with umock.patch.dict(
            os.environ, {"SDLC_REASON": "type-conflict:enhancement"}, clear=True
        ):
            block = sdlc.target_block(payload)
        self.assertIn("- alasan: type-conflict:enhancement", block)

    def test_empty_reason_is_omitted(self):
        payload = {
            "repository": {"full_name": "cipansor/cipansor"},
            "issue": {"number": 9},
        }
        with umock.patch.dict(os.environ, {"SDLC_REASON": ""}, clear=True):
            block = sdlc.target_block(payload)
        self.assertNotIn("alasan:", block)

    def test_task_points_at_the_repo_skill(self):
        payload = {
            "repository": {"full_name": "cipansor/cipansor"},
            "issue": {"number": 9},
        }
        with umock.patch.dict(os.environ, {"SDLC_TASK": "triase"}, clear=True):
            self.assertIn(
                ".claude/skills/triase-issue/SKILL.md", sdlc.target_block(payload)
            )
        with umock.patch.dict(os.environ, {"SDLC_TASK": "gerbang"}, clear=True):
            self.assertIn(
                ".claude/skills/tinjau-pr/SKILL.md", sdlc.target_block(payload)
            )
        with umock.patch.dict(os.environ, {"SDLC_TASK": "lain"}, clear=True):
            self.assertNotIn("ikuti_skill", sdlc.target_block(payload))

    def test_no_target_means_no_block(self):
        with umock.patch.dict(os.environ, {}, clear=True):
            self.assertEqual(sdlc.target_block({}), "")


class TargetShaTest(TestCase):
    def test_reviewed_sha_wins_over_the_event_head(self):
        # `workflow_run`/manual dispatch carries no `pull_request`, and a
        # request can resolve a newer head than the event: the pinned commit
        # is the one the agent read, so it is the one the review must use.
        payload = {"repository": {"full_name": "cipansor/cipansor"}, "issue": {"number": 42}}
        with umock.patch.dict(os.environ, {"SDLC_TARGET_SHA": "deadbeef"}, clear=True):
            repo, number, sha = sdlc.target_of(payload)
        self.assertEqual((repo, number, sha), ("cipansor/cipansor", 42, "deadbeef"))

    def test_event_head_is_the_fallback(self):
        payload = {
            "repository": {"full_name": "cipansor/cipansor"},
            "pull_request": {"number": 42, "head": {"sha": "abc123"}},
        }
        with umock.patch.dict(os.environ, {}, clear=True):
            self.assertEqual(sdlc.target_of(payload)[2], "abc123")

    def test_pinned_sha_is_shown_to_the_agent(self):
        payload = {"repository": {"full_name": "cipansor/cipansor"}, "issue": {"number": 42}}
        with umock.patch.dict(
            os.environ,
            {"SDLC_TARGET_SHA": "deadbeef", "SDLC_TASK": "gerbang"},
            clear=True,
        ):
            block = sdlc.target_block(payload, "/tmp/hasil.json")
        self.assertIn("- sha_ditinjau: deadbeef", block)
        self.assertIn("- hasil: /tmp/hasil.json", block)


class RunAgentTest(TestCase):
    def test_llm_key_is_gone_before_the_agent_runs(self):
        # The agent's terminal inherits this process's environment, and issue
        # text is public data. The LLM key must not be reachable from there.
        seen = {}

        class FakeLLM:
            def __init__(self, **kwargs):
                self.model_copy = lambda **update: self

        class FakeAgent:
            def __init__(self, **kwargs):
                pass

        class FakeConversation:
            def __init__(self, **kwargs):
                seen.update(os.environ)

            def send_message(self, message):
                pass

            def run(self):
                pass

            def close(self):
                pass

        sdk = types.ModuleType("openhands.sdk")
        sdk.Agent, sdk.Conversation, sdk.LLM = FakeAgent, FakeConversation, FakeLLM
        preset = types.ModuleType("openhands.tools.preset.default")
        preset.get_default_condenser = lambda **kw: None
        preset.get_default_tools = lambda **kw: []
        modules = {
            "openhands": types.ModuleType("openhands"),
            "openhands.sdk": sdk,
            "openhands.tools": types.ModuleType("openhands.tools"),
            "openhands.tools.preset": types.ModuleType("openhands.tools.preset"),
            "openhands.tools.preset.default": preset,
        }
        with umock.patch.dict(
            os.environ,
            {"LLM_API_KEY": "sk-secret", "GH_TOKEN": "ghs_bot", "LLM_MODEL": "m"},
            clear=True,
        ), umock.patch.dict(sys.modules, modules):
            sdlc.run_agent("prompt")

        self.assertNotIn("LLM_API_KEY", seen)
        self.assertNotIn("OPENHANDS_API_KEY", seen)
        self.assertEqual(seen.get("GH_TOKEN"), "ghs_bot")


class PayloadTest(TestCase):
    def test_empty_payload(self):
        self.assertEqual(sdlc.payload_block({}), "")

    def test_truncates_long_payload(self):
        block = sdlc.payload_block({"body": "x" * (sdlc.PAYLOAD_LIMIT + 500)})
        self.assertIn("(dipotong)", block)
        self.assertLess(len(block), sdlc.PAYLOAD_LIMIT + 200)


if __name__ == "__main__":
    import unittest

    unittest.main()
