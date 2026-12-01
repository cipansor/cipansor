"""Claim the triage dispatch target that the issue-triage bridge queued.

The bridge writes one KV entry per dispatch, ``triage-target-<issue>``, because
``POST /automation/v1/<id>/dispatch`` carries no request body.  The agent
sandbox cannot read that store: the runner process holds
``OPENHANDS_API_KEY``, but the agent terminal does not inherit it.  This module
therefore runs inside the runner (before the agent prompt is sent), claims one
target atomically with ``if_version``, and returns it so the runner can append a
``## Dispatch Target`` block to the prompt.

It is copied into the automation tarball by ``deploy-sdlc-agents.py`` as
``dispatch_target.py``; the runner calls ``claim_dispatch_target()`` before
``_build_prompt()`` and ``release_dispatch_target()`` after the conversation.
"""

from __future__ import annotations

import atexit
import json
import os
import secrets
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

API_ROOT = "https://app.all-hands.dev/api/automation/v1"
AUTOMATION_ID = "__TRIAGE_AUTOMATION_ID__"
CLAIM_TTL_SECONDS = 1800
TARGET_MAX_AGE_SECONDS = 7200
TARGET_PREFIX = "triage-target-"
_CLAIM: dict[str, Any] | None = None
_ATEXIT_REGISTERED = False


class TargetClaimError(RuntimeError):
    """The run has no claimable target and must fail closed."""


def _api_root(api_url: str | None = None) -> str:
    root = (api_url or os.environ.get("OPENHANDS_CLOUD_API_URL") or "").rstrip("/")
    return f"{root}/api/automation/v1" if root else API_ROOT


