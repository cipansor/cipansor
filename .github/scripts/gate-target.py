#!/usr/bin/env python3
"""Putuskan PR dan commit mana yang ditinjau gerbang, sebelum agen dipanggil.

Semua keputusan "layak ditinjau" ada di satu tempat supaya bisa diuji tanpa
jaringan: PR terbuka, bukan draf, commit yang dipakai adalah kepala PR saat itu,
semua pemeriksaan wajib sudah hijau pada commit itu, dan bot belum meninjau
commit itu.

Penanda `<!-- sdlc:gerbang:<pr>:<sha> -->` hanya dihitung bila ditulis oleh
akun bot sendiri: siapa pun bisa mengirim review berisi teks itu, dan tanpa
pemeriksaan penulis, satu review palsu membungkam gerbang untuk commit tersebut
(CWE-345).
"""

from __future__ import annotations

import json
import os
import sys
import urllib.request

BOT_LOGIN = "cipansor-bot"
MARKER = "sdlc:gerbang:{pr}:{sha}"
# Pemeriksaan milik gerbang sendiri tidak boleh menahan gerbang berikutnya.
IGNORED_CHECKS = ("SDLC agent",)
GREEN = ("success", "skipped", "neutral")


def api_get(path: str) -> dict | list:
    token = os.environ.get("GITHUB_BOT_TOKEN") or os.environ.get("GH_TOKEN") or ""
    url = path if path.startswith("https://") else f"https://api.github.com{path}"
    request = urllib.request.Request(
        url,
        headers={
            "Accept": "application/vnd.github+json",
            "Authorization": f"Bearer {token}",
            "User-Agent": "cipansor-sdlc",
        },
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.load(response)


def _skip(reason: str) -> dict:
    return {"pr": "", "sha": "", "skip": True, "reason": reason}


def _checks(api, repo: str, sha: str) -> list[dict]:
    runs: list[dict] = []
    for page in range(1, 11):
        batch = api(f"/repos/{repo}/commits/{sha}/check-runs?per_page=100&page={page}")
        chunk = batch.get("check_runs", []) if isinstance(batch, dict) else []
        runs.extend(chunk)
        if len(chunk) < 100:
            break
    return [
        run
        for run in runs
        if not any((run.get("name") or "").startswith(prefix) for prefix in IGNORED_CHECKS)
    ]


def decide(event: str, payload: dict, manual_pr: str, api) -> dict:
    repo = (payload.get("repository") or {}).get("full_name") or os.environ.get(
        "GITHUB_REPOSITORY", ""
    )
    run = payload.get("workflow_run") or {}
    pull = payload.get("pull_request") or {}
    action = payload.get("action") or ""
    # A human asked for this review; the prompt reports a red or pending CI
    # instead of refusing to look. Everything else is automatic and must wait
    # for a fully green head.
    explicit = event == "workflow_dispatch" or action == "review_requested"

    number = (
        pull.get("number")
        or (run.get("pull_requests") or [{}])[0].get("number")
        or manual_pr
        or ""
    )
    event_sha = (pull.get("head") or {}).get("sha") or run.get("head_sha") or ""

    if not number and event_sha:
        # A fork PR can arrive with an empty `pull_requests` list; ask which open
        # PR carries this commit, and refuse when the answer is not unique.
        candidates = [
            item
            for item in api(f"/repos/{repo}/commits/{event_sha}/pulls")
            if item.get("state") == "open"
        ]
        if len(candidates) != 1:
            return _skip(
                f"commit {event_sha[:7]} tidak menunjuk tepat satu PR terbuka "
                f"({len(candidates)} kandidat)"
            )
        number = candidates[0]["number"]

    if not number:
        return _skip("tidak ada nomor PR pada peristiwa ini")

    pr = api(f"/repos/{repo}/pulls/{number}")
    head_sha = (pr.get("head") or {}).get("sha") or ""
    if pr.get("state") != "open":
        return _skip(f"PR #{number} tidak terbuka")
    if pr.get("draft") and not explicit:
        return _skip(f"PR #{number} masih draf")
    if not explicit and event_sha and head_sha and event_sha != head_sha:
        return _skip(
            f"head bergerak sejak CI: {event_sha[:7]} -> {head_sha[:7]}"
        )

    sha = head_sha or event_sha
    if not sha:
        return _skip(f"commit kepala PR #{number} tidak diketahui")

    if not explicit:
        checks = _checks(api, repo, sha)
        if not checks:
            return _skip(f"belum ada pemeriksaan pada {sha[:7]}")
        waiting = [
            check
            for check in checks
            if check.get("status") != "completed" or check.get("conclusion") not in GREEN
        ]
        if waiting:
            names = ", ".join(sorted(check.get("name") or "?" for check in waiting)[:5])
            return _skip(f"pemeriksaan belum hijau pada {sha[:7]}: {names}")

    marker = MARKER.format(pr=number, sha=sha)
    reviews = api(f"/repos/{repo}/pulls/{number}/reviews?per_page=100")
    if any(
        (review.get("user") or {}).get("login") == BOT_LOGIN
        and marker in (review.get("body") or "")
        for review in reviews
    ):
        return _skip(f"bot sudah meninjau {sha[:7]} pada PR #{number}")

    return {"pr": number, "sha": sha, "skip": False, "reason": "siap ditinjau"}


def main() -> int:
    event = os.environ.get("GITHUB_EVENT_NAME", "")
    manual_pr = os.environ.get("MANUAL_PR", "")
    path = os.environ.get("EVENT_PATH", "")
    payload = {}
    if path and os.path.exists(path):
        with open(path, encoding="utf-8") as handle:
            payload = json.load(handle)
    result = decide(event, payload, manual_pr, api_get)
    print(f"keputusan: {result['reason']}", file=sys.stderr)
    for key in ("pr", "sha", "skip", "reason"):
        print(f"{key}={result[key]}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
