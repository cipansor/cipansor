#!/usr/bin/env python3
"""Jalankan satu tugas armada SDLC di dalam runner GitHub Actions.

Runner itu sendiri yang menjadi sandbox: repo sudah di-checkout di direktori
kerja, dan agen membaca serta menulis dari situ. Tidak ada sandbox OpenHands
Cloud dan tidak ada kuota automation; satu-satunya panggilan keluar adalah
endpoint LLM.

Prompt diambil dari cipansor/cipansor-bot (sumber kebenaran armada) pada ref
yang dipilih, lalu dua blok ditambahkan di sini agar kontrak prompt terpenuhi:
`## Event Payload` dan `## Dispatch Target`.
"""

from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.request

FLEET_REPO = "cipansor/cipansor-bot"
PAYLOAD_LIMIT = 6000


def env(name: str, default: str | None = None, required: bool = False) -> str:
    value = os.environ.get(name, default) or ""
    if required and not value:
        raise SystemExit(f"{name} wajib diisi")
    return value


def load_payload() -> dict:
    path = env("GITHUB_EVENT_PATH")
    if not path or not os.path.exists(path):
        return {}
    with open(path, encoding="utf-8") as handle:
        return json.load(handle)


def load_prompt(task: str) -> str:
    ref = env("FLEET_REF", "main")
    url = f"https://raw.githubusercontent.com/{FLEET_REPO}/{ref}/prompts/{task}.md"
    try:
        with urllib.request.urlopen(urllib.request.Request(url), timeout=30) as response:
            return response.read().decode("utf-8")
    except urllib.error.HTTPError as error:
        raise SystemExit(f"prompt {task} tidak bisa diambil dari {url}: {error}") from error


def target_of(payload: dict) -> tuple[str, int | str | None, str | None]:
    repo = (payload.get("repository") or {}).get("full_name") or env("GITHUB_REPOSITORY")
    pull_request = payload.get("pull_request") or {}
    number = (
        pull_request.get("number")
        or (payload.get("issue") or {}).get("number")
        or env("SDLC_TARGET_NUMBER")
    )
    head_sha = (pull_request.get("head") or {}).get("sha")
    return repo, number, head_sha


def target_block(payload: dict) -> str:
    repo, number, head_sha = target_of(payload)
    if not number:
        return ""
    lines = [
        "## Dispatch Target",
        "",
        f"- repo: {repo}",
        f"- nomor: {number}",
        f"- peristiwa: {payload.get('action') or env('GITHUB_EVENT_NAME')}",
    ]
    if head_sha:
        lines.append(f"- head_sha: {head_sha}")
    lines.append(f"- aktor: {(payload.get('sender') or {}).get('login')}")
    return "\n".join(lines) + "\n\n"


def payload_block(payload: dict) -> str:
    if not payload:
        return ""
    text = json.dumps(payload, ensure_ascii=False, indent=2)
    if len(text) > PAYLOAD_LIMIT:
        text = text[:PAYLOAD_LIMIT] + "\n… (dipotong)"
    return f"## Event Payload\n\n```json\n{text}\n```\n\n"


def run_agent(prompt: str) -> None:
    from openhands.sdk import Agent, Conversation, LLM  # noqa: PLC0415
    from openhands.tools.preset.default import (  # noqa: PLC0415
        get_default_condenser,
        get_default_tools,
    )

    config = {
        "model": env("LLM_MODEL", "anthropic/claude-sonnet-4-5-20250929"),
        "api_key": env("LLM_API_KEY", required=True),
        "usage_id": "sdlc_agent",
        "drop_params": True,
    }
    if env("LLM_BASE_URL"):
        config["base_url"] = env("LLM_BASE_URL")
    llm = LLM(**config)
    agent = Agent(
        llm=llm,
        tools=get_default_tools(enable_browser=False),
        system_prompt_kwargs={"cli_mode": True},
        condenser=get_default_condenser(
            llm=llm.model_copy(update={"usage_id": "condenser"})
        ),
    )
    conversation = Conversation(agent=agent, workspace=os.getcwd())
    conversation.send_message(prompt)
    conversation.run()
    conversation.close()


def main() -> int:
    task = env("SDLC_TASK", required=True)
    payload = load_payload()
    prompt = load_prompt(task) + target_block(payload) + payload_block(payload)
    print(f"[agent] task={task} prompt={len(prompt)} chars", flush=True)
    run_agent(prompt)
    return 0


if __name__ == "__main__":
    sys.exit(main())