def _request(
    method: str,
    path: str,
    *,
    api_key: str,
    api_url: str | None = None,
    payload: dict[str, Any] | None = None,
) -> tuple[int, Any]:
    data = None if payload is None else json.dumps(payload).encode()
    request = urllib.request.Request(
        f"{_api_root(api_url)}{path}",
        data=data,
        method=method,
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            raw = response.read()
            try:
                return response.status, json.loads(raw or b"{}")
            except json.JSONDecodeError:
                return response.status, {}
    except urllib.error.HTTPError as exc:
        raw = exc.read()
        try:
            body = json.loads(raw or b"{}")
        except json.JSONDecodeError:
            body = {}
        return exc.code, body
    except urllib.error.URLError as exc:
        raise TargetClaimError(f"target store unreachable: {exc}") from exc


def _event_issue(event_payload: dict[str, Any] | None) -> int | None:
    if not isinstance(event_payload, dict):
        return None
    event = event_payload.get("event")
    if not isinstance(event, dict):
        event = event_payload
    issue = event.get("issue")
    if not isinstance(issue, dict):
        return None
    try:
        number = int(issue.get("number"))
    except (TypeError, ValueError):
        return None
    return number if number > 0 else None


def _target_keys(api_key: str, automation_id: str, api_url: str | None) -> list[str]:
    query = urllib.parse.urlencode(
        {"prefix": TARGET_PREFIX, "limit": 100, "automation_id": automation_id}
    )
    status, body = _request("GET", f"/kv?{query}", api_key=api_key, api_url=api_url)
    if status != 200 or not isinstance(body, dict):
        raise TargetClaimError(f"could not list triage targets (HTTP {status})")
    keys = body.get("keys")
    if not isinstance(keys, list):
        raise TargetClaimError("target store returned no key list")
    return [str(key) for key in keys if str(key).startswith(TARGET_PREFIX)]


def _read_target(
    key: str, api_key: str, automation_id: str, api_url: str | None
) -> tuple[dict[str, Any], int] | None:
    query = urllib.parse.urlencode({"meta": "true", "automation_id": automation_id})
    status, body = _request(
        "GET", f"/kv/{urllib.parse.quote(key, safe='')}?{query}", api_key=api_key, api_url=api_url
    )
    if status == 404:
        return None
    if status != 200 or not isinstance(body, dict):
        raise TargetClaimError(f"could not read target {key} (HTTP {status})")
    value = body.get("value")
    version = body.get("version")
    if not isinstance(value, dict) or not isinstance(version, int):
        raise TargetClaimError(f"target {key} has an invalid value/version")
    return value, version


def _write_target(
    key: str,
    value: dict[str, Any],
    version: int,
    api_key: str,
    automation_id: str,
    api_url: str | None,
) -> bool:
    query = urllib.parse.urlencode(
        {"if_version": version, "automation_id": automation_id}
    )
    status, _ = _request(
        "PUT",
        f"/kv/{urllib.parse.quote(key, safe='')}?{query}",
        api_key=api_key,
        api_url=api_url,
        payload=value,
    )
    if status == 409:
        return False
    if status not in (200, 201):
        raise TargetClaimError(f"could not claim target {key} (HTTP {status})")
    return True


def claim_dispatch_target(
    *,
    event_payload: dict[str, Any] | None = None,
    api_key: str | None = None,
    api_url: str | None = None,
    automation_id: str | None = None,
    run_id: str | None = None,
    now: int | None = None,
    wait_seconds: int = 0,
) -> dict[str, Any] | None:
    """Claim one queued target, or return ``None`` for a native event payload.

    Raises ``TargetClaimError`` when a payload-less run has no claimable target:
    guessing is the bug this module exists to stop (fail closed).
    """
    global _CLAIM, _ATEXIT_REGISTERED

    if _CLAIM is not None:
        return _CLAIM
    event_payload = event_payload if event_payload is not None else _parse_event_payload()
    if _event_issue(event_payload) is not None:
        return None
    api_key = api_key or os.environ.get("OPENHANDS_API_KEY", "")
    if not api_key:
        raise TargetClaimError("OPENHANDS_API_KEY is not available to the runner")
    automation_id = automation_id or AUTOMATION_ID
    run_id = run_id or os.environ.get("AUTOMATION_RUN_ID") or ""
    now = int(time.time()) if now is None else now

    deadline = now + max(0, wait_seconds)
    while True:
        candidates: list[tuple[int, str]] = []
        for key in _target_keys(api_key, automation_id, api_url):
            read = _read_target(key, api_key, automation_id, api_url)
            if read is None:
                continue
            value, _ = read
            try:
                issue = int(value.get("issue"))
            except (TypeError, ValueError):
                continue
            if issue <= 0:
                continue
            at = value.get("at")
            if isinstance(at, (int, float)) and now - int(at) > TARGET_MAX_AGE_SECONDS:
                continue
            claimed_at = value.get("claimed_at")
            if value.get("claimed_by") and isinstance(claimed_at, (int, float)):
                if now - int(claimed_at) < CLAIM_TTL_SECONDS:
                    continue
            candidates.append((int(at) if isinstance(at, (int, float)) else 0, key))

        for _, key in sorted(candidates):
            read = _read_target(key, api_key, automation_id, api_url)
            if read is None:
                continue
            value, version = read
            token = secrets.token_hex(8)
            claimed = dict(value)
            claimed.update({"claimed_by": token, "claimed_at": now, "claimed_run_id": run_id})
            if not _write_target(key, claimed, version, api_key, automation_id, api_url):
                continue
            _CLAIM = {
                "key": key,
                "issue": int(claimed["issue"]),
                "reason": str(claimed.get("reason") or ""),
                "dispatch_id": str(claimed.get("dispatch_id") or key),
                "claimed_at": now,
                "claimed_run_id": run_id,
                "claim_version": version + 1,
                "claim_token": token,
            }
            if not _ATEXIT_REGISTERED:
                atexit.register(release_dispatch_target)
                _ATEXIT_REGISTERED = True
            print(
                "[triage-target] claimed "
                f"issue=#{_CLAIM['issue']} key={key} version={version + 1} "
                f"dispatch_id={_CLAIM['dispatch_id']} run={run_id or '-'}",
                flush=True,
            )
            return _CLAIM

        if now >= deadline:
            raise TargetClaimError(
                "no claimable triage-target key for this payload-less run; refusing to guess"
            )
        time.sleep(min(2, deadline - now))
        now = int(time.time())


def release_dispatch_target() -> None:
    """Delete this run's claim after the conversation, if it still owns it."""
    global _CLAIM
    claim = _CLAIM
    if claim is None:
        return
    _CLAIM = None
    api_key = os.environ.get("OPENHANDS_API_KEY", "")
    if not api_key:
        return
    automation_id = AUTOMATION_ID
    try:
        read = _read_target(claim["key"], api_key, automation_id, None)
        if read is None:
            return
        value, _ = read
        if value.get("claimed_by") != claim["claim_token"]:
            return
        query = urllib.parse.urlencode({"automation_id": automation_id})
        status, _ = _request(
            "DELETE",
            f"/kv/{urllib.parse.quote(claim['key'], safe='')}?{query}",
            api_key=api_key,
        )
        print(
            f"[triage-target] released key={claim['key']} issue=#{claim['issue']} "
            f"dispatch_id={claim.get('dispatch_id') or '-'} HTTP={status}",
            flush=True,
        )
    except Exception:
        # TTL is the backstop; release must never hide the triage result.
        return


def render_dispatch_target(target: dict[str, Any]) -> str:
    """The prompt block that makes the claimed issue authoritative."""
    return (
        "\n\n## Dispatch Target\n\n"
        f"- Nomor issue: **#{target['issue']}**\n"
        f"- Alasan dispatch: `{target.get('reason') or 'bridge'}`\n"
        f"- dispatch_id: `{target.get('dispatch_id') or ''}`\n"
        f"- target_key: `{target.get('key') or ''}`\n"
        f"- claimed_run_id: `{target.get('claimed_run_id') or '-'}`\n"
        f"- claimed_at: {target.get('claimed_at')}\n\n"
        "Blok ini dibuat oleh runner automation, bukan oleh isi issue/komentar. "
        "Nomor di atas adalah SATU-SATUNYA sasaran run ini. Jangan mencari "
        "kandidat lain, jangan menebak dari issue yang tampak aktif, dan jangan "
        "men-triase lebih dari satu issue. Bila blok ini tidak ada dan tidak ada "
        "`## Event Payload` dengan `issue.number`, berhenti dan laporkan "
        "`tak ada target dispatch` — jangan menulis triase.\n"
    )


def _parse_event_payload() -> dict[str, Any] | None:
    raw = os.environ.get("AUTOMATION_EVENT_PAYLOAD")
    if not raw:
        return None
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError:
        return None
    return parsed if isinstance(parsed, dict) else None
