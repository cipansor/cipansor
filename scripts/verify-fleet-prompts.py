#!/usr/bin/env python3
"""Verify that the live fleet prompts match what this repo deploys.

`DEPLOY=true` is manual, so a merged prompt fix can sit in the repo while the
cloud keeps running the old prompt. That is exactly how the 2026-11-16 marker
and target fix missed the 2026-11-30 triage run (#1191): the repo required the
`<!-- sdlc:triase -->` marker and a deterministic target, the live prompt did
not. The reverse drift is just as dangerous: a live prompt newer than the repo's
`TAILS` is silently downgraded by the next `DEPLOY=true` (#1195 review). This
check reads each managed prompt back and requires both the markers and the
builder's byte-for-byte output, so either direction is visible before it
produces a wrong run.

Usage:
  OPENHANDS_API_KEY=... python3 scripts/verify-fleet-prompts.py

Exit status: 0 when every managed prompt is converged, 1 on drift or a missing
automation, 2 when the API key is absent.
"""
import importlib.util
import json
import os
import sys
import urllib.request
from pathlib import Path

API = "https://app.all-hands.dev/api/automation/v1"
# The prompt markers that a converged SDLC 15 must carry. Each one is a fix that
# was merged but could otherwise stay only in the repo:
#   - the marker rule (a non-final triage comment must carry the marker);
#   - the deterministic target rule (payload-less runs must not guess);
#   - the KV target mailbox (the dispatch names no issue);
#   - the anti-loop label gate (the agent's own label write must not re-trigger).
REQUIRED = {
    "SDLC 15 · Triase issue": [
        "SASARAN (WAJIB saat payload kosong)",
        "Sertakan penanda tetap `<!-- sdlc:triase -->`",
        "triage-target-",
        "claimed_by",
        "claimed_at",
        "if_version",
        "run_at",
        "ANTI-LOOP LABEL",
        "triage-gate-",
    ],
}


def api(path):
    req = urllib.request.Request(
        f"{API}{path}",
        headers={"Authorization": f"Bearer {os.environ['OPENHANDS_API_KEY']}"},
    )
    with urllib.request.urlopen(req, timeout=30) as response:
        return json.load(response)


def load_builder():
    spec = importlib.util.spec_from_file_location(
        "deploy_sdlc_agents", Path(__file__).with_name("deploy-sdlc-agents.py")
    )
    if spec is None or spec.loader is None:
        raise RuntimeError("deploy-sdlc-agents.py is not importable")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def main(api_func=api, builder=None, require_key=True):
    if require_key and not os.environ.get("OPENHANDS_API_KEY"):
        print("OPENHANDS_API_KEY is not set", file=sys.stderr)
        return 2

    if builder is None:
        try:
            builder = load_builder()
        except Exception as exc:  # a broken builder must fail the check, not pass it
            print(f"could not load deploy-sdlc-agents.py: {exc}")
            return 1

    listing = api_func("")
    automations = listing.get("automations") or []
    by_name = {a.get("name"): a for a in automations if isinstance(a, dict)}

    failed = False
    for name, needles in REQUIRED.items():
        listed = by_name.get(name)
        if not listed:
            print(f"MISSING automation: {name}")
            failed = True
            continue
        live = api_func(f"/{listed['id']}")
        prompt = live.get("prompt") or ""
        missing = [needle for needle in needles if needle not in prompt]
        if missing:
            print(f"DRIFT {name} ({listed['id']}): missing {missing}")
            failed = True
            continue
        try:
            expected = builder.new_prompt(name, prompt)
        except Exception as exc:
            print(f"DRIFT {name} ({listed['id']}): builder failed: {exc}")
            failed = True
            continue
        if expected != prompt:
            print(
                f"DRIFT {name} ({listed['id']}): live prompt differs from "
                "scripts/deploy-sdlc-agents.py output; the next DEPLOY=true would "
                "overwrite the live prompt"
            )
            failed = True
            continue
        # `DEPLOY=true` updates both the API field and `prompt.txt` inside the
        # runner tarball. Checking only the field would call a half-updated
        # automation converged, so compare the tarball copy too (#1195 review).
        try:
            members = builder.tarball_members(listed["id"])
            tarball_prompt = members.get("prompt.txt", b"").decode("utf-8", "replace")
        except Exception as exc:
            print(f"DRIFT {name} ({listed['id']}): could not read tarball prompt.txt: {exc}")
            failed = True
            continue
        if tarball_prompt != prompt:
            print(
                f"DRIFT {name} ({listed['id']}): tarball prompt.txt differs from "
                "the API prompt; DEPLOY=true did not update both copies"
            )
            failed = True
            continue
        print(f"OK {name} ({listed['id']})")

    return 1 if failed else 0


class _SelfTestBuilder:
    def __init__(self, prompt, tarball):
        self.prompt = prompt
        self.tarball = tarball

    def new_prompt(self, name, live):
        return live

    def tarball_members(self, aid):
        return {"prompt.txt": self.tarball.encode()}


def self_test():
    """Prove `main` rejects a stale tarball even when the API prompt matches."""
    prompt = (
        "SASARAN (WAJIB saat payload kosong)\n"
        "Sertakan penanda tetap `<!-- sdlc:triase -->`\n"
        "triage-target- claimed_by claimed_at if_version run_at\n"
        "ANTI-LOOP LABEL triage-gate-\n"
    )
    listing = {"automations": [{"id": "self-test", "name": "SDLC 15 · Triase issue"}]}

    def fake_api(path):
        if path == "":
            return listing
        return {"id": "self-test", "prompt": prompt}

    stale = main(api_func=fake_api, builder=_SelfTestBuilder(prompt, "stale"), require_key=False)
    if stale != 1:
        print("SELF-TEST FAIL: stale tarball was accepted", file=sys.stderr)
        return 1
    matching = main(
        api_func=fake_api, builder=_SelfTestBuilder(prompt, prompt), require_key=False
    )
    if matching != 0:
        print("SELF-TEST FAIL: matching tarball was rejected", file=sys.stderr)
        return 1
    print("OK self-test")
    return 0


if __name__ == "__main__":
    if "--self-test" in sys.argv:
        sys.exit(self_test())
    sys.exit(main())
