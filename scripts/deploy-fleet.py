"""Create the Cipansor automation fleet from ``cipansor/cipansor-bot``.

The fleet source (runner + prompts) lives in ``cipansor/cipansor-bot``; this
script makes the account's automations point at it. It is idempotent: an
automation is created only when no live automation carries its name, so a later
run updates the source ``ref`` instead of duplicating it.

The plugin-spec contract (``POST /api/automation/v1/plugin-spec``) is the
supported way to create an automation whose code is a git repository: the
service fetches the plugin at run time and runs its entrypoint inside the
sandbox, so what the repository says is what executes.

Env: OPENHANDS_API_KEY (Automation builder level), FLEET_REF (default ``main``),
     DRY (``1`` to print the plan without writing).
"""

from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.request

API = "https://app.all-hands.dev/api/automation/v1"
KEY = os.environ.get("OPENHANDS_API_KEY", "")
FLEET_SOURCE = "github:cipansor/cipansor-bot"
FLEET_REF = os.environ.get("FLEET_REF", "main")
DRY = os.environ.get("DRY", "").lower() in ("1", "true", "yes")

# Neither automation runs on its own yet: the trigger is a date that never
# fires, and a maintainer flips it after the canary run proves the runner. The
# triage bridge and pr-lifecycle dispatch by id, which ignores the cron.
PARKED_TRIGGER = {"type": "cron", "schedule": "0 0 1 1 *", "timezone": "UTC"}

TASKS = (
    {"name": "SDLC 15 · Triase issue", "task": "triase"},
    {"name": "SDLC 18 · Gerbang tinjau PR", "task": "gerbang"},
)


def req(method: str, path: str, data: dict | None = None) -> dict:
    body = None if data is None else json.dumps(data).encode()
    headers = {"Authorization": f"Bearer {KEY}"}
    if body is not None:
        headers["Content-Type"] = "application/json"
    request = urllib.request.Request(
        f"{API}{path}", data=body, method=method, headers=headers
    )
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            payload = response.read()
            return json.loads(payload or b"{}")
    except urllib.error.HTTPError as error:
        detail = error.read().decode("utf-8", "replace")
        raise SystemExit(f"{method} {path} failed: HTTP {error.code} {detail[:600]}")


def live_automations() -> dict[str, dict]:
    return {a["name"]: a for a in req("GET", "/").get("automations", [])}


def create(task: dict) -> str:
    payload = {
        "name": task["name"],
        "plugin": {"source": FLEET_SOURCE, "ref": FLEET_REF},
        "config": {"task": task["task"]},
        "trigger": PARKED_TRIGGER,
        "timeout": 1800,
        "enabled": True,
    }
    if DRY:
        print(f"    would create {task['name']} from {FLEET_SOURCE}@{FLEET_REF}")
        return ""
    created = req("POST", "/plugin-spec", payload)
    aid = created.get("id", "")
    print(f"    created {task['name']}: {aid}")
    return aid


def bind_automation_id(aid: str, task: dict) -> None:
    """Store the id in the plugin config so the runner can claim its KV target."""
    config = {"task": task["task"], "automation_id": aid}
    for attempt in ({"plugin_spec": {"config": config}}, {"config": config}):
        try:
            req("PATCH", f"/{aid}", attempt)
            print(f"    config bound: {json.dumps(config)}")
            return
        except SystemExit as error:
            print(f"    config patch rejected ({error}); trying the next shape")
    print("    WARNING: could not store automation_id; the KV claim will fail closed")


def show(aid: str) -> None:
    auto = req("GET", f"/{aid}")
    keep = {
        key: auto.get(key)
        for key in ("id", "name", "enabled", "timeout", "trigger", "entrypoint", "repos")
    }
    print("    live: " + json.dumps(keep, ensure_ascii=False)[:800])
    print("    plugin_spec: " + json.dumps(auto.get("plugin_spec", {}), ensure_ascii=False)[:400])


def main() -> int:
    if not KEY:
        raise SystemExit("OPENHANDS_API_KEY is not set")
    live = live_automations()
    print(f"{len(live)} live automation(s); fleet source {FLEET_SOURCE}@{FLEET_REF}")
    for task in TASKS:
        existing = live.get(task["name"])
        if existing:
            print(f"  {task['name']}: exists as {existing['id']}")
            show(existing["id"])
            continue
        print(f"  {task['name']}: missing")
        aid = create(task)
        if aid:
            bind_automation_id(aid, task)
            show(aid)
    return 0


if __name__ == "__main__":
    sys.exit(main())
