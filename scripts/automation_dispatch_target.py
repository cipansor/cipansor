"""Claim the triage dispatch target that the issue-triage bridge queued.

The bridge writes one target entry per issue and, after ``POST /dispatch``
returns a run id, a run-specific mapping ``triage-run-<run_id>``.  The agent
sandbox cannot read that store: the runner process holds
``OPENHANDS_API_KEY``, but the agent terminal does not inherit it.  This module
therefore runs inside the runner (before the agent prompt is sent), waits for
the mapping belonging to *this* run, claims that exact target atomically with
``if_version``, and returns it so the runner can append a ``## Dispatch Target``
block to the prompt.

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
RUN_PREFIX = "triage-run-"
LIST_PAGE_SIZE = 100
LIST_MAX_PAGES = 100
PRUNE_MAX_KEYS = 25
PRUNE_CURSOR_KEY = "triage-prune-cursor"
_CLAIM: dict[str, Any] | None = None
_ATEXIT_REGISTERED = False


class TargetClaimError(RuntimeError):
    """The run has no claimable target and must fail closed."""


class TargetStoreUnavailable(TargetClaimError):
    """A transport failure: stop a best-effort scan instead of retrying it."""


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
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        raise TargetStoreUnavailable(f"target store unreachable: {exc}") from exc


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


def _eligible_target(value: dict[str, Any], now: int) -> bool:
    """Whether a target may still be claimed by a new run."""
    try:
        issue = int(value.get("issue"))
    except (TypeError, ValueError):
        return False
    if issue <= 0 or value.get("completed_at") or value.get("expired_at"):
        return False
    at = value.get("at")
    if isinstance(at, (int, float)) and now - int(at) > TARGET_MAX_AGE_SECONDS:
        return False
    if value.get("claimed_by"):
        claimed_at = value.get("claimed_at")
        if not isinstance(claimed_at, (int, float)):
            return False
        if now - int(claimed_at) < CLAIM_TTL_SECONDS:
            return False
    return True


def _target_is_stale(value: dict[str, Any], now: int) -> bool:
    """A target older than the bridge retry window, unless already terminal."""
    if value.get("completed_at") or value.get("expired_at"):
        return False
    if value.get("claimed_by"):
        claimed_at = value.get("claimed_at")
        if isinstance(claimed_at, (int, float)) and now - int(claimed_at) < CLAIM_TTL_SECONDS:
            return False
    at = value.get("at")
    return isinstance(at, (int, float)) and now - int(at) > TARGET_MAX_AGE_SECONDS


def _target_keys(api_key: str, automation_id: str, api_url: str | None) -> list[str]:
    """Every ``triage-target-*`` key, following the store's pagination."""
    keys: list[str] = []
    offset = 0
    for _ in range(LIST_MAX_PAGES):
        query = urllib.parse.urlencode(
            {
                "prefix": TARGET_PREFIX,
                "limit": LIST_PAGE_SIZE,
                "offset": offset,
                "automation_id": automation_id,
            }
        )
        status, body = _request("GET", f"/kv?{query}", api_key=api_key, api_url=api_url)
        if status != 200 or not isinstance(body, dict):
            raise TargetClaimError(f"could not list triage targets (HTTP {status})")
        page = body.get("keys")
        if not isinstance(page, list):
            raise TargetClaimError("target store returned no key list")
        page = [str(key) for key in page if str(key).startswith(TARGET_PREFIX)]
        keys.extend(page)
        total = body.get("total")
        if isinstance(total, int) and offset + LIST_PAGE_SIZE >= total:
            break
        if len(page) < LIST_PAGE_SIZE:
            break
        offset += LIST_PAGE_SIZE
    return list(dict.fromkeys(keys))


