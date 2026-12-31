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
import re
import sys
import urllib.request

BOT_LOGIN = "cipansor-bot"
MARKER = "sdlc:gerbang:{pr}:{sha}"
# Setiap penanda gerbang di badan review, untuk membedakan "review berpenanda
# untuk SHA lain" dari "review lama tanpa penanda".
MARKER_RE = re.compile(r"sdlc:gerbang:\d+:([0-9a-f]{7,40})")
# Hanya pemeriksaan wajib yang dinilai, sama dengan REQUIRED_CHECKS di
# `.github/scripts/pr-lifecycle.sh`. Pemeriksaan tambahan (mis. `Issue claim`,
# yang gagal pada PR dari fork) tidak boleh menahan tinjauan.
REQUIRED_CHECKS = (
    "CI scope",
    "Lint",
    "Build",
    "Tests",
    "Security",
    "E2E scope",
    "E2E Tests (Chromium)",
)
RED = ("failure", "timed_out", "action_required", "startup_failure", "stale")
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


def _reviews(api, repo: str, number) -> list[dict]:
    reviews: list[dict] = []
    for page in range(1, 6):
        batch = api(f"/repos/{repo}/pulls/{number}/reviews?per_page=100&page={page}")
        chunk = batch if isinstance(batch, list) else []
        reviews.extend(chunk)
        if len(chunk) < 100:
            break
    return reviews


def has_bot_review(api, repo: str, number, sha: str) -> bool:
    """True bila akun bot sendiri sudah meninjau commit itu.

    Penanda yang sah lebih dulu: penanda menyebut SHA yang benar-benar dibaca
    agen, sedangkan `commit_id` adalah kepala PR saat review dikirim. Kalau
    kepala bergerak setelah agen membaca A dan sebelum review terkirim, GitHub
    mencatat `commit_id=B` pada review berpenanda A — mempercayai `commit_id`
    di situ akan melewati B tanpa pernah ditinjau. Karena itu review berpenanda
    hanya dihitung untuk SHA yang disebut penandanya, dan `commit_id` hanya
    dipakai untuk review bot yang tidak membawa penanda gerbang sama sekali
    (review lama, sebelum penanda ada).
    """
    for review in _reviews(api, repo, number):
        if (review.get("user") or {}).get("login") != BOT_LOGIN:
            continue
        body = review.get("body") or ""
        markers = MARKER_RE.findall(body)
        if markers:
            if sha in markers:
                return True
            continue
        if review.get("commit_id") == sha:
            return True
    return False


def _latest_required(api, repo: str, sha: str) -> dict[str, dict]:
    """Nama pemeriksaan wajib -> check-run terbaru untuk commit itu."""
    runs: list[dict] = []
    for page in range(1, 11):
        batch = api(f"/repos/{repo}/commits/{sha}/check-runs?per_page=100&page={page}")
        chunk = batch.get("check_runs", []) if isinstance(batch, dict) else []
        runs.extend(chunk)
        if len(chunk) < 100:
            break
    latest: dict[str, dict] = {}
    for run in runs:
        name = run.get("name") or ""
        if name not in REQUIRED_CHECKS:
            continue
        previous = latest.get(name)
        if previous is None or (run.get("id") or 0) >= (previous.get("id") or 0):
            latest[name] = run
    return latest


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
        latest = _latest_required(api, repo, sha)
        missing = [name for name in REQUIRED_CHECKS if name not in latest]
        if missing:
            return _skip(
                f"pemeriksaan wajib belum muncul pada {sha[:7]}: " + ", ".join(missing)
            )
        red = [name for name in REQUIRED_CHECKS if latest[name].get("conclusion") in RED]
        if red:
            return _skip(f"pemeriksaan wajib merah pada {sha[:7]}: " + ", ".join(red))
        pending = [
            name
            for name in REQUIRED_CHECKS
            if latest[name].get("status") != "completed"
            or latest[name].get("conclusion") not in GREEN
        ]
        if pending:
            return _skip(
                f"pemeriksaan wajib belum selesai pada {sha[:7]}: " + ", ".join(pending)
            )

    if has_bot_review(api, repo, number, sha):
        return _skip(f"bot sudah meninjau {sha[:7]} pada PR #{number}")

    return {"pr": number, "sha": sha, "skip": False, "reason": "siap ditinjau"}


def main() -> int:
    # `marker` dipanggil dari job `gate`, setelah job itu memegang kunci
    # konkurensi per PR. Keputusan di `target` dibaca sebelum giliran diperoleh,
    # jadi dua run bisa sama-sama lolos dan mengirim review ganda untuk commit
    # yang sama bila penanda hanya diperiksa di sana.
    if os.environ.get("GATE_MODE") == "marker":
        repo = os.environ.get("GITHUB_REPOSITORY", "")
        number = os.environ.get("PR", "")
        sha = os.environ.get("SHA", "")
        if not (repo and number and sha):
            print("skip=false")
            print("reason=sasaran tidak lengkap; biarkan gerbang memutuskan")
            return 0
        skip = has_bot_review(api_get, repo, number, sha)
        print(f"skip={'true' if skip else 'false'}")
        print(f"reason={'bot sudah meninjau commit ini' if skip else 'belum ada review bot'}")
        return 0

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
