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
#   - the explicit target rule (the runner claims a target; the agent must
#     not guess and must fail closed when neither target nor payload exists);
#   - the anti-loop label gate (the agent's own label write must not re-trigger).
REQUIRED = {
    "SDLC 15 · Triase issue": [
        "SASARAN (WAJIB — TARGET EKSPLISIT)",
        "## Dispatch Target",
        "tak ada target dispatch",
        "SEBELUM MENULIS",
        "dispatch_id",
        "triage-run-",
        "Sertakan penanda tetap `<!-- sdlc:triase -->`",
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
        # The prompt alone is not enough for the triage owner (#1199): the
        # runner must carry the claim module and the patched main.py.
        if name == "SDLC 15 · Triase issue":
            main = members.get("main.py", b"").decode("utf-8", "replace")
            module = members.get("dispatch_target.py", b"").decode("utf-8", "replace")
            missing = []
            if "dispatch_target.py" not in members:
                missing.append("dispatch_target.py")
            missing += [
                needle
                for needle in ("claim_dispatch_target", "## Dispatch Target")
                if needle not in (main + module)
            ]
            if missing:
                print(f"DRIFT {name} ({listed['id']}): tarball runner missing {missing}")
                failed = True
                continue
        print(f"OK {name} ({listed['id']})")

    return 1 if failed else 0


class _SelfTestBuilder:
    def __init__(self, prompt, tarball, new_prompt=None):
        self.prompt = prompt
        self.tarball = tarball
        self.new_prompt_text = new_prompt

    def new_prompt(self, name, live):
        return live if self.new_prompt_text is None else self.new_prompt_text

    def tarball_members(self, aid):
        return {
            "prompt.txt": self.tarball.encode(),
            "main.py": b"from dispatch_target import claim_dispatch_target\n",
            "dispatch_target.py": b'## Dispatch Target\n',
        }


def self_test():
    """Exercise every exit path of `main` without the live API."""
    prompt = (
        "SASARAN (WAJIB — TARGET EKSPLISIT)\n"
        "Sertakan penanda tetap `<!-- sdlc:triase -->`\n"
        "## Dispatch Target\n"
        "tak ada target dispatch\n"
        "SEBELUM MENULIS dispatch_id\n"
        "triage-run-\n"
        "ANTI-LOOP LABEL triage-gate-\n"
    )
    listing = {"automations": [{"id": "self-test", "name": "SDLC 15 · Triase issue"}]}

    def fake_api(path):
        if path == "":
            return listing
        return {"id": "self-test", "prompt": prompt}

    def missing_api(path):
        return {"automations": []}

    failures = []

    def expect(label, got, want):
        if got != want:
            failures.append(f"{label}: expected {want}, got {got}")

    saved_key = os.environ.pop("OPENHANDS_API_KEY", None)
    try:
        expect(
            "no key",
            main(
                api_func=fake_api,
                builder=_SelfTestBuilder(prompt, prompt),
                require_key=True,
            ),
            2,
        )
    finally:
        if saved_key is not None:
            os.environ["OPENHANDS_API_KEY"] = saved_key

    expect(
        "missing automation",
        main(
            api_func=missing_api,
            builder=_SelfTestBuilder(prompt, prompt),
            require_key=False,
        ),
        1,
    )

    missing_marker = prompt.replace("triage-gate-", "")
    expect(
        "missing marker",
        main(
            api_func=lambda path: (
                listing
                if path == ""
                else {"id": "self-test", "prompt": missing_marker}
            ),
            builder=_SelfTestBuilder(missing_marker, missing_marker),
            require_key=False,
        ),
        1,
    )

    expect(
        "byte drift",
        main(
            api_func=fake_api,
            builder=_SelfTestBuilder(prompt, prompt, new_prompt=prompt + "\n"),
            require_key=False,
        ),
        1,
    )
    expect(
        "stale tarball",
        main(
            api_func=fake_api,
            builder=_SelfTestBuilder(prompt, "stale"),
            require_key=False,
        ),
        1,
    )
    expect(
        "matching",
        main(
            api_func=fake_api,
            builder=_SelfTestBuilder(prompt, prompt),
            require_key=False,
        ),
        0,
    )

    if failures:
        for failure in failures:
            print(f"SELF-TEST FAIL: {failure}", file=sys.stderr)
        return 1
    print("OK self-test")
    return 0


if __name__ == "__main__":
    if "--self-test" in sys.argv:
        sys.exit(self_test())
    sys.exit(main())