def _prune_expired_targets(
    api_key: str,
    automation_id: str,
    api_url: str | None,
    now: int,
    claim_at: int | None = None,
) -> None:
    """Retire stale targets with a CAS write; never delete a newer generation.

    A persisted cursor keeps the bounded scan moving past completed entries, so
    a stable prefix cannot starve stale targets later in the list.
    """
    keys = _target_keys(api_key, automation_id, api_url)
    if not keys:
        return
    cursor_read = _read_key(PRUNE_CURSOR_KEY, api_key, automation_id, api_url)
    after = ""
    if cursor_read is not None:
        after = str(cursor_read[0].get("after") or "")
    start = keys.index(after) + 1 if after in keys else 0
    if start >= len(keys):
        start = 0
    last = ""
    scanned = 0
    for key in keys[start:]:
        if scanned >= PRUNE_MAX_KEYS:
            break
        last = key
        scanned += 1
        try:
            read = _read_key(key, api_key, automation_id, api_url)
            if read is None:
                continue
            value, version = read
            if claim_at is not None:
                at = value.get("at")
                if isinstance(at, (int, float)) and at > claim_at:
                    continue
            if not _target_is_stale(value, now):
                continue
            retired = dict(value)
            retired["expired_at"] = now
            _write_key(key, retired, version, api_key, automation_id, api_url)
        except TargetStoreUnavailable:
            raise
        except TargetClaimError:
            continue
    if last:
        cursor = {"after": last, "at": now}
        if cursor_read is not None:
            _write_key(
                PRUNE_CURSOR_KEY, cursor, cursor_read[1], api_key, automation_id, api_url
            )
        else:
            _request(
                "PUT",
                f"/kv/{PRUNE_CURSOR_KEY}?automation_id={urllib.parse.quote(automation_id)}",
                api_key=api_key,
                api_url=api_url,
                payload=cursor,
            )


def _read_key(
    key: str, api_key: str, automation_id: str, api_url: str | None
) -> tuple[dict[str, Any], int] | None:
    query = urllib.parse.urlencode({"meta": "true", "automation_id": automation_id})
    status, body = _request(
        "GET", f"/kv/{urllib.parse.quote(key, safe='')}?{query}", api_key=api_key, api_url=api_url
    )
    if status == 404:
        return None
    if status != 200 or not isinstance(body, dict):
        raise TargetClaimError(f"could not read {key} (HTTP {status})")
    value = body.get("value")
    version = body.get("version")
    if not isinstance(value, dict) or not isinstance(version, int):
        raise TargetClaimError(f"{key} has an invalid value/version")
    return value, version


