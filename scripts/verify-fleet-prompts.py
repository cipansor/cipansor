#!/usr/bin/env python3
"""Verify that the live fleet prompts contain the markers this repo deploys.

`DEPLOY=true` is manual, so a merged prompt fix can sit in the repo while the
cloud keeps running the old prompt. That is exactly how the 2026-11-16 marker
and target fix missed the 2026-11-30 triage run (#1191): the repo required the
`<!-- sdlc:triase -->` marker and a deterministic target, the live prompt did
not. This check reads the prompt back from the API and fails when a managed
marker is missing, so the drift is visible before it produces a wrong run.

Usage:
  OPENHANDS_API_KEY=... python3 scripts/verify-fleet-prompts.py

Exit status: 0 when every managed prompt is converged, 1 on drift or a missing
automation, 2 when the API key is absent.
"""
import json
import os
import sys
import urllib.request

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


def main():
    if not os.environ.get("OPENHANDS_API_KEY"):
        print("OPENHANDS_API_KEY is not set", file=sys.stderr)
        return 2

    listing = api("")
    automations = listing.get("automations") or []
    by_name = {a.get("name"): a for a in automations if isinstance(a, dict)}

    failed = False
    for name, needles in REQUIRED.items():
        listed = by_name.get(name)
        if not listed:
            print(f"MISSING automation: {name}")
            failed = True
            continue
        live = api(f"/{listed['id']}")
        prompt = live.get("prompt") or ""
        missing = [needle for needle in needles if needle not in prompt]
        if missing:
            print(f"DRIFT {name} ({listed['id']}): missing {missing}")
            failed = True
        else:
            print(f"OK {name} ({listed['id']})")

    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