def _write_key(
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
        raise TargetClaimError(f"could not write {key} (HTTP {status})")
    return True


def _delete_key(key: str, api_key: str, automation_id: str, api_url: str | None) -> int:
    query = urllib.parse.urlencode({"automation_id": automation_id})
    status, _ = _request(
        "DELETE",
        f"/kv/{urllib.parse.quote(key, safe='')}?{query}",
        api_key=api_key,
        api_url=api_url,
    )
    return status


def _mapping_key(run_id: str) -> str:
    return f"{RUN_PREFIX}{run_id}"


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

    Raises ``TargetClaimError`` when a payload-less run has no mapping/target:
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
    run_id = run_id or os.environ.get("AUTOMATION_RUN_ID") or ""
    if not run_id:
        raise TargetClaimError(
            "AUTOMATION_RUN_ID is not available; cannot bind a dispatch target to this run"
        )
    automation_id = automation_id or AUTOMATION_ID
    now = int(time.time()) if now is None else now
    deadline = now + max(0, wait_seconds)
    mapping_key = _mapping_key(run_id)

    mapping: dict[str, Any] | None = None
    while mapping is None:
        mapping_read = _read_key(mapping_key, api_key, automation_id, api_url)
        if mapping_read is not None:
            mapping, _ = mapping_read
            break
        if now >= deadline:
            raise TargetClaimError(
                f"no dispatch mapping for run {run_id}; refusing to guess a target"
            )
        time.sleep(min(2, deadline - now))
        now = int(time.time())

    target_key = str(mapping.get("target_key") or "")
    if not target_key.startswith(TARGET_PREFIX):
        raise TargetClaimError(f"run {run_id} mapping has an invalid target_key")
    expected_issue = mapping.get("issue")
    try:
        expected_issue = int(expected_issue)
    except (TypeError, ValueError):
        expected_issue = 0

    target_read = _read_key(target_key, api_key, automation_id, api_url)
    if target_read is None:
        raise TargetClaimError(f"target {target_key} for run {run_id} is missing")
    value, version = target_read
    if not _eligible_target(value, now):
        raise TargetClaimError(f"target {target_key} is already claimed or no longer valid")
    try:
        actual_issue = int(value.get("issue"))
    except (TypeError, ValueError):
        raise TargetClaimError(f"target {target_key} has no valid issue")
    if expected_issue and actual_issue != expected_issue:
        raise TargetClaimError(
            f"target {target_key} names #{actual_issue}, not mapping issue #{expected_issue}"
        )
    mapping_dispatch = str(mapping.get("dispatch_id") or "")
    target_dispatch = str(value.get("dispatch_id") or "")
    if mapping_dispatch and target_dispatch and mapping_dispatch != target_dispatch:
        raise TargetClaimError(f"target {target_key} does not match run {run_id}'s dispatch")

    token = secrets.token_hex(8)
    claimed = dict(value)
    claimed.update({"claimed_by": token, "claimed_at": now, "claimed_run_id": run_id})
    if not _write_key(target_key, claimed, version, api_key, automation_id, api_url):
        raise TargetClaimError(f"could not claim target {target_key}: lost a concurrent claim")

    _CLAIM = {
        "key": target_key,
        "mapping_key": mapping_key,
        "issue": actual_issue,
        "reason": str(claimed.get("reason") or ""),
        "dispatch_id": str(claimed.get("dispatch_id") or target_key),
        "claimed_at": now,
        "claimed_run_id": run_id,
        "claim_version": version + 1,
        "claim_token": token,
        "target_at": claimed.get("at"),
        "target_dispatch_id": claimed.get("dispatch_id"),
        "automation_id": automation_id,
        "api_url": api_url,
    }
    if not _ATEXIT_REGISTERED:
        atexit.register(release_dispatch_target)
        _ATEXIT_REGISTERED = True
    print(
        "[triage-target] claimed "
        f"issue=#{actual_issue} key={target_key} version={version + 1} "
        f"dispatch_id={_CLAIM['dispatch_id']} run={run_id} mapping={mapping_key}",
        flush=True,
    )
    return _CLAIM


def release_dispatch_target() -> None:
    """Mark this run's target complete with CAS; never delete a newer target."""
    global _CLAIM
    claim = _CLAIM
    if claim is None:
        return
    _CLAIM = None
    api_key = os.environ.get("OPENHANDS_API_KEY", "")
    if not api_key:
        return
    automation_id = str(claim.get("automation_id") or AUTOMATION_ID)
    api_url = claim.get("api_url")
    try:
        read = _read_key(claim["key"], api_key, automation_id, api_url)
        if read is not None:
            value, version = read
            same_generation = (
                value.get("claimed_by") == claim["claim_token"]
                and value.get("at") == claim.get("target_at")
                and value.get("dispatch_id") == claim.get("target_dispatch_id")
            )
            if same_generation:
                completed = dict(value)
                completed.update(
                    {"completed_at": int(time.time()), "completed_by": claim["claim_token"]}
                )
                if _write_key(claim["key"], completed, version, api_key, automation_id, api_url):
                    print(
                        f"[triage-target] released key={claim['key']} issue=#{claim['issue']} "
                        f"dispatch_id={claim.get('dispatch_id') or '-'}",
                        flush=True,
                    )
    except Exception:
        # TTL is the backstop; release must never hide the triage result.
        pass
    try:
        mapping_key = claim.get("mapping_key")
        if mapping_key:
            _delete_key(mapping_key, api_key, automation_id, api_url)
    except Exception:
        # The mapping is unique to this run; failing to delete it is harmless.
        pass
    try:
        prune_now = int(time.time())
        claim_at = int(claim.get("claimed_at") or prune_now)
        _prune_expired_targets(api_key, automation_id, api_url, prune_now, claim_at)
    except Exception:
        # Cleanup is best effort; it must never turn a successful triage into a
        # failed run when KV is slow or times out.
        pass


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
