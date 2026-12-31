import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';

/**
 * The fleet's new deterministic consequences, driven against a stub `gh`:
 *
 *  - `label-guard.sh` removes a protected label applied by anyone but
 *    `cipansor-bot`, leaves the bot's and a GitHub App's labels, leaves the
 *    human-decision labels, and tells the actor once;
 *  - `reaction.sh` adds exactly one acknowledgement reaction, replacing any the
 *    same account left before;
 *  - `basmalah.sh` puts the basmalah at the top of a description and is
 *    idempotent;
 *  - `issue-triage-bridge.sh` dispatches the triage owner when a bot applies a
 *    type or priority label (collapsing the labeler's burst to one dispatch per
 *    state) or when a not-`ready` issue has activity newer than its last triage,
 *    so an edited description is re-triaged without a trigger on `issues.edited`.
 *
 * Plus the contracts the prompts and workflows share: the PR template carries
 * the basmalah into the body while an issue form only shows it (its `markdown`
 * block is preview only, so the `Basmalah` workflow supplies it for issues), the
 * triage owner comments first and edits the issue body only at `ready`, the
 * priority rubric is evidence-backed, and the scripts are wired into the
 * workflows that run them.
 */
const REPO_ROOT = resolve(__dirname, '..', '..', '..', '..');
const LABEL_GUARD = join(REPO_ROOT, '.github', 'scripts', 'label-guard.sh');
const REACTION = join(REPO_ROOT, '.github', 'scripts', 'reaction.sh');
const BASMALAH = join(REPO_ROOT, '.github', 'scripts', 'basmalah.sh');
const ACKNOWLEDGE = join(REPO_ROOT, '.github', 'scripts', 'acknowledge.sh');
const DEPLOY = join(REPO_ROOT, 'scripts', 'deploy-sdlc-agents.py');
const WORKFLOWS = join(REPO_ROOT, '.github', 'workflows');
const BRIDGE = join(REPO_ROOT, '.github', 'scripts', 'issue-triage-bridge.sh');
const LIFECYCLE = join(REPO_ROOT, '.github', 'scripts', 'pr-lifecycle.sh');
const CLEANUP = join(REPO_ROOT, '.github', 'scripts', 'lifecycle-cleanup.sh');

const AI_FOOTER = 'This comment was created by an AI agent';

const STUB = `#!/bin/sh
log() { [ -n "\${GH_STUB_LOG:-}" ] && echo "$*" >> "$GH_STUB_LOG"; }
case "$1" in
  label)
    case "$2" in
      list) printf '%s\\n' "\${GH_STUB_LABELS:-}" ;;
    esac ;;
  issue)
    # \`gh issue edit\` — the lifecycle-label release. Logged so a test can assert
    # the removal without a real edit. GH_STUB_EDIT_FAIL makes the edit fail, so a
    # test can prove the job fails (and is retried) rather than reporting success.
    case "$*" in
      *"edit"*)
        log "ISSUE_EDIT $*"
        [ "\${GH_STUB_EDIT_FAIL:-}" = 1 ] && exit 1 ;;
    esac ;;
  api)
    case "$*" in
      # The closed-issue sweep of \`lifecycle-cleanup.sh\`: \`search/issues\` with a
      # \`--jq\` filter. The stub honours the filter, as the real \`gh\` does.
      *"search/issues"*)
        [ "\${GH_STUB_SEARCH_FAIL:-}" = 1 ] && exit 1
        jqexpr=""; prev=""
        for a in "$@"; do [ "$prev" = "--jq" ] && jqexpr="$a"; prev="$a"; done
        if [ -n "$jqexpr" ]; then printf '%s' "\${GH_STUB_SEARCH:-}" | jq -r "$jqexpr" 2>/dev/null || true
        else printf '%s' "\${GH_STUB_SEARCH:-}"; fi ;;
      # The real endpoint answers an object with two fields, and the script
      # selects both with --jq. Honouring --jq here is what makes the
      # role_name branch testable: permission read + role_name triage
      # (a triage collaborator) must not read as an outsider.
      *"/collaborators/"*"/permission"*)
        perm="\${GH_STUB_PERM:-none}"; role="\${GH_STUB_ROLE:-$perm}"
        json=$(printf '{"permission":"%s","role_name":"%s"}' "$perm" "$role")
        jqexpr=""; prev=""
        for a in "$@"; do [ "$prev" = "--jq" ] && jqexpr="$a"; prev="$a"; done
        if [ -n "$jqexpr" ]; then printf '%s\\n' "$json" | jq -r "$jqexpr"
        else printf '%s\\n' "$json"; fi ;;
      *"/comments?per_page"*) [ -n "\${GH_STUB_COMMENTS:-}" ] && printf '%s\\n' "\${GH_STUB_COMMENTS}" ;;
      *"/reactions?per_page"*) [ -n "\${GH_STUB_REACTIONS:-}" ] && printf '%s\\n' "\${GH_STUB_REACTIONS}" ;;
      # The combined state+lifecycle read of \`lifecycle-cleanup.sh\` (#1083):
      # \`gh api .../issues/<n> --jq '[.state, (.labels[].name | select(...))]'\`. It
      # answers one line — \`closed\` plus GH_STUB_CURRENT's labels, newlines
      # collapsed to spaces as jq's \`join(" ")\` does — so \`release_issue\` reads a
      # single snapshot. GH_STUB_CURRENT_STATE overrides the state (to model a
      # reopened issue); GH_STUB_READ_FAIL=state makes the read fail.
      *"/issues/"*"[.state, (.labels[].name | select("*)
        [ "\${GH_STUB_READ_FAIL:-}" = state ] && exit 1
        printf '%s\\n' "\${GH_STUB_CURRENT_STATE:-closed} $(printf '%s' "\${GH_STUB_CURRENT:-}" | tr '\\n' ' ')" ;;
      *"/issues/"*"/labels"*"--jq"*) [ -n "\${GH_STUB_CURRENT:-}" ] && printf '%s\\n' "\${GH_STUB_CURRENT}" ;;
      # The issue's event timeline (#838 restore): the restore path reads the
      # actor of the last labeled event. GH_STUB_EVENTS_FAIL makes the read
      # fail, so a test can prove a failed read never restores.
      *"/events"*"--jq"*)
        [ "\${GH_STUB_EVENTS_FAIL:-}" = 1 ] && exit 1
        [ -n "\${GH_STUB_EVENTS:-}" ] && printf '%s\\n' "\${GH_STUB_EVENTS}" ;;
      *"-X POST"*"/labels"*) log "RESTORE_LABEL $*" ;;
      *"/issues/comments/"*"/reactions"*"-f content"*) log "REACT_COMMENT $*" ;;
      *"/issues/"*"/reactions"*"-f content"*) log "REACT_ISSUE $*" ;;
      *"/issues/"*"/comments"*"-f body"*) log "COMMENT $*" ;;
      *"-X DELETE"*"/labels/"*) log "UNLABEL $*" ;;
      *"-X DELETE"*"/reactions/"*) log "UNREACT $*" ;;
      *"--jq .body"*)
        n=$(cat "\${GH_STUB_LOG}.n" 2>/dev/null || echo 0)
        echo $((n + 1)) > "\${GH_STUB_LOG}.n"
        if [ "$n" -eq 0 ]; then printf '%s' "\${GH_STUB_BODY:-}"; else printf '%s' "\${GH_STUB_BODY2:-\${GH_STUB_BODY:-}}"; fi ;;
      *"-X PATCH"*"--input"*)
        for a in "$@"; do last="$a"; done
        log "PATCH $*"
        log "PATCH_BODY $(cat "$last" 2>/dev/null)" ;;
      *"-X PATCH"*) log "PATCH $*" ;;
      *"/user"*) printf '%s\\n' "\${GH_STUB_LOGIN:-cipansor-bot}" ;;
    esac ;;
esac
exit 0
`;

const CURL_STUB = `#!/bin/sh
log() { [ -n "\${CURL_STUB_LOG:-}" ] && echo "$*" >> "$CURL_STUB_LOG"; }
code="\${CURL_STUB_CODE:-200}"; exitcode=0
out=""; method=""; bodyarg=""; wantcode=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -w) wantcode=1; shift 2 ;;
    -X) method="$2"; shift 2 ;;
    -d) bodyarg="$2"; log "BODY $2"; shift 2 ;;
    -H) shift 2 ;;
    -*) shift ;;
    *) [ -z "$url" ] && url="$1"; shift ;;
  esac
done
# The automation KV store, backed by files under CURL_STUB_KV_DIR (one file per
# key, the key as the filename). The bridge keeps its checkpoints here instead of
# in issue comments; the stub answers the same shapes the real store does - a 404
# key_not_found for a missing key, 201/200 on PUT, a keys/total listing for a
# prefix, and DELETE. A GET without -o prints the body; with -w the HTTP code is
# appended, so the script's command substitution reads it.
case "$url" in
  *"/kv"*)
    kvdir="\${CURL_STUB_KV_DIR:-/tmp/kv-stub}"
    mkdir -p "$kvdir" 2>/dev/null || true
    case "$url" in
      *"/kv?"*|*"/kv")
        pre=""; limit=100; offset=0
        case "$url" in *prefix=*) pre="\${url#*prefix=}"; pre="\${pre%%&*}" ;; esac
        case "$url" in *limit=*) limit="\${url#*limit=}"; limit="\${limit%%&*}" ;; esac
        case "$url" in *offset=*) offset="\${url#*offset=}"; offset="\${offset%%&*}" ;; esac
        case "$limit" in '' | *[!0-9]*) limit=100 ;; esac
        case "$offset" in '' | *[!0-9]*) offset=0 ;; esac
        all=$(ls -1 "$kvdir" 2>/dev/null | grep -F "$pre" || true)
        all=$(printf '%s\n' "$all" | grep . || true)
        total=$(printf '%s\n' "$all" | grep -c . || true)
        keys=$(printf '%s\n' "$all" | grep . | sed -n "$((offset + 1)),$((offset + limit))p" || true)
        cnt=$(printf '%s\n' "$keys" | grep -c . || true)
        json=$(printf '%s\n' "$keys" | grep . | jq -R . | jq -sc .)
        log "KV_LIST $url"
        body=$(jq -nc --argjson k "$json" --argjson c "$cnt" --argjson t "$total" --argjson l "$limit" --argjson o "$offset" '{keys:$k,count:$c,total:$t,limit:$l,offset:$o}') ;;
      *)
        k=$(printf '%s' "$url" | sed -n 's#.*/kv/\\([^?]*\\).*#\\1#p')
        case "$method" in
          DELETE)
            log "KV_DELETE $k"
            if [ -f "$kvdir/$k" ]; then rm -f "$kvdir/$k" "$kvdir/$k.ver" "$kvdir/$k.raced"; body=$(jq -nc --arg k "$k" '{key:$k,deleted:true}')
            else body=$(jq -nc --arg k "$k" '{key:$k,deleted:false}'); fi
            code=200 ;;
          PUT)
            log "KV_PUT $k $bodyarg"
            if [ -n "\${CURL_STUB_KV_PUT_FAIL:-}" ]; then
              body='{"detail":"store unavailable"}'; code=503; exitcode=22
            else
              # A concurrent writer can commit between this writer's read and its
              # write. CURL_STUB_KV_RACE_KEY names the key, CURL_STUB_KV_RACE_TO
              # the JSON the interloper stores, CURL_STUB_KV_RACE_ONCE=1 to fire
              # only on the first write so a re-merge can then succeed. The
              # interloper bumps the version, so a conditional write sees the
              # mismatch (409) and re-merges, while a plain PUT clobbers it.
              if [ -n "\${CURL_STUB_KV_RACE_KEY:-}" ] && [ "$k" = "$CURL_STUB_KV_RACE_KEY" ]; then
                if [ "\${CURL_STUB_KV_RACE_ONCE:-}" != 1 ] || [ ! -f "$kvdir/$k.raced" ]; then
                  printf '%s' "\${CURL_STUB_KV_RACE_TO:-}" > "$kvdir/$k"
                  rv=$(cat "$kvdir/$k.ver" 2>/dev/null || echo 1)
                  case "$rv" in '' | *[!0-9]*) rv=1 ;; esac
                  echo $((rv + 1)) > "$kvdir/$k.ver"
                  : > "$kvdir/$k.raced"
                fi
              fi
              # The store's current version: 0 for an absent key, else the value
              # in the key's .ver file (default 1, so a seed file written by a
              # test is version 1 — the version the store assigns on create).
              cur=0
              if [ -f "$kvdir/$k" ]; then
                cur=$(cat "$kvdir/$k.ver" 2>/dev/null || echo 1)
                case "$cur" in '' | *[!0-9]*) cur=1 ;; esac
              fi
              # A conditional write: nx=true creates only if absent, if_version=N
              # writes only if the store still holds version N. A mismatch is 409,
              # the conflict the caller re-reads and re-merges on.
              cond=""; exp=""
              case "$url" in *"nx=true"*) cond="nx" ;; esac
              case "$url" in *if_version=*) exp="\${url#*if_version=}"; exp="\${exp%%&*}" ;; esac
              conflict=0
              if [ "$cond" = "nx" ] && [ "$cur" != 0 ]; then conflict=1; fi
              if [ -n "$exp" ] && [ "$exp" != "$cur" ]; then conflict=1; fi
              if [ "$conflict" = 1 ]; then
                body='{"detail":"version_conflict"}'; code=409; exitcode=22
              else
                if [ "$cur" = 0 ]; then code=201; else code=200; fi
                printf '%s' "$bodyarg" > "$kvdir/$k"
                echo $((cur + 1)) > "$kvdir/$k.ver"
                body=$(jq -nc --arg k "$k" '{key:$k,created:false}')
              fi
            fi ;;
          *)
            log "KV_GET $k"
            if [ -n "\${CURL_STUB_KV_GET_FAIL_KEY:-}" ] && [ "$k" = "$CURL_STUB_KV_GET_FAIL_KEY" ]; then
              # A targeted read hiccup: the key exists but the store cannot be
              # read, so the bridge must treat it as unknown, not as absent.
              body='{"detail":"store unavailable"}'; code=503; exitcode=22
            elif [ -f "$kvdir/$k" ]; then
              v=$(cat "$kvdir/$k")
              ver=$(cat "$kvdir/$k.ver" 2>/dev/null || echo 1)
              case "$ver" in '' | *[!0-9]*) ver=1 ;; esac
              body=$(jq -nc --arg k "$k" --argjson v "$v" --argjson ver "$ver" '{key:$k,value:$v,version:$ver}')
              code=200
            else
              body='{"detail":"key_not_found"}'; code=404
            fi ;;
        esac ;;
    esac
    if [ -n "$out" ]; then printf '%s' "$body" > "$out"; else printf '%s' "$body"; fi
    [ -n "$wantcode" ] && printf '%s' "$code"
    exit "$exitcode" ;;
esac
# A read of the triage owner's runs. The real API returns a *page of runs*, and
# IGNORES a run_id= query (it always returns the newest page) — so the stub must
# too, or a test would pass on a run_id= read the API never answers. The listing
# is fed by CURL_STUB_RUNS (JSON object {runs:[...]}, newest first) and the
# script filters it by .id, paging with limit/offset; the stub slices the array
# by those params to emulate the real paging. CURL_STUB_RUNS_RAW, when set, is
# returned verbatim (to model an unreadable page). Distinct log line so a test
# that asserts on DISPATCH is not confused by a read.
case "$url" in
  */runs*)
    log "RUNS $url"
    if [ -n "\${CURL_STUB_RUNS_RAW:-}" ]; then printf '%s' "$CURL_STUB_RUNS_RAW"; exit 0; fi
    runs_json="\${CURL_STUB_RUNS:-}"
    if [ -z "$runs_json" ]; then runs_json='{"runs":[]}'; fi
    off=0; lim=100
    case "$url" in *offset=*) off="\${url#*offset=}"; off="\${off%%&*}" ;; esac
    case "$url" in *limit=*) lim="\${url#*limit=}"; lim="\${lim%%&*}" ;; esac
    printf '%s' "$runs_json" | jq -c --argjson o "$off" --argjson l "$lim" '{runs: (.runs[$o:($o+$l)])}'
    exit 0 ;;
esac
[ -n "\${CURL_STUB_DISPATCH_FAIL:-}" ] && code=503
log "DISPATCH $url"
[ -n "$out" ] && printf '{"status":"accepted","id":"%s"}' "\${CURL_STUB_RUN_ID-run-1}" > "$out"
printf '%s' "$code"
`;

const BRIDGE_STUB = `#!/bin/sh
log() { [ -n "\${GH_STUB_LOG:-}" ] && echo "$*" >> "\${GH_STUB_LOG}"; }
post() { for a in "$@"; do last="$a"; done; log "POST_MARKER $(cat "$last" 2>/dev/null)"; }
log "GH $*"
# A synthesized comment page built from the legacy markers a test sets, so the
# bridge's own jq filters run against a realistic listing. A marker comment is
# authored by github-actions[bot], so the activity signal ignores it.
stub_legacy_page() {
  jq -nc \\
    --arg lb "\${GH_STUB_LEGACY_BODY:-}" \\
    --arg ls "\${GH_STUB_LEGACY_STATE:-}" \\
    --arg kd "\${GH_STUB_LEGACY_KIND:-sweep}" \\
    --arg lat "\${GH_STUB_LEGACY_STATE_AT:-2026-11-11T05:00:00Z}" \\
    --arg url "https://api.github.com/repos/o/r/issues/818" \\
    '[(if ($lb != "" and $kd != "state") then {id: 1, body: $lb, issue_url: $url, user: {login: "github-actions[bot]"}, updated_at: "2026-11-11T05:00:00Z"} else empty end),
      (if $ls != "" then {id: 2, body: ("<!-- triage-bridge:818:" + $ls + " -->"), issue_url: $url, user: {login: "github-actions[bot]"}, updated_at: $lat} else empty end)]'
}
case "$*" in
  *"search/issues"*) printf '%s\\n' "\${GH_STUB_SEARCH:-}" ;;
  # The combined state+lifecycle read of the activity path (#1083): one call so
  # the gate uses a single snapshot. GH_STUB_ACTIVITY_SNAPSHOT overrides the whole
  # line (e.g. closed); otherwise it is \`open\` plus the status labels the older
  # tests already set. Placed before the label-select pattern below, which would
  # otherwise match the same filter and drop the state prefix.
  *"[.state, (.labels[].name | select("*)
    [ "\${GH_STUB_READ_FAIL:-}" = state ] && exit 1
    printf '%s\\n' "\${GH_STUB_ACTIVITY_SNAPSHOT:-open \${GH_STUB_STATUS_LABELS:-}}" ;;
  # The status-label read (#1083): the issue_status_labels helper. Matched on a
  # quote-free fragment of its jq filter, and placed before the broader
  # select(( pattern (the activity signal) so the two do not collide.
  *".labels[].name | select(. =="*)
    printf '%s\\n' "\${GH_STUB_STATUS_LABELS:-}" ;;
  # The open ready-issue list legacy_ready_issues enumerates (#1031 review).
  # It checks each number for a legacy marker, so the marker is found however
  # far back it sits in the comment history. GH_STUB_READY_PAGE2, when set, is a
  # second page (page 1 then returns a full 100 numbers, so the loop pages on).
  *"issues?state=open&labels=ready"*)
    pg=$(printf '%s' "$*" | sed -n 's#.*page=\\([0-9][0-9]*\\).*#\\1#p')
    if [ "$pg" = "2" ] && [ -n "\${GH_STUB_READY_PAGE2:-}" ]; then
      printf '%s\\n' "\${GH_STUB_READY_PAGE2}"
    elif [ -n "\${GH_STUB_READY_PAGE2:-}" ]; then
      i=1; while [ "$i" -le 100 ]; do printf '%s\\n' "$i"; i=$((i+1)); done
    else
      printf '%s\\n' "\${GH_STUB_READY_ISSUES:-818}"
    fi ;;
  *"graphql"*)
    if [ -n "\${GH_STUB_BODY_EDIT_JSON:-}" ]; then
      printf '%s\\n' "\${GH_STUB_BODY_EDIT_JSON}"
    else
      printf '%s\\n' '{"data":{"repository":{"issue":{"createdAt":"2026-01-01T00:00:00Z","userContentEdits":{"nodes":[]}}}}}'
    fi ;;
  *"[.state, (.labels[].name)]"*)
    [ "\${GH_STUB_READ_FAIL:-}" = state ] && exit 1
    printf '%s\\n' "\${GH_STUB_STATE_LABELS:-open bug priority:medium}" ;;
  *"select(("*) printf '%s\\n' "\${GH_STUB_NONFLEET:-}" ;;
  # The legacy-marker readers: gh api --paginate ... --jq FILTER. gh runs the
  # filter on every page and concatenates the results, so page 1 (which may hold
  # no marker) must emit nothing and the marker on page 2 must still come through
  # (#1031 review). GH_STUB_LEGACY_PAGE2, when set, is that second page.
  *"comments?per_page=100"*"--jq"*)
    f="\${*#*--jq }"
    if [ -n "\${GH_STUB_COMMENTS_JSON:-}" ]; then
      p1="\${GH_STUB_COMMENTS_JSON}"
    elif [ -n "\${GH_STUB_LEGACY_PAGE2:-}" ]; then
      p1='[]'
    else
      p1=$(stub_legacy_page)
    fi
    printf '%s' "$p1" | jq -r "$f" 2>/dev/null || true
    if [ -n "\${GH_STUB_LEGACY_PAGE2:-}" ]; then
      printf '%s' "\${GH_STUB_LEGACY_PAGE2}" | jq -r "$f" 2>/dev/null || true
    fi ;;
  # The raw comment listing, read a page at a time by --purge-markers and
  # legacy_ready_issues; the bridge filters it itself.
  *"comments?per_page=100&page="*)
    pg=$(printf '%s' "$*" | sed -n 's#.*page=\\([0-9][0-9]*\\).*#\\1#p')
    if [ "$pg" = "2" ] && [ -n "\${GH_STUB_LEGACY_PAGE2:-}" ]; then
      printf '%s\\n' "\${GH_STUB_LEGACY_PAGE2}"
    elif [ -n "\${GH_STUB_RAW_COMMENTS:-}" ]; then
      printf '%s\\n' "\${GH_STUB_RAW_COMMENTS}"
    elif [ -n "\${GH_STUB_COMMENTS_JSON:-}" ]; then
      printf '%s\\n' "\${GH_STUB_COMMENTS_JSON}"
    else
      stub_legacy_page
    fi ;;
  # issue_state (the type+priority read) matches here; GH_STUB_ISSUE_LABELS_FAIL
  # makes it fail, so a test can drive the "label read failed" path.
  *"/issues/"*"--jq .state"*)
    # The relabel mode's open/closed read (#838). Defaults to open.
    [ "\${GH_STUB_STATE_FAIL:-}" = 1 ] && exit 1
    printf '%s\\n' "\${GH_STUB_ISSUE_STATE:-open}" ;;
  *"/issues/"*"/labels"*"--jq"*)
    # remaining_labels reads the issue's label array (#838). The value is read
    # with a bare default (not a colon default) so an explicitly empty string
    # means "no labels left" — the case the fix acts on.
    printf '%s\\n' "\${GH_STUB_LABELS_LIST-bug+priority:medium}" ;;
  *"join(\\"+\\")"*)
    [ "\${GH_STUB_ISSUE_LABELS_FAIL:-}" = 1 ] && exit 1
    printf '%s\\n' "\${GH_STUB_ISSUE_LABELS:-bug+priority:medium}" ;;
  *"/comments"*".[].body"*) printf '%s\\n' "\${GH_STUB_COMMENTS:-}" ;;
  *"/issues/comments/"*"-X PATCH"*) post "$@" ;;
  *"/issues/comments/"*"-X DELETE"*) log "DELETE_MARKER" ;;
  *"/comments"*"-X POST"*) post "$@" ;;
  *"/comments"*)
    [ "\${GH_STUB_READ_FAIL:-}" = comments ] && exit 1
    if [ -n "\${GH_STUB_RAW_COMMENTS_JSON:-}" ]; then
      printf '%s\\n' "\${GH_STUB_RAW_COMMENTS_JSON}"
    elif [ -n "\${GH_STUB_NONFLEET:-}" ]; then
      printf '[{"user":{"login":"%s"},"updated_at":"%s","body":%s}]\\n' \\
        "\${GH_STUB_NONFLEET_LOGIN:-reporter}" "\${GH_STUB_NONFLEET_AT:-2026-01-01T00:00:00Z}" \\
        "$(printf '%s' "$GH_STUB_NONFLEET" | jq -c -Rs .)"
    elif [ "\${GH_STUB_TRIAGE_ANSWER:-1}" = "legacy" ]; then
      # A contract-shaped triage comment written before the marker rule: the
      # "## Triase" heading with no "<!-- sdlc:triase" marker. triage_answered
      # must still count it, or a finished run is retried to the attempt cap
      # (#877 review, "triase nonfinal sah memicu retry palsu").
      printf '[{"user":{"login":"cipansor-bot"},"body":"## Triase"}]\\n'
    elif [ "\${GH_STUB_TRIAGE_ANSWER:-1}" = "noise" ]; then
      # Another bot's notice, authored cipansor-bot but carrying neither the
      # marker nor the heading: it must NOT count as a triage answer.
      printf '[{"user":{"login":"cipansor-bot"},"body":"Label dicabut <!-- label-guard:revoked -->"}]\\n'
    elif [ "\${GH_STUB_TRIAGE_ANSWER:-1}" = "pages" ]; then
      # An issue past 100 comments: gh api --paginate emits one JSON array PER
      # PAGE, so a filter without -s decides on the LAST page alone. Page 1 holds
      # the triage answer; page 2 is a label notice. The answer must still be
      # found (#877 review, "jawaban triase terabaikan sebelum halaman terakhir").
      printf '[{"user":{"login":"cipansor-bot"},"body":"<!-- sdlc:triase -->"}]\\n'
      printf '[{"user":{"login":"cipansor-bot"},"body":"Label dicabut <!-- label-guard:revoked -->"}]\\n'
    elif [ "\${GH_STUB_TRIAGE_ANSWER:-1}" = 1 ]; then
      # triage_answered reads this same listing (no --jq). The marker comment is
      # authored by the bot, so the activity signal still excludes it; its
      # presence is what proves the issue has a triage answer (#877 review,
      # "issue asal terlantar setelah salah sasaran"). Default 1 (answered);
      # GH_STUB_TRIAGE_ANSWER=0 models an unanswered issue whose completed run
      # must be retried. GH_STUB_TRIAGE_AT lets a test date the answer relative
      # to the activity and the run start.
      if [ -n "\${GH_STUB_TRIAGE_AT:-}" ]; then
        printf '[{"user":{"login":"cipansor-bot"},"body":"<!-- sdlc:triase -->","updated_at":"%s"}]\\n' \
          "\${GH_STUB_TRIAGE_AT}"
      else
        printf '[{"user":{"login":"cipansor-bot"},"body":"<!-- sdlc:triase -->"}]\\n'
      fi

    else
      printf '[]\\n'
    fi ;;
  *"/issues/"*)
    [ "\${GH_STUB_READ_FAIL:-}" = issue ] && exit 1
    # GH_STUB_BODY2, when set, is served once a dispatch has been logged — it
    # simulates an edit landing between the signal snapshot and the marker write.
    body="\${GH_STUB_BODY:-}"
    if [ -n "\${GH_STUB_BODY2:-}" ] && grep -q DISPATCH "\${CURL_STUB_LOG:-/dev/null}" 2>/dev/null; then
      body="\${GH_STUB_BODY2}"
    fi
    printf '{"body":%s}\\n' "$(printf '%s' "$body" | jq -c -Rs .)" ;;
esac
exit 0
`;

let dir: string;
let bridgeDir: string;
let lifeDir: string;
let log: string;

// A `gh` stub for `pr-lifecycle.sh`. It answers the fields the script reads
// (`pr view` for state/draft/reviewDecision/headRefOid/potentialMergeCommit,
// the check-runs listing, the reviews listing) from environment variables, so a
// test can pose a green, ready, unreviewed head and then assert on the dispatch.
const LIFE_STUB = `#!/bin/sh
log() { [ -n "\${GH_STUB_LOG:-}" ] && echo "$*" >> "\${GH_STUB_LOG}"; }
log "GH $*"
case "$*" in
  *"pr view"*)
    case "$*" in
      *".state"*) printf '%s\\n' "\${GH_STUB_PR_STATE:-OPEN}" ;;
      *".isDraft"*) printf '%s\\n' "\${GH_STUB_PR_DRAFT:-false}" ;;
      *".reviewDecision"*) printf '%s\\n' "\${GH_STUB_PR_REVIEW:-}" ;;
      *".headRefOid"*) printf '%s\\n' "\${GH_STUB_PR_HEAD:-aaaaaaaaaaaa}" ;;
      *".potentialMergeCommit"*) printf '%s\\n' "\${GH_STUB_PR_MERGE:-}" ;;
    esac ;;
  *"check-runs"*)
    printf '%s\\n' "\${GH_STUB_CHECKS:-}" ;;
  *"/reviews"*)
    printf '%s\\n' "\${GH_STUB_REVIEWS:-[]}" ;;
esac
exit 0
`;

// A `curl` stub for `pr-lifecycle.sh`: the KV store (one file per key, as the
// bridge's stub does) plus the gate dispatch. CURL_STUB_DISPATCH_CODE sets the
// dispatch's HTTP answer.
const LIFE_CURL_STUB = `#!/bin/sh
log() { [ -n "\${CURL_STUB_LOG:-}" ] && echo "$*" >> "\${CURL_STUB_LOG}"; }
code="\${CURL_STUB_CODE:-200}"; exitcode=0
out=""; method=""; bodyarg=""; wantcode=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -w) wantcode=1; shift 2 ;;
    -X) method="$2"; shift 2 ;;
    -d) bodyarg="$2"; log "BODY $2"; shift 2 ;;
    -H) shift 2 ;;
    -*) shift ;;
    *) [ -z "$url" ] && url="$1"; shift ;;
  esac
done
case "$url" in
  *"/kv/"*|*"/kv?"*)
    kvdir="\${CURL_STUB_KV_DIR:-/tmp/life-kv-stub}"
    mkdir -p "$kvdir" 2>/dev/null || true
    k=$(printf '%s' "$url" | sed -n 's#.*/kv/\\([^?]*\\).*#\\1#p')
    case "$method" in
      DELETE)
        rm -f "$kvdir/$k" "$kvdir/$k.ver"; body='{"deleted":true}'; code=200 ;;
      PUT)
        log "KV_PUT $k $bodyarg"
        cur=0
        if [ -f "$kvdir/$k" ]; then cur=$(cat "$kvdir/$k.ver" 2>/dev/null || echo 1); case "$cur" in '' | *[!0-9]*) cur=1 ;; esac; fi
        cond=""; exp=""
        case "$url" in *"nx=true"*) cond="nx" ;; esac
        case "$url" in *if_version=*) exp="\${url#*if_version=}"; exp="\${exp%%&*}" ;; esac
        conflict=0
        if [ "$cond" = "nx" ] && [ "$cur" != 0 ]; then conflict=1; fi
        if [ -n "$exp" ] && [ "$exp" != "$cur" ]; then conflict=1; fi
        if [ "$conflict" = 1 ]; then body='{"detail":"version_conflict"}'; code=409; exitcode=22
        else
          if [ "$cur" = 0 ]; then code=201; else code=200; fi
          printf '%s' "$bodyarg" > "$kvdir/$k"; echo $((cur + 1)) > "$kvdir/$k.ver"
          body='{"key":"'"$k"'"}'
        fi ;;
      *)
        if [ -f "$kvdir/$k" ]; then
          v=$(cat "$kvdir/$k"); ver=$(cat "$kvdir/$k.ver" 2>/dev/null || echo 1)
          case "$ver" in '' | *[!0-9]*) ver=1 ;; esac
          body=$(jq -nc --argjson v "$v" --argjson ver "$ver" '{value:$v,version:$ver}'); code=200
        else body='{"detail":"key_not_found"}'; code=404; fi ;;
    esac
    if [ -n "$out" ]; then printf '%s' "$body" > "$out"; else printf '%s' "$body"; fi
    [ -n "$wantcode" ] && printf '%s' "$code"
    exit "$exitcode" ;;
esac
log "DISPATCH $url"
printf '%s' "\${CURL_STUB_DISPATCH_CODE:-201}"
exit 0
`;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'fleet-guards-'));
  bridgeDir = mkdtempSync(join(tmpdir(), 'fleet-bridge-'));
  lifeDir = mkdtempSync(join(tmpdir(), 'fleet-life-'));
  writeFileSync(join(dir, 'gh'), STUB, { mode: 0o755 });
  writeFileSync(join(lifeDir, 'gh'), LIFE_STUB, { mode: 0o755 });
  writeFileSync(join(lifeDir, 'curl'), LIFE_CURL_STUB, { mode: 0o755 });
  // The bridge talks to more endpoints than the other guards, so it gets its own
  // `gh` (as `gh`), alongside the `curl` stub it dispatches through.
  writeFileSync(join(bridgeDir, 'gh'), BRIDGE_STUB, { mode: 0o755 });
  writeFileSync(join(bridgeDir, 'curl'), CURL_STUB, { mode: 0o755 });
  log = join(dir, 'calls.log');
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(bridgeDir, { recursive: true, force: true });
  rmSync(lifeDir, { recursive: true, force: true });
});

function run(
  script: string,
  env: Record<string, unknown>,
  args: string[] = [],
  stdin?: string,
  binDir = dir
) {
  writeFileSync(log, '');
  rmSync(`${log}.n`, { force: true });
  // A fresh KV store per run, seeded from `KV_SEED` (a JSON object of
  // key -> value). The bridge keeps its checkpoints there now; a shared
  // directory would leak a checkpoint from one test into the next.
  const kvDir = mkdtempSync(join(tmpdir(), 'fleet-kv-'));
  const seed = (env as Record<string, unknown>).KV_SEED as Record<string, unknown> | undefined;
  if (seed) {
    for (const [k, v] of Object.entries(seed)) {
      writeFileSync(join(kvDir, k), typeof v === 'string' ? v : JSON.stringify(v));
    }
  }
  const r = spawnSync('sh', [script, ...args], {
    encoding: 'utf8',
    input: stdin,
    env: {
      ...process.env,
      PATH: `${binDir}:${dir}:${process.env.PATH}`,
      REPO: 'o/r',
      GH_TOKEN: 'x',
      GH_STUB_LOG: log,
      CURL_STUB_LOG: log,
      CURL_STUB_KV_DIR: kvDir,
      OPENHANDS_API_KEY: 'test-key',
      ...env,
    },
  });
  // What the store holds after the run, so a test can assert on the checkpoint
  // itself (key -> parsed value) instead of on a comment body. `.ver` and
  // `.raced` are the stub's version bookkeeping, not keys.
  const kv: Record<string, unknown> = {};
  for (const f of readdirSync(kvDir)) {
    if (f.endsWith('.ver') || f.endsWith('.raced')) continue;
    try {
      kv[f] = JSON.parse(readFileSync(join(kvDir, f), 'utf8'));
    } catch {
      kv[f] = readFileSync(join(kvDir, f), 'utf8');
    }
  }
  rmSync(kvDir, { recursive: true, force: true });
  return {
    status: r.status ?? -1,
    out: `${r.stdout}${r.stderr}`,
    calls: existsSync(log) ? readFileSync(log, 'utf8') : '',
    kv,
  };
}

const runBridge = (env: Record<string, unknown>, args: string[], stdin?: string) =>
  run(BRIDGE, env, args, stdin, bridgeDir);

const runLifecycle = (env: Record<string, unknown>, args: string[]) =>
  run(LIFECYCLE, env, args, undefined, lifeDir);

const runCleanup = (env: Record<string, unknown>, args: string[]) => run(CLEANUP, env, args);

// A full set of green check runs on the tested head, one per required check.
// The API answers `{check_runs: [...]}` per page, which is the shape
// `pr-lifecycle.sh` slurps with `jq -s '[.[].check_runs[]]'`.
const GREEN_CHECKS = JSON.stringify({
  check_runs: [
    'CI scope',
    'Lint',
    'Build',
    'Tests',
    'Security',
    'E2E scope',
    'E2E Tests (Chromium)',
  ].map((name) => ({
    name,
    status: 'completed',
    conclusion: 'success',
    started_at: '2026-11-13T00:00:00Z',
    id: 1,
  })),
});

// The repository labels the guard tests reason about, mirroring `gh label list`
// for every one a test names — `blocked` included, because it is a real label
// and the human path reads `protected_labels()`. A fixture that omits a label
// the guard consults makes that label read as "not protected", and a test built
// on it then proves the opposite of what happens in the repository.
const LABELS =
  'bug\nenhancement\ndocumentation\nrefactor\nchore\nsecurity\nready\nquestion\nblocked\npriority:high\npriority:medium\nstale\nsource:template';

const labeledEvent = (login: string, label: string, opts: { pr?: boolean } = {}) =>
  JSON.stringify({
    action: 'labeled',
    sender: { login },
    label: { name: label },
    ...(opts.pr ? { pull_request: { number: 7 } } : { issue: { number: 7, pull_request: null } }),
  });

// A `unlabeled` event: the guard's restore half. The number is the issue's, so
// the restore path reads that issue's own timeline.
const unlabeledEvent = (login: string, label: string, opts: { pr?: boolean } = {}) =>
  JSON.stringify({
    action: 'unlabeled',
    sender: { login },
    label: { name: label },
    ...(opts.pr ? { pull_request: { number: 7 } } : { issue: { number: 7, pull_request: null } }),
  });

describe('deploy-sdlc-agents.py fleet triggers', () => {
  const read = (p: string) => readFileSync(p, 'utf8');
  const hasPy = spawnSync('python3', ['--version']).status === 0;
  const script = () => read(DEPLOY);
  const block = (name: string) => {
    const s = script();
    const start = s.indexOf(`${name} = {`);
    expect(start, `${name} block`).toBeGreaterThan(-1);
    return s.slice(start, s.indexOf('\n}\n', start));
  };
  const py = (code: string) =>
    spawnSync(
      'python3',
      [
        '-c',
        [
          'import importlib.util, json, sys',
          'spec = importlib.util.spec_from_file_location("d", sys.argv[1])',
          'm = importlib.util.module_from_spec(spec)',
          'spec.loader.exec_module(m)',
          code,
        ].join('\n'),
        DEPLOY,
      ],
      { encoding: 'utf8' }
    );

  it('keeps a single `question` reply owner by retiring both comment triggers', () => {
    // SDLC 16 (`Penjernih issue`) and SDLC 22 (`Diskusi`) both watched a reply on
    // a `question` issue; their filters were byte-identical, so every reply ran
    // both agents for one answer. `Diskusi` was RETIRED on 2026-11-12 (owner
    // decision) and folded into `Triase issue` (SDLC 15). The same defect existed
    // on the reporter's side: the triage bridge sweeps every open non-`ready`
    // issue, so a `question` issue is swept and the reporter's reply reaches
    // SDLC 15 through the bridge too — while SDLC 16's own trigger fired as well.
    // `Penjernih issue` (SDLC 16) was therefore RETIRED the same day (owner
    // decision, option (a) of #1056) and its role folded into SDLC 15's tail.
    // What is left is NO comment-triggered automation for a `question` reply:
    // the bridge is the only dispatcher, so one comment wakes one agent.
    const triggers = block('TRIGGERS');
    expect(triggers).not.toContain('"SDLC 16": {');
    expect(triggers).not.toContain('"SDLC 22": {');
    // The retirement is recorded, not merely disabled: a later deploy must
    // disable it rather than redeploy a prompt that would re-post its comment.
    const retired = block('RETIRED');
    expect(retired).toMatch(/"SDLC 16":/);
    expect(retired).toContain('Penjernih issue');
    // Its managed tail is gone; the reporter-reply role lives in SDLC 15's tail.
    expect(script()).not.toMatch(/"SDLC 16":\s*"""PERILAKU SASARAN/);
    expect(block('TAILS')).toContain('BALASAN PELAPOR');
    // A third automation also watches comments: `Bot sebutan` (SDLC 07) fires on
    // a mention, so a plain `question` reply must not reach it. If its mention
    // gate ever dropped, a reply would start two agents.
    const seven = triggers.slice(
      triggers.indexOf('"SDLC 07": {'),
      triggers.indexOf('},', triggers.indexOf('"SDLC 07": {'))
    );
    expect(seven).toContain('MENTION_FILTER');
    expect(seven).not.toContain("contains(issue.labels[].name, 'question')");
  });

  it('retires `Peninjau arsitektur` (SDLC 04), whose trigger could never fire', () => {
    // 2026-11-12 (owner decision): SDLC 04 watched `pull_request.opened` with a
    // `pull_request.draft == false` filter, but `Tiket jadi PR` (SDLC 06) always
    // opens a DRAFT, and promoting a draft emits `ready_for_review` — not
    // `pull_request.opened`. So the filter never matched a fleet PR: one run in
    // its whole life (2026-10-07), on a placeholder PR it called "safe to
    // delete". Its trigger was never managed by `TRIGGERS` either, so it lived
    // only in the cloud. A dead trigger is retired, not left dark.
    const retired = block('RETIRED');
    expect(retired).toMatch(/"SDLC 04":/);
    expect(retired).toContain('Peninjau arsitektur');
    // It must not become a trigger the script owns: the point is that the fleet
    // does not carry a design reviewer until one is designed on purpose.
    expect(block('TRIGGERS')).not.toContain('"SDLC 04": {');
    // No managed tail was ever authored for it — retiring one that never existed
    // would be a no-op that hides the real state.
    expect(script()).not.toMatch(/"SDLC 04":\s*"""PERILAKU SASARAN/);
    // The role is not silently reassigned: the review gate's tail does not claim
    // a design/RFC/ADR pass it never had.
    const tails = block('TAILS');
    expect(tails).not.toMatch(/tinjau dokumen desain/i);
    expect(tails).not.toMatch(/\bADR\b/);
  });

  it('runs `Tiket jadi PR` on the daily cron, and sends a complete trigger', () => {
    // The 2026-11-11 rewrite dropped the `bot-implement` event trigger and left
    // `{"on": ["schedule"]}` behind — not a trigger at all. `schedule` is not a
    // GitHub event type, the discriminator only accepts `cron`/`event`, and no
    // cron slot was ever named, so the one automation that opens pull requests
    // would have gone quiet the moment it was deployed. Assert the real shape.
    const triggers = block('TRIGGERS');
    expect(triggers).toContain(
      '"SDLC 06": {"type": "cron", "schedule": "0 8 * * *", "timezone": "Asia/Jakarta"}'
    );
    // 08:00 WIB: the quota refills at 07:00, and 09:00 belongs to `Pemburu bug`.
    expect(triggers).not.toMatch(/"SDLC 06": \{"on": \["schedule"\]\}/);
    expect(triggers).not.toMatch(/\["schedule"\]/);
    // The dead label filter must not survive on the entry itself.
    const entry = triggers.slice(triggers.indexOf('"SDLC 06"'), triggers.indexOf('"SDLC 18"'));
    expect(entry).not.toContain('bot-implement');
    expect(entry).not.toContain('"filter"');
    // `Tiket jadi PR` is switched off for now (2026-11-12, sandbox quota), but
    // the cron entry stays so a re-enable restores the slot. 09:00 now belongs to
    // `Pemburu bug` (SDLC 19) — a real slot, not a collision.
    expect(triggers).toContain(
      '"SDLC 19": {"type": "cron", "schedule": "0 9 * * *", "timezone": "Asia/Jakarta"}'
    );
  });

  it.skipIf(!hasPy)('completes a trigger fragment against the live trigger before PATCHing', () => {
    // `PATCH {trigger}` validates the trigger as a whole and replaces it: a bare
    // `{"filter": …}` is `422 union_tag_invalid`, and merging a cron into an
    // event leaves the dead event keys behind. Every `TRIGGERS` entry but SDLC
    // 06 is a fragment, so without completion none of them could deploy.
    const r = py(
      [
        'import json',
        'event = {"on": "issue_comment.created", "type": "event", "filter": "OLD", "source": "github", "wake_agent": True, "destination": "dispatch_run", "turn_text_expr": None, "subject_key_expr": None}',
        'frag = m.target_trigger(event, {"filter": "NEW"})',
        'cron = m.target_trigger(event, {"type": "cron", "schedule": "0 8 * * *", "timezone": "Asia/Jakarta"})',
        'res = {',
        '  "fragment_keeps_kind": frag["type"] == "event" and frag["on"] == "issue_comment.created" and frag["source"] == "github",',
        '  "fragment_overrides_owned": frag["filter"] == "NEW",',
        '  "fragment_keeps_destination": frag["destination"] == "dispatch_run",',
        '  "cron_is_bare": cron == {"type": "cron", "schedule": "0 8 * * *", "timezone": "Asia/Jakarta"},',
        '  "cron_drops_event_keys": not ({"on", "filter", "source", "destination"} & set(cron)),',
        '  "idempotent": m.target_trigger(frag, {"filter": "NEW"}) == frag,',
        '}',
        'print(json.dumps(res))',
      ].join('\n')
    );
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({
      fragment_keeps_kind: true,
      fragment_overrides_owned: true,
      fragment_keeps_destination: true,
      cron_is_bare: true,
      cron_drops_event_keys: true,
      idempotent: true,
    });
  });

  it.skipIf(!hasPy)(
    'never wakes an automation on `ready_for_review`, only on a manual review request',
    () => {
      // `Gerbang tinjau PR` (SDLC 18) used to also carry
      // `pull_request.ready_for_review`, so it could start in the middle of CI,
      // read the check runs once, find them still running and stop without
      // reviewing — a run spent for nothing (#840). The trigger is now only
      // `pull_request.review_requested`; the deterministic caller is
      // `pr-lifecycle.yml`, which dispatches once every required check is green.
      // The deploy PATCHes the live trigger from this dict, so a re-added
      // `ready_for_review` here would silently restore the defect.
      const r = py(
        ['import json', 'print(json.dumps({"sdlc18": m.TRIGGERS.get("SDLC 18")}))'].join('\n')
      );
      expect(r.status, r.stderr).toBe(0);
      const parsed = JSON.parse(r.stdout) as { sdlc18: { on?: string[] } | null };
      // The gate keeps a trigger of its own; dropping the entry would make the
      // deploy skip the gate entirely and leave it on whatever it last had.
      expect(parsed.sdlc18).toBeTruthy();
      expect(parsed.sdlc18?.on).toEqual(['pull_request.review_requested']);
      // The gate must not be woken by the ready transition: it fires while CI is
      // still running, which is exactly the wasted run #840 reports.
      expect(parsed.sdlc18?.on ?? []).not.toContain('pull_request.ready_for_review');
    }
  );

  it('records every disabled automation in RETIRED, so a deploy cannot leave it dark', () => {
    // `Audit Kematangan` was switched off by hand on 2026-11-10 and never listed,
    // so its monthly report simply stopped with no document naming it. The
    // deploy treats an unlisted automation as live; the list is the only thing
    // that makes a retirement visible.
    expect(block('RETIRED')).toContain('"Audit Kematangan"');
  });

  it('retires the three automations the 2026-11-12 quota cut turned off', () => {
    // The daily sandbox limit is 20 and demand was ~100 runs/day, so the owner
    // cut `Pengelola dokumentasi` (SDLC 14, `push` to main), folded `Reproduksi
    // bug` (SDLC 05) into triage, and switched `Tiket jadi PR` (SDLC 06) off for
    // now. A disabled automation that is not listed here is treated as live and
    // redeployed, so each one must have an entry — and `SDLC 06` must say it is
    // temporary, because it is the only PR opener the pipeline has.
    const retired = block('RETIRED');
    for (const key of ['"SDLC 05"', '"SDLC 14"', '"SDLC 06"']) {
      expect(retired, `${key} must be listed in RETIRED`).toContain(key);
    }
    expect(retired).toContain('SEMENTARA');
  });

  it('folds bug reproduction into triage, so one bug report wakes one agent', () => {
    // SDLC 05 fired on `issues.opened` + label `bug` — the same events triage
    // owns — so one bug report used two sandbox slots. The role must survive as
    // text in the SDLC 15 tail, not just as a RETIRED entry.
    const r = py(
      [
        'import json',
        'live = "Triase issue ini dengan KRITIS\\nPERILAKU SASARAN"',
        'new = m.new_prompt("SDLC 15 · Triase issue", live)',
        'tail = new[new.find("PERILAKU SASARAN"):]',
        'print(json.dumps({"has_repro": "REPRODUKSI UNTUK LAPORAN BUG" in tail}))',
      ].join('\n')
    );
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ has_repro: true });
  });

  it('routes a `Pemburu bug` vulnerability to a private advisory, never a public issue', () => {
    // The repository is public, so a vulnerability filed as an issue discloses it
    // before a fix exists. The hunter's tail must name the private advisory path
    // and the `adminypc` token (a private advisory needs security-advisory write,
    // which `cipansor-bot` does not have).
    const tail = block('TAILS');
    expect(tail).toContain('security/advisories');
    expect(tail).toContain('JANGAN PERNAH membuka issue publik');
    expect(tail).toContain('GITHUB_TOKEN');
  });

  it('routes a triage-discovered vulnerability to a private advisory, not a public comment', () => {
    // `Triase issue` now reproduces bug reports, so it can be the one that first
    // proves an exploitable defect. The repository is public: pasting the
    // exploit steps into the triage comment (or the issue body) discloses it
    // before a fix exists. The triage tail must carry the same private-advisory
    // rule the hunter has.
    const tail = block('TAILS');
    expect(tail).toContain('KERENTANAN — JANGAN DIPUBLIKASIKAN');
    expect(tail).toContain('security/advisories');
    expect(tail).toContain('JANGAN memasang `ready` untuk kerentanan');
  });

  it('puts reproduction evidence where the triage result goes, not in a second comment', () => {
    // Final triage forbids a comment and writes only the body; the reproduction
    // instruction must not demand a comment, or a reproducible bug that becomes
    // `ready` in one run either loses its evidence or breaks the rule.
    const tail = block('TAILS');
    expect(tail).toContain('DI TEMPAT YANG SAMA dengan putusan triase');
    expect(tail).toContain('jangan menulis komentar tambahan hanya untuk bukti');
    // The summary template must have a slot for the evidence.
    expect(tail).toContain('Bukti reproduksi (perintah + keluaran)');
    // Every description of the rule must agree. The `RETIRED` note for SDLC 05
    // once said the evidence is pasted "ke komentar triase" — the same drift a
    // reviewer caught in the PR body. Nothing in the script may pin the evidence
    // to a comment unconditionally.
    expect(script()).not.toContain('ditempel ke komentar triase');
  });

  it('never reintroduces the retired AI-disclosure footer mandate', () => {
    // The fleet dropped the footer on 2026-10-14: the anti-loop guard is the
    // comment's author, not a footer line, and `strip_footer_mandate` removes
    // the mandate from every prompt. A managed tail that demands it again ships
    // a prompt that contradicts the fleet convention.
    const script = read(join(REPO_ROOT, 'scripts', 'deploy-sdlc-agents.py'));
    const tails = script.slice(
      script.indexOf('TAILS = {'),
      script.indexOf('\n}', script.indexOf('TAILS = {'))
    );
    expect(tails).not.toContain('Akhiri setiap komentar dengan footer');
    expect(tails).not.toContain('baris footer AI-disclosure');
  });

  it('marks the retired agents as retired in the role catalog', () => {
    // `docs/SDLC-FLOW.md` is the operational reference. A catalog row that still
    // assigns work to `Reproduksi bug` or `Pengelola dokumentasi` without the
    // retirement note contradicts the sections that do mark them inactive.
    const flow = read(join(REPO_ROOT, 'docs', 'SDLC-FLOW.md'));
    const catalog = flow.slice(flow.indexOf('## Peran — siapa berbuat sebagai siapa'));
    for (const name of ['Reproduksi bug', 'Pengelola dokumentasi']) {
      const row = catalog.split('\n').find((l) => l.startsWith(`| ${name} `));
      expect(row, `${name} row must exist`).toBeTruthy();
      expect(row, `${name} must be marked retired`).toContain('dipensiunkan 2026-11-12');
    }
    const tiket = catalog.split('\n').find((l) => l.startsWith('| Tiket jadi PR '));
    expect(tiket).toContain('Dimatikan sementara 2026-11-12');
  });

  it('leaves `Pemindai celah uji` running: it finds untested behaviour, not vulnerabilities', () => {
    // The owner asked to fold it into `Pemburu bug` only if it scanned for
    // vulnerabilities, and to leave it alone otherwise. Its job is test gaps, so
    // it must stay enabled and out of RETIRED.
    expect(script()).toContain('"SDLC 09": {"type": "cron", "schedule": "15 8 * * 1"');
    expect(block('RETIRED')).not.toContain('"SDLC 09"');
  });

  it('keeps the fleet cron slots distinct', () => {
    // Two automations must not share a cron slot (invariant 20). The slots the
    // 2026-11-12 change touched are the ones a re-enable would restore, so pin
    // them here: 08:00 SDLC 06, 08:15 Mon SDLC 09, 09:00 SDLC 19, 06:00 Mon SDLC 20.
    const r = py(
      [
        'import json',
        'want = {',
        '  "SDLC 06": "0 8 * * *",',
        '  "SDLC 09": "15 8 * * 1",',
        '  "SDLC 19": "0 9 * * *",',
        '  "SDLC 20": "0 6 * * 1",',
        '}',
        'out = {}',
        'for key, sched in want.items():',
        '    got = next(v for k, v in m.TRIGGERS.items() if k == key)',
        '    out[key] = [got.get("schedule"), got.get("schedule") == sched]',
        'print(json.dumps(out))',
      ].join('\n')
    );
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout) as Record<string, [string, boolean]>;
    for (const [key, [sched, ok]] of Object.entries(out)) {
      expect(ok, `${key} cron is ${sched}`).toBe(true);
    }
    const schedules = Object.values(out).map(([s]) => s);
    expect(new Set(schedules).size).toBe(schedules.length);
  });

  it('keeps the deleted `automation-health` label out of the fleet prompts', () => {
    // The label was dropped from the taxonomy on 2026-11-11. A prompt that still
    // tells its agent to label an issue with it produces a label-less issue.
    expect(script()).not.toContain('dan `automation-health`');
    expect(script()).not.toContain('label `automation-health`');
  });

  it('strips every deleted label from the live prompt it rewrites', () => {
    // `POST /issues/<n>/labels` CREATES a missing label, so a tail that still
    // applies `pending-maintainer` re-creates it on the repository on every run.
    // The rewrite must converge the live text, not only the blocks the script
    // authors. This is the guard for the 2026-11-11 defect: the pattern for the
    // label-ownership bullet stopped at "memasangnya." while the live bullet
    // names two more labels, so `bot-implement`/`rilis-disetujui`/
    // `rilis-ditolak` survived in all 19 live prompts.
    const r = py(
      [
        'import json',
        'DELETED = ["needs-info", "pending-maintainer", "bot-implement", "rilis-disetujui", "rilis-ditolak", "bug-hunter"]',
        'live = {',
        '  "SDLC 06 · Tiket jadi PR": "automation lain yang menemukan masalah membuka ISSUE, bukan PR, lalu `bot-implement` menyerahkannya ke `Tiket jadi PR`. Hanya `cipansor-bot` (GITHUB_BOT_TOKEN) yang boleh memasang label. Jangan pasang label apa pun lewat `GITHUB_TOKEN`. `bot-implement`, `rilis-disetujui`, `rilis-ditolak` adalah keputusan maintainer — jangan pernah memasangnya.\\nSebelum memasang `ready`, cabut dulu `question`/`needs-info`/`pending-maintainer`/`blocked` yang bertentangan.\\nPERILAKU SASARAN (level agentic)\\ntail",',
        '  "SDLC 05 · Reproduksi bug": "agar maintainer bisa menerapkan `ready` — JANGAN menerapkan `ready` atau `needs-info` sendiri; gerbang manusia tetap milik manusia.\\nPERILAKU SASARAN (level agentic)\\ntail",',
        '  "SDLC 20 · Pemindai standar": "satu prioritas, dan `pending-maintainer` (artinya: menunggu maintainer memutuskan apakah dilanjutkan — menambahkan `ready` memulai implementasi).\\nPERILAKU SASARAN (level agentic)\\ntail",',
        '}',
        'res = {}',
        'for name, prompt in live.items():',
        '    new = m.new_prompt(name, prompt)',
        '    res[name] = {lab: new.count(lab) for lab in DELETED}',
        'print(json.dumps(res))',
      ].join('\n')
    );
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout) as Record<string, Record<string, number>>;
    expect(Object.keys(out).length).toBe(3);
    for (const [name, counts] of Object.entries(out)) {
      for (const [label, n] of Object.entries(counts)) {
        expect(n, `${name} still names \`${label}\``).toBe(0);
      }
    }
    // The rewrite must not leave a dangling connector where the label list was.
    expect(out).not.toHaveProperty('SDLC 05 · Reproduksi bug.__missing__');
  });
});

describe('label-guard.sh', () => {
  it('removes a protected label applied by a person and says so once', () => {
    const { calls, out } = run(
      LABEL_GUARD,
      { GH_STUB_LABELS: LABELS, GH_STUB_PERM: 'triage' },
      ['--stdin'],
      labeledEvent('someone', 'ready')
    );
    expect(calls).toContain('UNLABEL');
    expect(calls).toContain('/issues/7/labels/ready');
    expect(calls).toContain('COMMENT');
    expect(out).toContain('Removed label');
  });

  it('reports `revoked=1` only when it removed a label, so the relabel runs once (#838)', () => {
    // `label-guard.yml` gates the bridge's `--relabel` call on this output: a run
    // that removed nothing must not wake the triage owner, or an ordinary human
    // label on an untriaged issue would dispatch a relabel every time.
    const outFile = join(dir, 'guard-output');
    const revoked = (label: string, actor: string) => {
      writeFileSync(outFile, '');
      run(
        LABEL_GUARD,
        { GH_STUB_LABELS: LABELS, GH_STUB_PERM: 'triage', GITHUB_OUTPUT: outFile },
        ['--stdin'],
        labeledEvent(actor, label)
      );
      return readFileSync(outFile, 'utf8');
    };
    expect(revoked('ready', 'someone')).toContain('revoked=1');
    // The bot's own label is left in place — nothing revoked.
    expect(revoked('ready', 'cipansor-bot')).not.toContain('revoked=1');
  });

  it('points a collaborator at @cipansor-bot and claims no human-decision label', () => {
    // "Sebutkan apa yang Anda inginkan" named no channel, and `bot-implement`
    // was removed on 2026-11-11, so the old tail was both vague and false.
    const { calls } = run(
      LABEL_GUARD,
      { GH_STUB_LABELS: LABELS, GH_STUB_PERM: 'write' },
      ['--stdin'],
      labeledEvent('someone', 'ready')
    );
    expect(calls).toContain('@cipansor-bot');
    expect(calls).not.toContain('keputusan manusia');
  });

  it('keeps a triage collaborator on the mention path', () => {
    // `triage` is the permission a person needs to apply a label at all, and a
    // triage collaborator still satisfies `COLLABORATOR` in `MENTION_FILTER`, so
    // the notice must not divert them to the maintainer. Regression: the first
    // version treated every permission outside admin/maintain/write as an
    // outsider, so a triage collaborator was told the bot would not answer them.
    // `permission: read` with `role_name: triage` is the case that forces the
    // script to read *both* fields: a triage collaborator whose coarse
    // permission reads like an outsider's must still reach the mention path.
    for (const perm of [
      { GH_STUB_PERM: 'triage' },
      { GH_STUB_PERM: 'read', GH_STUB_ROLE: 'triage' },
    ]) {
      const { calls } = run(
        LABEL_GUARD,
        { GH_STUB_LABELS: LABELS, ...perm },
        ['--stdin'],
        labeledEvent('triager', 'ready')
      );
      expect(calls, JSON.stringify(perm)).toContain('COMMENT');
      expect(calls, JSON.stringify(perm)).toContain('@cipansor-bot');
      expect(calls, JSON.stringify(perm)).not.toContain('maintainer');
    }
  });

  it('sends an outside reporter to the maintainer, not to a mention that is filtered out', () => {
    // `Bot sebutan` (SDLC 07) only forwards a mention from an
    // OWNER/MEMBER/COLLABORATOR, so telling a non-collaborator to mention the
    // bot sends them to a door that never opens. An unrelated public account
    // reads as `read`, not `none`.
    for (const perm of ['read', 'none']) {
      const { calls } = run(
        LABEL_GUARD,
        { GH_STUB_LABELS: LABELS, GH_STUB_PERM: perm },
        ['--stdin'],
        labeledEvent('outsider', 'ready')
      );
      expect(calls, perm).toContain('COMMENT');
      expect(calls, perm).toContain('maintainer');
      expect(calls, perm).not.toContain('@cipansor-bot');
    }
  });

  it('leaves a label the bot applied', () => {
    const { calls } = run(
      LABEL_GUARD,
      { GH_STUB_LABELS: LABELS },
      ['--stdin'],
      labeledEvent('cipansor-bot', 'ready')
    );
    expect(calls).not.toContain('UNLABEL');
    expect(calls).not.toContain('COMMENT');
  });

  it('leaves a label a GitHub App applied', () => {
    const { calls } = run(
      LABEL_GUARD,
      { GH_STUB_LABELS: LABELS },
      ['--stdin'],
      labeledEvent('github-actions[bot]', 'ready')
    );
    expect(calls).not.toContain('UNLABEL');
  });

  it('has no human-decision label left: every one of them is revoked', () => {
    // `bot-implement` was the last exception and was removed on 2026-11-11 (the
    // fleet implements from `ready` now). `rilis-disetujui`/`rilis-ditolak` were
    // dropped 2026-11-09. A person applying any label is revoked; only the bot
    // and a GitHub App may label.
    const { calls } = run(
      LABEL_GUARD,
      { GH_STUB_LABELS: LABELS, GH_STUB_PERM: 'admin' },
      ['--stdin'],
      labeledEvent('adminypc', 'ready')
    );
    expect(calls).toContain('UNLABEL');
  });

  it('leaves the issue template’s type label, applied when the issue opens', () => {
    // #842: each issue form sets its own type label the moment an issue is
    // created (one form per type, 2026-11-11), so revoking it fights the
    // template and posts a notice on every new issue. The type label is the
    // reporter's declared intent; the triage owner sets the correct one on top.
    for (const label of ['bug', 'enhancement', 'documentation', 'refactor', 'chore', 'security']) {
      const { calls, out } = run(
        LABEL_GUARD,
        { GH_STUB_LABELS: LABELS },
        ['--stdin'],
        labeledEvent('adminypc', label)
      );
      expect(calls, label).not.toContain('UNLABEL');
      expect(calls, label).not.toContain('COMMENT');
      expect(out, label).toContain('not a protected label');
    }
  });

  it('revokes a template type label applied to a pull request', () => {
    // The template exemption is for issues: a PR has no issue form, and
    // `issue-label-sync.sh` reads a PR's type as a claim to match the linked
    // issue — a manually applied `bug` on an `enhancement` PR fails that check.
    // So on a PR the type label is protected and revoked.
    const { calls, out } = run(
      LABEL_GUARD,
      { GH_STUB_LABELS: LABELS, GH_STUB_PERM: 'admin' },
      ['--stdin'],
      labeledEvent('adminypc', 'bug', { pr: true })
    );
    expect(calls).toContain('/issues/7/labels/bug');
    expect(out).toContain('Removed label');
  });

  it('leaves a label that is not in the repository', () => {
    const { calls } = run(
      LABEL_GUARD,
      { GH_STUB_LABELS: LABELS },
      ['--stdin'],
      labeledEvent('someone', 'made-up-label')
    );
    expect(calls).not.toContain('UNLABEL');
  });

  it('works on a pull request, whose number is its issue number', () => {
    const { calls } = run(
      LABEL_GUARD,
      { GH_STUB_LABELS: LABELS },
      ['--stdin'],
      labeledEvent('someone', 'priority:high', { pr: true })
    );
    expect(calls).toContain('/issues/7/labels/priority:high');
  });

  it('does not stack a second notice', () => {
    const { calls } = run(
      LABEL_GUARD,
      { GH_STUB_LABELS: LABELS, GH_STUB_COMMENTS: `Label dicabut <!-- label-guard:revoked -->` },
      ['--stdin'],
      labeledEvent('someone', 'ready')
    );
    expect(calls).toContain('UNLABEL');
    expect(calls).not.toContain('COMMENT');
  });

  it('restores a bot-applied label a person removed, and says so once', () => {
    // The other half of the policy (#838 follow-up): a removal is not a way to
    // overrule the bot. The issue's own timeline says the bot applied the label
    // last, so the guard puts it back and posts one restore notice.
    const { calls, out } = run(
      LABEL_GUARD,
      { GH_STUB_LABELS: LABELS, GH_STUB_EVENTS: 'cipansor-bot' },
      ['--stdin'],
      unlabeledEvent('someone', 'ready')
    );
    expect(calls).toContain('RESTORE_LABEL');
    expect(calls).toContain('labels[]=ready');
    expect(calls).toContain('COMMENT');
    expect(calls).toContain('label-guard:restored');
    expect(out).toContain('Restored label');
  });

  it('restores a bot-applied type label a person removed on an issue', () => {
    // `bug` is in ALLOWED_LABELS: the issue forms apply a type label themselves,
    // so the *standard* path leaves it. But the *restore* half must still put
    // back a type label the bot applied and a person removed — the case #838
    // reports. `protected_labels()` drops ALLOWED_LABELS on an issue, so using it
    // here would never restore a type label and the issue would stay without one.
    const { calls, out } = run(
      LABEL_GUARD,
      { GH_STUB_LABELS: LABELS, GH_STUB_EVENTS: 'cipansor-bot' },
      ['--stdin'],
      unlabeledEvent('someone', 'bug')
    );
    expect(calls).toContain('RESTORE_LABEL');
    expect(calls).toContain('labels[]=bug');
    expect(out).toContain('Restored label');
  });

  it('does not restore a type label when the issue now carries a different type', () => {
    // A person who removes the bot's type while holding another type is changing
    // the type. Restoring the old one would leave two types, which
    // `issue-label-sync` refuses (`more than one type`), so the guard leaves the
    // single remaining type and hands the reconciliation to the triage owner.
    const { calls, out } = run(
      LABEL_GUARD,
      {
        GH_STUB_LABELS: LABELS,
        GH_STUB_EVENTS: 'cipansor-bot',
        GH_STUB_CURRENT: 'enhancement',
      },
      ['--stdin'],
      unlabeledEvent('someone', 'bug')
    );
    expect(calls).not.toContain('RESTORE_LABEL');
    expect(calls).not.toContain('COMMENT');
    expect(out).toContain('enhancement');
  });

  it('restores a type label when the surviving labels are not a type', () => {
    // The conflict check must not overcorrect: a surviving priority (or status)
    // label is not a competing type, so the bot's type still comes back.
    const { calls } = run(
      LABEL_GUARD,
      {
        GH_STUB_LABELS: LABELS,
        GH_STUB_EVENTS: 'cipansor-bot',
        GH_STUB_CURRENT: 'priority:high',
      },
      ['--stdin'],
      unlabeledEvent('someone', 'bug')
    );
    expect(calls).toContain('RESTORE_LABEL');
    expect(calls).toContain('labels[]=bug');
  });

  it('reports the type conflict so the workflow dispatches the triage owner', () => {
    // The guard cannot dispatch (the bridge does), so it signals the conflict
    // through an output and `label-guard.yml` calls the bridge's
    // `--type-conflict` mode — the triage owner owns the taxonomy and revokes
    // the wrong type (docs/LABELS.md).
    const outFile = join(dir, 'guard-output');
    writeFileSync(outFile, '');
    run(
      LABEL_GUARD,
      {
        GH_STUB_LABELS: LABELS,
        GH_STUB_EVENTS: 'cipansor-bot',
        GH_STUB_CURRENT: 'enhancement',
        GITHUB_OUTPUT: outFile,
      },
      ['--stdin'],
      unlabeledEvent('someone', 'bug')
    );
    expect(readFileSync(outFile, 'utf8')).toContain('type_conflict=1');
  });

  it('does not restore a label a person last applied', () => {
    // Only the bot's own label comes back; a person's label stays gone (the
    // standard path would have revoked it anyway).
    const { calls, out } = run(
      LABEL_GUARD,
      { GH_STUB_LABELS: LABELS, GH_STUB_EVENTS: 'adminypc' },
      ['--stdin'],
      unlabeledEvent('someone', 'ready')
    );
    expect(calls).not.toContain('RESTORE_LABEL');
    expect(out).toContain('last applied by');
  });

  it('does not restore a label the bot or a GitHub App removed', () => {
    // A bot removal is deliberate: the fleet withdrawing a contradictory `ready`,
    // `stale-sweep` closing, `issue-label-sync` correcting. Restoring it would
    // undo the guard's own work.
    for (const remover of ['cipansor-bot', 'github-actions[bot]']) {
      const { calls, out } = run(
        LABEL_GUARD,
        { GH_STUB_LABELS: LABELS, GH_STUB_EVENTS: 'cipansor-bot' },
        ['--stdin'],
        unlabeledEvent(remover, 'ready')
      );
      expect(calls, `remover ${remover}`).not.toContain('RESTORE_LABEL');
      expect(out).toContain('left off');
    }
  });

  it('does not restore a bot `ready` when the issue now carries question or blocked', () => {
    // Restoring `ready` beside an exclusion would recreate the conflict rule 8
    // forbids. The current label set — not the payload — is what is checked.
    for (const excl of ['question', 'blocked']) {
      const { calls, out } = run(
        LABEL_GUARD,
        { GH_STUB_LABELS: LABELS, GH_STUB_EVENTS: 'cipansor-bot', GH_STUB_CURRENT: excl },
        ['--stdin'],
        unlabeledEvent('someone', 'ready')
      );
      expect(calls, `${excl}`).not.toContain('RESTORE_LABEL');
      expect(out).toContain(`contradicts '${excl}'`);
    }
  });

  it('does not restore when the events read fails, and warns', () => {
    // A read failure must never be read as "safe to restore" — the rule the whole
    // restore path is built on.
    const { calls, out } = run(
      LABEL_GUARD,
      { GH_STUB_LABELS: LABELS, GH_STUB_EVENTS_FAIL: '1' },
      ['--stdin'],
      unlabeledEvent('someone', 'ready')
    );
    expect(calls).not.toContain('RESTORE_LABEL');
    expect(out).toContain('::warning::');
  });

  it('does not restore a label that is not in the repository', () => {
    const { calls } = run(
      LABEL_GUARD,
      { GH_STUB_LABELS: LABELS, GH_STUB_EVENTS: 'cipansor-bot' },
      ['--stdin'],
      unlabeledEvent('someone', 'not-a-label')
    );
    expect(calls).not.toContain('RESTORE_LABEL');
  });

  it('does not post a second restore notice when the marker is already there', () => {
    const { calls } = run(
      LABEL_GUARD,
      {
        GH_STUB_LABELS: LABELS,
        GH_STUB_EVENTS: 'cipansor-bot',
        GH_STUB_COMMENTS: '<!-- label-guard:restored -->',
      },
      ['--stdin'],
      unlabeledEvent('someone', 'ready')
    );
    expect(calls).toContain('RESTORE_LABEL');
    expect(calls).not.toContain('COMMENT');
  });

  it('reads the newest actor across a paginated timeline', () => {
    // `--paginate` concatenates each page's output oldest-first, so the last
    // non-empty line is the newest `labeled` event. A page with no match emits an
    // empty line, which must not be read as the actor (that would skip a restore
    // the bot does own).
    const { calls } = run(
      LABEL_GUARD,
      { GH_STUB_LABELS: LABELS, GH_STUB_EVENTS: 'someone\n\ncipansor-bot' },
      ['--stdin'],
      unlabeledEvent('someone', 'ready')
    );
    expect(calls).toContain('RESTORE_LABEL');
  });

  it('removes a `ready` that contradicts an open question, even from the bot', () => {
    const { calls, out } = run(
      LABEL_GUARD,
      { GH_STUB_LABELS: LABELS, GH_STUB_CURRENT: 'ready\nquestion\nbug' },
      ['--stdin'],
      labeledEvent('cipansor-bot', 'ready')
    );
    expect(calls).toContain('/issues/7/labels/ready');
    expect(calls).toContain('COMMENT');
    expect(out).toContain("contradicts 'question'");
  });

  it('removes a `ready` that contradicts `question`', () => {
    // `needs-info` was removed on 2026-11-11; `question` is the one "still being
    // discussed" label, and it still wins over `ready`.
    const { calls } = run(
      LABEL_GUARD,
      { GH_STUB_LABELS: LABELS, GH_STUB_CURRENT: 'ready\nquestion' },
      ['--stdin'],
      labeledEvent('cipansor-bot', 'ready')
    );
    expect(calls).toContain('/issues/7/labels/ready');
  });

  it('removes a `ready` that contradicts `blocked`, even from the bot', () => {
    const { calls, out } = run(
      LABEL_GUARD,
      { GH_STUB_LABELS: LABELS, GH_STUB_CURRENT: 'ready\nblocked\nbug' },
      ['--stdin'],
      labeledEvent('cipansor-bot', 'ready')
    );
    expect(calls).toContain('/issues/7/labels/ready');
    expect(calls).toContain('COMMENT');
    expect(out).toContain("contradicts 'blocked'");
  });

  it('keeps `blocked` when it wins over a conflicting `ready`', () => {
    const { calls } = run(
      LABEL_GUARD,
      { GH_STUB_LABELS: LABELS, GH_STUB_CURRENT: 'ready\nblocked' },
      ['--stdin'],
      labeledEvent('cipansor-bot', 'blocked')
    );
    expect(calls).toContain('/issues/7/labels/ready');
    expect(calls).not.toContain('/issues/7/labels/blocked');
  });

  it('revokes a person’s `blocked` and leaves the bot’s `ready` — so the fixture must list it', () => {
    // A person applying `blocked` takes the standard path, not the conflict
    // path: `blocked` is a real repository label, so it is protected and revoked
    // like any other, and the bot's `ready` stands. The fixture omission was not
    // cosmetic — with `blocked` missing from `LABELS` the guard reads it as "not
    // protected", leaves it in place, and then withdraws `ready` as the conflict:
    // the opposite of what the repository does.
    const { calls, out } = run(
      LABEL_GUARD,
      {
        GH_STUB_LABELS: LABELS,
        GH_STUB_PERM: 'admin',
        GH_STUB_CURRENT: 'ready\nblocked',
      },
      ['--stdin'],
      labeledEvent('adminypc', 'blocked')
    );
    expect(calls).toContain('/issues/7/labels/blocked');
    expect(calls).not.toContain('/issues/7/labels/ready');
    expect(out).toContain("Removed label 'blocked'");
  });

  it('leaves `ready` alone when nothing contradicts it', () => {
    const { calls } = run(
      LABEL_GUARD,
      { GH_STUB_LABELS: LABELS, GH_STUB_CURRENT: 'ready\nbug\npriority:high' },
      ['--stdin'],
      labeledEvent('cipansor-bot', 'ready')
    );
    expect(calls).not.toContain('UNLABEL');
  });

  it('revokes the human-applied exclusion and keeps the legitimate `ready`', () => {
    const { calls } = run(
      LABEL_GUARD,
      { GH_STUB_LABELS: LABELS, GH_STUB_PERM: 'admin', GH_STUB_CURRENT: 'ready\nquestion' },
      ['--stdin'],
      labeledEvent('adminypc', 'question')
    );
    // `question` (the event label) is revoked; `ready` is left in place.
    expect(calls).toContain('/issues/7/labels/question');
    expect(calls).not.toContain('/issues/7/labels/ready');
  });

  it('removes `ready` and still revokes a human label added during the conflict', () => {
    // The reviewer's scenario: with `ready`+`question` present, a person adds
    // `priority:high`. Removing `ready` must not swallow the standard path's
    // revocation of that protected label.
    const { calls } = run(
      LABEL_GUARD,
      {
        GH_STUB_LABELS: LABELS,
        GH_STUB_PERM: 'triage',
        GH_STUB_CURRENT: 'ready\nquestion',
      },
      ['--stdin'],
      labeledEvent('someone', 'priority:high')
    );
    expect(calls).toContain('/issues/7/labels/ready');
    expect(calls).toContain('/issues/7/labels/priority:high');
  });

  it('removes `ready` when a second exclusion survives the event label', () => {
    // The reviewer's scenario: `ready`+`blocked` present, a human adds
    // `question`. Revoking `question` does not clear `blocked`, so the issue
    // stays contradictory — `ready` must go too.
    const { calls } = run(
      LABEL_GUARD,
      {
        GH_STUB_LABELS: LABELS,
        GH_STUB_PERM: 'admin',
        GH_STUB_CURRENT: 'ready\nquestion\nblocked',
      },
      ['--stdin'],
      labeledEvent('adminypc', 'question')
    );
    expect(calls).toContain('/issues/7/labels/ready');
    expect(calls).toContain('/issues/7/labels/question');
  });

  it('removes `ready` when a conflict exists and the event label is unrelated', () => {
    const { calls } = run(
      LABEL_GUARD,
      { GH_STUB_LABELS: LABELS, GH_STUB_CURRENT: 'ready\nquestion' },
      ['--stdin'],
      labeledEvent('cipansor-bot', 'priority:high')
    );
    expect(calls).toContain('/issues/7/labels/ready');
  });
});

describe('reaction.sh', () => {
  it('reacts eyes on the issue and replaces the earlier reaction', () => {
    const { calls } = run(
      REACTION,
      { GH_STUB_LOGIN: 'cipansor-bot', GH_STUB_REACTIONS: '123 eyes' },
      ['7']
    );
    expect(calls).toContain('UNREACT');
    expect(calls).toContain('/reactions/123');
    expect(calls).toContain('REACT_ISSUE');
  });

  it('reacts on a comment when given its id', () => {
    const { calls } = run(REACTION, { GH_STUB_LOGIN: 'cipansor-bot' }, ['7', '555']);
    expect(calls).toContain('REACT_COMMENT');
    expect(calls).toContain('/issues/comments/555/reactions');
  });
});

describe('acknowledge.sh', () => {
  const event = (opts: {
    association?: string;
    labels?: string[];
    body?: string;
    login?: string;
    type?: string;
  }) =>
    JSON.stringify({
      action: 'created',
      comment: {
        id: 555,
        body: opts.body ?? 'A reply',
        author_association: opts.association ?? 'NONE',
        user: { login: opts.login ?? 'reporter', type: opts.type ?? 'User' },
      },
      issue: { number: 7, labels: (opts.labels ?? []).map((name) => ({ name })) },
    });

  it('acknowledges an @cipansor-bot mention', () => {
    const { calls } = run(
      ACKNOWLEDGE,
      { GH_STUB_LOGIN: 'cipansor-bot' },
      ['--stdin'],
      event({ association: 'OWNER', body: '@cipansor-bot please look' })
    );
    expect(calls).toContain('REACT_COMMENT');
  });

  it('does not acknowledge an outsider’s @cipansor-bot mention', () => {
    // `Bot sebutan` is maintainer-triggered; a stray mention starts nothing.
    const { calls } = run(
      ACKNOWLEDGE,
      { GH_STUB_LOGIN: 'cipansor-bot' },
      ['--stdin'],
      event({ association: 'NONE', body: '@cipansor-bot please look' })
    );
    expect(calls).not.toContain('REACT_COMMENT');
  });

  it('does not acknowledge an @openhands mention', () => {
    // `@openhands` wakes the OpenHands GitHub App, not the fleet; the fleet's
    // summon is `@cipansor-bot`, so an `@openhands` comment is not acknowledged.
    const { calls } = run(
      ACKNOWLEDGE,
      { GH_STUB_LOGIN: 'cipansor-bot' },
      ['--stdin'],
      event({ association: 'OWNER', body: '@openhands please look' })
    );
    expect(calls).not.toContain('REACT_COMMENT');
  });

  it('acknowledges a maintainer answering a `question` issue', () => {
    // Diskusi fires on a maintainer's reply, so it must be acknowledged.
    const { calls } = run(
      ACKNOWLEDGE,
      { GH_STUB_LOGIN: 'cipansor-bot' },
      ['--stdin'],
      event({ association: 'OWNER', labels: ['question'] })
    );
    expect(calls).toContain('REACT_COMMENT');
  });

  it('does not acknowledge an outsider on a `question` issue', () => {
    const { calls } = run(
      ACKNOWLEDGE,
      { GH_STUB_LOGIN: 'cipansor-bot' },
      ['--stdin'],
      event({ association: 'NONE', labels: ['question'] })
    );
    expect(calls).not.toContain('REACT_COMMENT');
  });

  it("never acknowledges the bot's own comment, by author", () => {
    // The guard is the author, not a footer: the bot's comment carries no
    // AI-disclosure footer any more, and it is still not acknowledged.
    const { calls } = run(
      ACKNOWLEDGE,
      { GH_STUB_LOGIN: 'cipansor-bot' },
      ['--stdin'],
      event({
        association: 'COLLABORATOR',
        labels: ['question'],
        login: 'cipansor-bot',
        body: 'Triase selesai.',
      })
    );
    expect(calls).not.toContain('REACT_COMMENT');
  });

  it('does not acknowledge an ordinary comment', () => {
    const { calls } = run(
      ACKNOWLEDGE,
      { GH_STUB_LOGIN: 'cipansor-bot' },
      ['--stdin'],
      event({ association: 'OWNER', labels: ['bug'] })
    );
    expect(calls).not.toContain('REACT_COMMENT');
  });

  it('does not acknowledge a comment authored by a bot account', () => {
    // The cloud filter that wakes the comment-triggered automations rejects a
    // `Bot` author, so reacting here would show 👀 on a comment the fleet never
    // answers — the fleet's own comment-triggered loop (#680) and this guard
    // must agree on the author.
    const { calls, out } = run(
      ACKNOWLEDGE,
      { GH_STUB_LOGIN: 'cipansor-bot' },
      ['--stdin'],
      event({
        association: 'OWNER',
        body: '@cipansor-bot please look',
        login: 'some-app[bot]',
        type: 'Bot',
      })
    );
    expect(calls).not.toContain('REACT_COMMENT');
    expect(out).toContain('bot account');
  });
});

describe('issue-triage-bridge.sh --recover-ready', () => {
  const signal = (body: string, nonfleet = '') => {
    const line1 = JSON.stringify({ body });
    const line2 = nonfleet
      ? JSON.stringify([{ login: 'reporter', updated: '2026-01-01T00:00:00Z', body: nonfleet }])
      : '[]';
    return createHash('sha256').update(`${line1}\n${line2}\n`).digest('hex').slice(0, 16);
  };

  it('recovers a deferred label dispatch on a ready issue, which the sweep skips', () => {
    // R348: `on_label` defers on an issue that is (or becomes) `ready`; the sweep
    // searches `-label:ready`, so a pending checkpoint there is never retried.
    // The recovery pass acts on it.
    const { calls, out, kv } = runBridge(
      {
        KV_SEED: {
          'triage-sweep-818': {
            signal: signal('edited'),
            run: 'pending',
            extra: { pending: 'label' },
          },
        },
        GH_STUB_STATE_LABELS: 'open bug ready priority:high',
        GH_STUB_BODY: 'edited',
      },
      ['--recover-ready']
    );
    expect(calls).toContain('DISPATCH');
    expect(kv['triage-sweep-818']).toEqual({
      signal: signal('edited'),
      run: 'run-1',
      run_kind: 'label',
      run_at: expect.any(Number),
    });
    expect(out).toContain('recovered on ready issues');
  });

  it('finalises a deferred *activity* dispatch on a ready issue instead of re-dispatching', () => {
    // #1194 → #1191: a `pending` checkpoint on a ready issue made the recovery
    // pass dispatch a payload-less run, which then mis-targeted another issue.
    // A pending activity dispatch is moot once the issue is `ready`; only a
    // pending *label* dispatch is still recovered (next test).
    const { calls, out, kv } = runBridge(
      {
        KV_SEED: {
          'triage-sweep-818': {
            signal: signal('edited'),
            run: 'pending',
            extra: { pending: 'activity' },
          },
        },
        GH_STUB_STATE_LABELS: 'open bug ready priority:high',
        GH_STUB_BODY: 'edited',
      },
      ['--recover-ready']
    );
    expect(calls).not.toContain('DISPATCH');
    expect(out).toContain('deferred activity dispatch is moot');
    expect(kv['triage-sweep-818']).toEqual({ signal: signal('edited'), run: '' });
  });

  it('still recovers a deferred *label* dispatch on a ready issue', () => {
    // A label response is not a triage episode: the labeler may have deferred
    // while the pool was full, and `ready` does not answer it. Only `activity`
    // deferrals are moot.
    const { calls, kv } = runBridge(
      {
        KV_SEED: {
          'triage-sweep-818': {
            signal: signal('edited'),
            run: 'pending',
            extra: { pending: 'label' },
          },
        },
        GH_STUB_STATE_LABELS: 'open bug ready priority:high',
        GH_STUB_BODY: 'edited',
      },
      ['--recover-ready']
    );
    expect(calls).toContain('DISPATCH');
    expect(kv['triage-sweep-818']).toEqual({
      signal: signal('edited'),
      run: 'run-1',
      run_kind: 'label',
      run_at: expect.any(Number),
    });
  });

  it('recovers a pending checkpoint even when its issue is outside the search window', () => {
    // R475: the recovery must find a checkpoint by listing the store, not a
    // `ready`-issue search bounded by update time — else an old pending
    // checkpoint is forgotten once newer `ready` issues fill the page window.
    const { calls, out } = runBridge(
      {
        KV_SEED: { 'triage-sweep-99': { signal: signal('old'), run: 'pending' } },
        GH_STUB_STATE_LABELS: 'open bug ready',
        GH_STUB_BODY: 'old',
      },
      ['--recover-ready']
    );
    expect(calls).toContain('DISPATCH');
    expect(out).toContain('recovered on ready issues');
  });

  it('retries a failed recovery run on a ready issue, which the sweep skips', () => {
    // R474: a recovered dispatch turns the checkpoint from `pending` into a run
    // id; if that run fails, only the recovery pass can retry it (the sweep
    // skips `ready`).
    const { calls, kv } = runBridge(
      {
        KV_SEED: { 'triage-sweep-818': { signal: signal('edited'), run: 'r1' } },
        GH_STUB_STATE_LABELS: 'open bug ready',
        GH_STUB_BODY: 'edited',
        CURL_STUB_RUNS: '{"runs":[{"id":"r1","status":"FAILED"}]}',
      },
      ['--recover-ready']
    );
    expect(calls).toContain('RUNS');
    expect(calls).toContain('DISPATCH');
    // The re-dispatch records attempt 1, in the same write as the new run id.
    expect(kv['triage-sweep-818']).toEqual({
      signal: signal('edited'),
      run: 'run-1',
      run_at: expect.any(Number),
      attempt: 1,
    });
  });

  it('finalises a completed recovery run on a ready issue without re-dispatching', () => {
    const { calls, kv } = runBridge(
      {
        KV_SEED: { 'triage-sweep-818': { signal: signal('edited'), run: 'r1' } },
        GH_STUB_STATE_LABELS: 'open bug ready',
        GH_STUB_BODY: 'edited',
        CURL_STUB_RUNS: '{"runs":[{"id":"r1","status":"COMPLETED"}]}',
      },
      ['--recover-ready']
    );
    expect(calls).toContain('RUNS');
    expect(calls).not.toContain('DISPATCH');
    expect(kv['triage-sweep-818']).toEqual({ signal: signal('edited'), run: '' });
  });

  it('does not re-triage a ready issue already finalised when a comment changes it', () => {
    // R496: a new comment on a `ready` issue changes the signal; the checkpoint
    // is final, so the recovery must not dispatch again.
    const { calls } = runBridge(
      {
        KV_SEED: { 'triage-sweep-818': { signal: signal('A'), run: '' } },
        GH_STUB_STATE_LABELS: 'open bug ready',
        GH_STUB_BODY: 'B',
      },
      ['--recover-ready']
    );
    expect(calls).not.toContain('DISPATCH');
  });

  it('drops the checkpoint of a closed issue instead of dispatching it', () => {
    // A checkpoint outlives the issue: if the issue closed, the recovery must
    // clear it rather than dispatch a triage run for a closed issue.
    const { calls, kv } = runBridge(
      {
        KV_SEED: { 'triage-sweep-818': { signal: signal('edited'), run: 'pending' } },
        GH_STUB_STATE_LABELS: 'closed bug',
      },
      ['--recover-ready']
    );
    expect(calls).not.toContain('DISPATCH');
    expect(kv['triage-sweep-818']).toBeUndefined();
  });

  it('fails the recovery step when a dispatch is rejected, so it is visible', () => {
    // R481: a rejected dispatch must not leave the workflow green; the exit
    // status (not only the message) proves it.
    const { calls, out, status, kv } = runBridge(
      {
        KV_SEED: { 'triage-sweep-818': { signal: signal('edited'), run: 'pending' } },
        GH_STUB_STATE_LABELS: 'open bug ready',
        GH_STUB_BODY: 'edited',
        CURL_STUB_DISPATCH_FAIL: '1',
      },
      ['--recover-ready']
    );
    expect(calls).toContain('DISPATCH');
    expect(out).toContain('recovery dispatch(es) failed');
    expect(status).not.toBe(0);
    // The target written before the POST is removed when the POST is rejected,
    // so a later run does not read a stale target.
    expect(kv['triage-target-818']).toBeUndefined();
  });

  it('leaves a ready issue with no checkpoint untouched in the recovery pass', () => {
    const { calls } = runBridge({ GH_STUB_STATE_LABELS: 'open bug ready' }, ['--recover-ready']);
    expect(calls).not.toContain('DISPATCH');
  });

  it('recovers a deferred type conflict on a ready issue, which the sweep skips', () => {
    // #838 follow-up: `--type-conflict` defers while the pool is full and writes
    // the same `pending` sweep checkpoint; if the issue is `ready` the ordinary
    // sweep skips it, so the recovery pass must pick it up or the conflict is lost
    // and the wrong type survives. Round-trip: defer, then recover.
    const deferred = runBridge(
      {
        GH_STUB_LABELS_LIST: 'enhancement',
        GH_STUB_STATE_LABELS: 'open enhancement ready',
        CURL_STUB_RUNS: '{"runs":[{"status":"RUNNING"}]}',
        MAX_INFLIGHT: '1',
      },
      ['--type-conflict', '818', 'bug']
    );
    expect(deferred.kv['triage-sweep-818']).toMatchObject({ extra: { conflict: 'pending' } });

    const recovered = runBridge(
      {
        KV_SEED: { 'triage-sweep-818': deferred.kv['triage-sweep-818'] },
        GH_STUB_STATE_LABELS: 'open enhancement ready',
        GH_STUB_BODY: 'triaged',
      },
      ['--recover-ready']
    );
    expect(recovered.calls).toContain('DISPATCH');
  });
});

describe('basmalah.sh', () => {
  const ARABIC = 'بِسْمِ اللَّهِ الرَّحْمَنِ الرَّحِيمِ';

  it('prepends the basmalah when the description does not open with it', () => {
    const ev = JSON.stringify({ action: 'opened', issue: { number: 7 } });
    const { calls } = run(BASMALAH, { GH_STUB_BODY: 'A plain report' }, ['--stdin'], ev);
    expect(calls).toContain('PATCH');
  });

  it('is idempotent when the description already opens with the basmalah', () => {
    const ev = JSON.stringify({ action: 'opened', issue: { number: 7 } });
    const { calls } = run(
      BASMALAH,
      { GH_STUB_BODY: `${ARABIC}\n\nA plain report` },
      ['--stdin'],
      ev
    );
    expect(calls).not.toContain('PATCH');
  });

  it('does not stack a second basmalah below the PR template’s leading comment', () => {
    // The pull-request template opens with a multi-line `<!-- … -->` note, so the
    // basmalah is the first line *after* it. A check that only looked at the first
    // non-blank line saw the comment, thought there was no basmalah, and prepended
    // a second copy on every templated PR (review gate, PR #817).
    const ev = JSON.stringify({ action: 'opened', pull_request: { number: 7 } });
    const body = `<!-- Biarkan PR ini draft sampai siap ditinjau. -->

${ARABIC}

## Mengapa`;
    const { calls } = run(BASMALAH, { GH_STUB_BODY: body }, ['--stdin'], ev);
    expect(calls).not.toContain('PATCH');
  });

  it('still prepends when a leading comment is present but no basmalah follows', () => {
    const ev = JSON.stringify({ action: 'opened', issue: { number: 7 } });
    const body = `<!-- a note -->\n\n## Ringkasan\nsomething`;
    const { calls } = run(BASMALAH, { GH_STUB_BODY: body }, ['--stdin'], ev);
    expect(calls).toContain('PATCH');
  });

  it('does nothing on a non-open event', () => {
    const ev = JSON.stringify({ action: 'labeled', issue: { number: 7 } });
    const { calls } = run(BASMALAH, { GH_STUB_BODY: 'x' }, ['--stdin'], ev);
    expect(calls).not.toContain('PATCH');
  });

  it('reads the number from a pull_request_target payload too', () => {
    const ev = JSON.stringify({ action: 'opened', pull_request: { number: 7 } });
    const { calls } = run(BASMALAH, { GH_STUB_BODY: 'A plain description' }, ['--stdin'], ev);
    expect(calls).toContain('/issues/7');
    expect(calls).toContain('PATCH');
  });

  it('prepends to the fresh body when a summary landed mid-run', () => {
    // A `<!-- sdlc:… -->` summary written between the first read and the PATCH
    // must survive: the basmalah goes onto the fresh body, not the stale one.
    const ev = JSON.stringify({ action: 'opened', issue: { number: 7 } });
    const { calls } = run(
      BASMALAH,
      {
        GH_STUB_BODY: 'A plain report',
        GH_STUB_BODY2: 'A plain report\n\n<!-- sdlc:triase -->\nsummary',
      },
      ['--stdin'],
      ev
    );
    expect(calls).toContain('PATCH');
    // The PATCH body is the fresh one (its summary is included).
    expect(calls).toContain('sdlc:triase');
  });

  it('does nothing when the fresh read already opens with the basmalah', () => {
    const ev = JSON.stringify({ action: 'opened', issue: { number: 7 } });
    const { calls } = run(
      BASMALAH,
      { GH_STUB_BODY: 'A plain report', GH_STUB_BODY2: `${ARABIC}\n\nA plain report` },
      ['--stdin'],
      ev
    );
    expect(calls).not.toContain('PATCH');
  });
});

describe('fleet contracts', () => {
  const hasPy = spawnSync('python3', ['--version']).status === 0;
  const py = (code: string) =>
    spawnSync(
      'python3',
      [
        '-c',
        [
          'import importlib.util, json, sys',
          'spec = importlib.util.spec_from_file_location("d", sys.argv[1])',
          'm = importlib.util.module_from_spec(spec)',
          'spec.loader.exec_module(m)',
          code,
        ].join('\n'),
        DEPLOY,
      ],
      { encoding: 'utf8' }
    );
  const read = (p: string) => readFileSync(p, 'utf8');

  it('gets the basmalah into every main description, by template or workflow', () => {
    const arabic = 'بِسْمِ اللَّهِ الرَّحْمَنِ الرَّحِيمِ';
    // The PR template carries it into the body: it sits in the preamble, before
    // the first `## ` section (the template opens with an HTML comment, which
    // renders as nothing).
    const pr = read(join(REPO_ROOT, '.github', 'pull_request_template.md'));
    const at = pr.indexOf(arabic);
    expect(at, 'basmalah present in the PR template').toBeGreaterThanOrEqual(0);
    expect(at, 'basmalah in the preamble, before the first section').toBeLessThan(
      pr.indexOf('\n## ')
    );

    // An issue form cannot carry it: a form's `markdown` block is preview only,
    // so the line never lands in the body — the `Basmalah` workflow is what puts
    // it there. The form only *shows* it, so the guard is that the workflow
    // covers an issue opening, not that the form carries the line.
    const wf = read(join(WORKFLOWS, 'basmalah.yml'));
    expect(wf).toMatch(/issues:[\s\S]*types:[\s\S]*opened/);
    for (const file of [
      'bug_report.yml',
      'enhancement.yml',
      'documentation.yml',
      'refactor.yml',
      'chore.yml',
      'security.yml',
    ]) {
      const form = read(join(REPO_ROOT, '.github', 'ISSUE_TEMPLATE', file));
      expect(form, `${file} shows the basmalah as a form prompt`).toContain(arabic);
      // It must sit in a `type: markdown` block (a preview), never in a field
      // that would land in the body — otherwise "carried" would be false.
      const before = form.slice(0, form.indexOf(arabic));
      const lastType = [...before.matchAll(/type:\s*(\S+)/g)].pop();
      expect(lastType?.[1], `${file} basmalah block type`).toBe('markdown');
    }
  });

  it('uses only element types GitHub accepts in an issue form', () => {
    // GitHub's form schema allows exactly these; an unknown `type` makes GitHub
    // refuse the whole form, not hide the field — the bug path would vanish
    // silently. Pinned so a typo or an invented element (`upload2`, `file`, …)
    // fails here instead of in the New-issue picker. Source:
    // docs.github.com "Syntax for GitHub's form schema" (`type` key).
    const ALLOWED = new Set(['markdown', 'textarea', 'input', 'dropdown', 'checkboxes', 'upload']);
    for (const file of [
      'bug_report.yml',
      'enhancement.yml',
      'documentation.yml',
      'refactor.yml',
      'chore.yml',
      'security.yml',
      'config.yml',
    ]) {
      const form = read(join(REPO_ROOT, '.github', 'ISSUE_TEMPLATE', file));
      for (const m of form.matchAll(/^\s*-?\s*type:\s*(\S+)/gm)) {
        expect(ALLOWED.has(m[1]), `${file}: unsupported form element type "${m[1]}"`).toBe(true);
      }
    }
  });

  it('publishes the fleet archive only with the API key and a non-dry run', () => {
    const wf = read(join(WORKFLOWS, 'fleet-source-bootstrap.yml'));
    expect(wf).toContain('id: api_key');
    expect(wf).toContain('echo "present=false" >> "$GITHUB_OUTPUT"');
    expect(wf).toContain('echo "present=true" >> "$GITHUB_OUTPUT"');
    const stepStart = wf.indexOf('      - name: Push the archive');
    expect(stepStart).toBeGreaterThan(-1);
    const nextStep = wf.indexOf('\n      - name:', stepStart + 1);
    const push = wf.slice(stepStart, nextStep === -1 ? undefined : nextStep);
    const condition = push.match(/^\s*if:\s*(.+)$/m)?.[1].trim();
    expect(condition).toBe("steps.api_key.outputs.present == 'true' && inputs.dry_run == false");
    if (!condition) return;
    const gate = new Function(
      'present',
      'dryRun',
      `return ${condition
        .replace('steps.api_key.outputs.present', 'present')
        .replace('inputs.dry_run', 'dryRun')};`
    );
    const table: Array<[string, boolean, boolean]> = [
      ['true', false, true],
      ['true', true, false],
      ['false', false, false],
      ['false', true, false],
    ];
    for (const [present, dryRun, expected] of table) {
      expect(gate(present, dryRun)).toBe(expected);
    }
  });

  it('wires the label guard, acknowledgement and basmalah into workflows', () => {
    expect(read(join(WORKFLOWS, 'label-guard.yml'))).toContain('label-guard.sh');
    expect(read(join(WORKFLOWS, 'acknowledge.yml'))).toContain('acknowledge.sh');
    expect(read(join(WORKFLOWS, 'basmalah.yml'))).toContain('basmalah.sh');
  });

  it('posts the fleet automations as cipansor-bot, not github-actions[bot]', () => {
    // Every automation that comments on, labels, closes or edits an issue or PR
    // must act as `cipansor-bot`. The `github-actions[bot]` identity is anonymous
    // and its writes are easy to mistake for the platform's; the fleet's account
    // owns them. The deterministic suites that *verify* rather than talk
    // (`issue-label-sync` publishes a check run, `ci`/`deploy` only read state)
    // keep the Actions token: a PAT in a fork-triggered `pull_request` event is
    // not injectable, and a check run is not a comment. `e2e-tests.yml` does
    // comment, so it prefers the bot token but must fall back for fork PRs.
    const COMMUNICATORS = [
      'acknowledge.yml',
      'basmalah.yml',
      'docs-drift.yml',
      'duplicate-detect.yml',
      'duplicate-sweep.yml',
      'issue-claim.yml',
      'issue-triage-bridge.yml',
      'label-guard.yml',
      'lifecycle-cleanup.yml',
      'main-failure-bridge.yml',
      'pr-description-checks.yml',
      'pr-lifecycle.yml',
      'stale-sweep.yml',
    ];
    for (const file of COMMUNICATORS) {
      const wf = read(join(WORKFLOWS, file));
      expect(wf, file).toContain('secrets.CIPANSOR_BOT_TOKEN || github.token');
      expect(wf, file).not.toMatch(/GH_TOKEN:\s*\$\{\{\s*github\.token\s*\}\}/);
    }
    // The secrets a `pull_request` event must not need stay on the Actions
    // token: a fork PR cannot see repository secrets.
    for (const file of ['ci.yml', 'issue-label-sync.yml']) {
      const wf = read(join(WORKFLOWS, file));
      expect(wf, file).toContain('github.token');
      expect(wf, file).not.toContain('CIPANSOR_BOT_TOKEN');
    }
    // e2e-tests.yml is the exception, and it must stay one: it runs on
    // `pull_request`, where every step executes the pull request's own
    // revision. A bot PAT in that job is a PAT the author can read and use
    // elsewhere without ever touching repository secrets (CWE-522), so the
    // comment is posted with the run-scoped Actions token and the bot
    // attribution lives in the comment body. This reverses the earlier rule
    // ("prefers the bot token"), which was wrong for a workflow that runs
    // untrusted code.
    const e2e = read(join(WORKFLOWS, 'e2e-tests.yml'));
    const start = e2e.indexOf('name: Comment PR with test results');
    const end = e2e.indexOf('e2e-cross-browser:', start);
    const commentStep = e2e.slice(start, end === -1 ? undefined : end);
    expect(commentStep).toContain('GH_TOKEN: ${{ github.token }}');
    expect(e2e).not.toContain('CIPANSOR_BOT_TOKEN');
  });

  it('has the label guard read the whole event, not a truncated one', () => {
    expect(read(join(WORKFLOWS, 'label-guard.yml'))).toContain('"$GITHUB_EVENT_PATH"');
  });

  it('keeps no AI-disclosure footer in the label-guard notice', () => {
    // The anti-loop guard is the author (`cipansor-bot`), not a footer; the
    // notice carries none.
    expect(read(LABEL_GUARD)).not.toContain(AI_FOOTER);
  });

  it('wires the triage bridge into a workflow that fires on labels, activity and a sweep', () => {
    const wf = read(join(WORKFLOWS, 'issue-triage-bridge.yml'));
    expect(wf).toContain('issue-triage-bridge.sh');
    expect(wf).toMatch(/issues:[\s\S]*types:[\s\S]*labeled/);
    expect(wf).toMatch(/issue_comment:[\s\S]*types:\s*\[created\]/);
    expect(wf).toMatch(/schedule:/);
    expect(wf).toContain('--sweep');
  });

  it('calls the triage bridge from `label-guard.yml` so a revocation is relabelled (#838)', () => {
    // The guard removes a protected label and applies nothing in its place, so
    // the issue can be left with no type or no priority. It cannot trigger the
    // bridge through GitHub — the removal is made with the automatic
    // `GITHUB_TOKEN`, and GitHub starts no workflow run for an event that token
    // creates — so `label-guard.yml` invokes the bridge's `--relabel` mode in the
    // same run, gated on the guard having actually removed a label.
    const wf = read(join(WORKFLOWS, 'label-guard.yml'));
    expect(wf).toContain('issue-triage-bridge.sh --relabel');
    expect(wf).toMatch(/steps\.guard\.outputs\.revoked == '1'/);
    expect(wf).toContain('OPENHANDS_API_KEY');
  });

  it('calls the triage bridge on a type conflict so the triage owner reconciles it (#838)', () => {
    // A person who removes the bot's type while holding another type is changing
    // the type; the guard declines the restore (two types break the sync) and
    // signals `type_conflict=1`, and the workflow dispatches the triage owner —
    // the taxonomy's owner — to revoke the wrong type.
    const wf = read(join(WORKFLOWS, 'label-guard.yml'));
    expect(wf).toContain('issue-triage-bridge.sh --type-conflict');
    expect(wf).toMatch(/steps\.guard\.outputs\.type_conflict == '1'/);
  });

  it('triggers the label guard on `unlabeled` too, so a human removal is restored', () => {
    // The restore half of the policy: a label the bot applied and a person
    // removed is put back. The workflow must fire on `unlabeled` for both event
    // kinds, and the `--relabel` step stays gated on the guard having actually
    // revoked something (a restore writes no `revoked=1`).
    const wf = read(join(WORKFLOWS, 'label-guard.yml'));
    const onBlock = wf.slice(wf.indexOf('\non:'), wf.indexOf('\npermissions:'));
    expect(onBlock).toMatch(/issues:[\s\S]*types:\s*\[labeled, unlabeled\]/);
    expect(onBlock).toMatch(/pull_request_target:[\s\S]*types:\s*\[labeled, unlabeled\]/);
    // The gate is unchanged: `--relabel` runs only for a revocation, not a restore.
    expect(wf).toMatch(/steps\.guard\.outputs\.revoked == '1'/);
  });

  it('keeps the triage bridge from writing any comment, checkpointing in the KV store', () => {
    // An HTML-only marker comment renders as an *empty* comment: it notifies
    // every subscriber and leaves an unreadable husk (2026-11-11: 153 of them,
    // 81 sweep + 72 state). The bridge must not create or edit a comment on any
    // path — it checkpoints in the automation KV store instead, the one
    // the automation KV store already uses. A future edit that reintroduces a
    // comment write fails here.
    const sh = read(BRIDGE);
    expect(sh).toContain('/kv/');
    expect(sh).toContain('triage-sweep-');
    // No comment POST/PATCH: the only `/comments` writes left are DELETEs, which
    // remove a legacy marker comment after adopting it.
    expect(sh).not.toMatch(/issues\/[^\s"']*\/comments"?\s+-X\s+(POST|PATCH)/);
    expect(sh).not.toMatch(/comments\?per_page=100"\s+-X\s+(POST|PATCH)/);
    expect(sh).toContain('-X DELETE');
    // The cleanup of the 153 legacy marker comments must stay reachable, or the
    // empty comments already on the issues would never be removed.
    expect(read(join(WORKFLOWS, 'issue-triage-bridge.yml'))).toContain('--purge-markers');
  });

  it('keeps the triage bridge issues-only and fires on the edited event (#1084)', () => {
    // The bridge answers issue activity, never a pull request. It now hooks
    // `issues.edited` and `issue_comment.created` (#1084): before, a maintainer's
    // reply waited behind the hourly sweep's ~40-candidate queue. A PR
    // description edit is still excluded: the review gate already reads the
    // description, the linked issue, the diff and every comment, and the fleet's
    // own body PATCHes (`basmalah`, `issue-label-sync`) post as
    // `github-actions[bot]`, which the script's anti-loop guard ignores.
    const wf = read(join(WORKFLOWS, 'issue-triage-bridge.yml'));
    const onBlock = wf.slice(wf.indexOf('\non:'), wf.indexOf('\njobs:'));
    expect(onBlock).toContain('labeled');
    expect(onBlock).toContain('edited');
    expect(onBlock).toContain('issue_comment');
    expect(onBlock).not.toContain('pull_request');
    // The edited event must be routed to the script's own guard, not to a raw
    // dispatch: `--edited` reads the sender and the lifecycle labels.
    expect(wf).toContain('issue-triage-bridge.sh --edited');
    expect(wf).toContain('issue-triage-bridge.sh --comment');
  });

  it('states in docs/SDLC-FLOW.md that a PR description edit is not auto-answered', () => {
    const flow = read(join(REPO_ROOT, 'docs', 'SDLC-FLOW.md'));
    expect(flow).toMatch(/deskripsi PR/);
    expect(flow).toMatch(/tidak ditanggapi otomatis|tidak ada pemicu/);
  });

  it('states the evidence-backed priority rubric in docs/LABELS.md', () => {
    const labels = read(join(REPO_ROOT, 'docs', 'LABELS.md'));
    expect(labels).toContain('priority:critical');
    expect(labels).toContain('layanan mati total');
    expect(labels).toContain('kehilangan/korupsi data');
    expect(labels).toContain('UU PDP');
    expect(labels).toContain('at most `medium`');
    expect(labels).toContain('Never inflate `critical`');
  });

  it('states the comment-first rule for issues in docs/SDLC-FLOW.md', () => {
    const flow = read(join(REPO_ROOT, 'docs', 'SDLC-FLOW.md'));
    expect(flow).toContain('komentar');
    expect(flow).toMatch(/komentar dulu|Komentar dulu/);
    expect(flow).toContain('`ready`');
  });

  it('gives the triage owner a runner-claimed target and an anti-loop label gate', () => {
    // #1199: `POST /dispatch` has no request body, but the agent sandbox does
    // not inherit `OPENHANDS_API_KEY`, so it cannot read the KV mailbox. The
    // bridge records the target, the runner claims it atomically, and the
    // runner injects `## Dispatch Target`; the agent must fail closed otherwise.
    const script = read(join(REPO_ROOT, 'scripts', 'deploy-sdlc-agents.py'));
    const start = script.indexOf('"SDLC 15"');
    const end = script.indexOf('"SDLC 14"', start);
    const prompt = script.slice(start, end);
    expect(prompt).toContain('SASARAN (WAJIB — TARGET EKSPLISIT)');
    expect(prompt).toContain('## Dispatch Target');
    expect(prompt).toContain('tak ada target dispatch');
    expect(prompt).toContain('SEBELUM MENULIS');
    expect(prompt).toContain('dispatch_id');
    expect(prompt).toContain('ANTI-LOOP LABEL');
    expect(prompt).toContain('triage-gate-');
    expect(prompt).toContain('klaim dilakukan proses runner');
    expect(prompt).not.toContain('-f page=2');
    expect(prompt).not.toContain('TIDAK mewarisi `$AUTOMATION_*`');
    // The runner patch is code in the deploy script, not a live tarball edit.
    expect(script).toContain('TARGET_MODULE_NAME');
    expect(script).toContain('patch_runner_main');
    expect(script).toContain('release_dispatch_target');
  });

  it.skipIf(!hasPy)('patches the triage runner with an idempotent target claim', () => {
    // #1199: the runner holds the API key and must claim the KV target before
    // the prompt. The patch is code in the deploy script, tested against a
    // fixture tarball, so a PR never uploads or deploys a tarball live.
    const r = py(`
import io, tarfile
main = b"""from finish_tool_hook import finish_tool_required_hook_config
def _build_prompt():
    prompt = "PROMPT"
    return prompt


def _build_title():
    return None

def main():
    try:
        conversation = object()
        conversation.close()
    finally:
        pass
"""
raw = io.BytesIO()
with tarfile.open(fileobj=raw, mode="w:gz") as t:
    for name, data in (("main.py", main), ("prompt.txt", b"PROMPT")):
        info = tarfile.TarInfo(name)
        info.size = len(data)
        t.addfile(info, io.BytesIO(data))
blob = raw.getvalue()
m.req = lambda method, path, data=None, raw=False: blob if raw else {}
out = m.patch_tarball("aid-1", "PROMPT", target_claim=True)
with tarfile.open(fileobj=io.BytesIO(out), mode="r:gz") as t:
    names = t.getnames()
    main_out = t.extractfile("main.py").read().decode()
    module_out = t.extractfile("dispatch_target.py").read().decode()
assert names.count("main.py") == 1
assert names.count("dispatch_target.py") == 1
assert "from dispatch_target import" in main_out
assert "claim_dispatch_target(wait_seconds=30)" in main_out
assert "release_dispatch_target()" in main_out
assert main_out.index("claim_dispatch_target") < main_out.index("return prompt")
assert main_out.rindex("release_dispatch_target()") > main_out.index("conversation.close")
assert main_out.count(m.TARGET_MAIN_MARKER) == 1
assert "AUTOMATION_ID = \\"aid-1\\"" in module_out
assert m.TARGET_AID_PLACEHOLDER not in module_out
patched = m.patch_runner_main(main, "aid-1")
assert m.patch_runner_main(patched, "aid-1") == patched
legacy = patched.replace(m.TARGET_BUILD_BLOCK.encode(), m.TARGET_BUILD_BLOCK_LEGACY.encode())
assert legacy != patched
assert m.patch_runner_main(legacy, "aid-1") == patched
members = {"main.py": patched, "dispatch_target.py": module_out.encode()}
m.tarball_members = lambda aid: members
assert m.tarball_has_target_patch("aid-1")
members["dispatch_target.py"] = b"stale helper"
assert not m.tarball_has_target_patch("aid-1")
import tempfile, types
with tempfile.TemporaryDirectory() as d:
    open(d + "/prompt.txt", "w").write("PROMPT")
    sys.modules["finish_tool_hook"] = types.SimpleNamespace(finish_tool_required_hook_config=lambda *a, **k: {})
    sys.modules["dispatch_target"] = types.SimpleNamespace(
        claim_dispatch_target=lambda **kw: {"issue": 7},
        render_dispatch_target=lambda t: "TARGET:#7",
        release_dispatch_target=lambda: None,
    )
    ns = {"__file__": d + "/main.py", "__name__": "runner_fixture"}
    exec(compile(patched, d + "/main.py", "exec"), ns)
    assert "TARGET:#7" in ns["_build_prompt"]()
`);
    expect(`${r.stdout}${r.stderr}`).toBe('');
    expect(r.status).toBe(0);
  });

  it.skipIf(!hasPy)('claims one target atomically and fails closed without one', () => {
    const module = join(REPO_ROOT, 'scripts', 'automation_dispatch_target.py');
    const r = spawnSync(
      'python3',
      [
        '-c',
        [
          'import importlib.util, os, sys',
          'os.environ["OPENHANDS_API_KEY"] = "k"',
          'spec = importlib.util.spec_from_file_location("dt", sys.argv[1])',
          'dt = importlib.util.module_from_spec(spec)',
          'spec.loader.exec_module(dt)',
          'store = {',
          '    "triage-target-7": ({"issue": 7, "reason": "comment", "dispatch_id": "d1", "at": 1000}, 1),',
          '    "triage-run-r": ({"target_key": "triage-target-7", "issue": 7, "dispatch_id": "d1", "at": 1000}, 1),',
          '}',
          'def fake(method, path, *, api_key, api_url=None, payload=None):',
          '    if method == "GET" and path.startswith("/kv?"):',
          '        return 200, {"keys": list(store)}',
          '    if method == "GET":',
          '        key = path.split("/kv/", 1)[1].split("?", 1)[0]',
          '        if key not in store:',
          '            return 404, {"detail": "key_not_found"}',
          '        value, version = store[key]',
          '        return 200, {"value": value, "version": version}',
          '    if method == "PUT":',
          '        key = path.split("/kv/", 1)[1].split("?", 1)[0]',
          '        version = store[key][1] if key in store else 0',
          '        store[key] = (payload, version + 1)',
          '        return 200, {}',
          '    if method == "DELETE":',
          '        key = path.split("/kv/", 1)[1].split("?", 1)[0]',
          '        store.pop(key, None)',
          '        return 200, {}',
          '    raise AssertionError((method, path))',
          'old_urlopen = dt.urllib.request.urlopen',
          'dt.urllib.request.urlopen = lambda *a, **k: (_ for _ in ()).throw(TimeoutError("slow"))',
          'try:',
          '    dt._request("GET", "/kv/x", api_key="k")',
          'except dt.TargetClaimError:',
          '    pass',
          'else:',
          '    assert False',
          'dt.urllib.request.urlopen = old_urlopen',
          'real_request = dt._request',
          'dt._request = fake',
          'dt._CLAIM = None',
          'claimed = dt.claim_dispatch_target(event_payload={}, api_key="k", automation_id="a", run_id="r", now=1000)',
          'assert claimed["issue"] == 7',
          'assert claimed["dispatch_id"] == "d1"',
          'assert len(store["triage-target-7"][0]["claimed_by"]) == 16',
          'dt._CLAIM = None',
          'try:',
          '    dt.claim_dispatch_target(event_payload={}, api_key="k", automation_id="a", run_id="r", now=1000)',
          'except dt.TargetClaimError:',
          '    pass',
          'else:',
          '    raise AssertionError("a second claim at the same time must fail")',
          'assert dt.claim_dispatch_target(event_payload={"event": {"issue": {"number": 5}}}, api_key="k", automation_id="a", now=1000) is None',
          'dt._CLAIM = None',
          'store.clear()',
          'try:',
          '    dt.claim_dispatch_target(event_payload={}, api_key="k", automation_id="a", run_id="r", now=1000)',
          'except dt.TargetClaimError:',
          '    pass',
          'else:',
          '    raise AssertionError("no mapping must fail closed")',
          'store["triage-target-9"] = ({"issue": 9, "reason": "sweep", "dispatch_id": "d9", "at": 1000}, 1)',
          'store["triage-run-r9"] = ({"target_key": "triage-target-9", "issue": 9, "dispatch_id": "d9", "at": 1000}, 1)',
          'def conflict(method, path, *, api_key, api_url=None, payload=None):',
          '    if method == "PUT":',
          '        return 409, {"detail": "version_conflict"}',
          '    return fake(method, path, api_key=api_key, api_url=api_url, payload=payload)',
          'dt._request = conflict',
          'dt._CLAIM = None',
          'try:',
          '    dt.claim_dispatch_target(event_payload={}, api_key="k", automation_id="a", run_id="r9", now=1000)',
          'except dt.TargetClaimError:',
          '    pass',
          'else:',
          '    raise AssertionError("a 409 claim must fail closed")',
          'store.pop("triage-target-9", None)',
          'store.pop("triage-run-r9", None)',
          'store["triage-target-10"] = ({"issue": 10, "reason": "sweep", "dispatch_id": "d10", "at": 2000, "claimed_by": "old", "claimed_at": 2000}, 2)',
          'store["triage-run-r10"] = ({"target_key": "triage-target-10", "issue": 10, "dispatch_id": "d10", "at": 2000}, 1)',
          'dt._request = fake',
          'dt._CLAIM = None',
          'reclaimed = dt.claim_dispatch_target(event_payload={}, api_key="k", automation_id="a", run_id="r10", now=4000)',
          'assert reclaimed["issue"] == 10',
          'dt.release_dispatch_target()',
          // A newer dispatch overwrites the same per-issue key while the old run
          // releases: release must not touch that newer generation.
          'store["triage-target-12"] = ({"issue": 12, "reason": "sweep", "dispatch_id": "d12", "at": 4000}, 1)',
          'store["triage-run-r12"] = ({"target_key": "triage-target-12", "issue": 12, "dispatch_id": "d12", "at": 4000}, 1)',
          'dt._CLAIM = None',
          'dt.claim_dispatch_target(event_payload={}, api_key="k", automation_id="a", run_id="r12", now=4000)',
          'store["triage-target-12"] = ({"issue": 12, "reason": "sweep", "dispatch_id": "d12-new", "at": 4001}, 3)',
          'dt.release_dispatch_target()',
          'assert store["triage-target-12"][0]["dispatch_id"] == "d12-new"',
          // Another runner claims between the mapping read and the target read:
          // claim must fail, not overwrite the active claim.
          'store["triage-target-11"] = ({"issue": 11, "reason": "sweep", "dispatch_id": "d11", "at": 4000}, 1)',
          'store["triage-run-r11"] = ({"target_key": "triage-target-11", "issue": 11, "dispatch_id": "d11", "at": 4000}, 1)',
          'def racing(method, path, *, api_key, api_url=None, payload=None):',
          '    result = fake(method, path, api_key=api_key, api_url=api_url, payload=payload)',
          '    if method == "GET" and path.startswith("/kv/triage-run-r11"):',
          '        store["triage-target-11"] = ({"issue": 11, "reason": "sweep", "dispatch_id": "d11", "at": 4000, "claimed_by": "other", "claimed_at": 4000}, 2)',
          '    return result',
          'dt._request = racing',
          'dt._CLAIM = None',
          'try:',
          '    dt.claim_dispatch_target(event_payload={}, api_key="k", automation_id="a", run_id="r11", now=4000)',
          'except dt.TargetClaimError:',
          '    pass',
          'else:',
          '    raise AssertionError("an active claim between reads must not be overwritten")',
          // Pagination: the new key can be beyond the first 100 entries.
          'def paged(method, path, *, api_key, api_url=None, payload=None):',
          '    if method == "GET" and path.startswith("/kv?"):',
          '        offset = int(path.split("offset=", 1)[1].split("&", 1)[0])',
          '        keys = [f"triage-target-old-{i}" for i in range(100)] + ["triage-target-101"]',
          '        return 200, {"keys": keys[offset:offset + 100], "total": 101}',
          '    return fake(method, path, api_key=api_key, api_url=api_url, payload=payload)',
          'dt._request = paged',
          'assert "triage-target-101" in dt._target_keys("k", "a", None)',
          'dt._request = fake',
          'store.pop("triage-prune-cursor", None)',
          'store["triage-target-old-99"] = ({"issue": 99, "reason": "sweep", "dispatch_id": "d99", "at": 1000}, 1)',
          'dt._prune_expired_targets("k", "a", None, 10000)',
          'assert store["triage-target-old-99"][0]["expired_at"] == 10000',
          // Two dispatches are queued; each run must claim its own issue, even
          // when the other target is older.
          'store["triage-target-13"] = ({"issue": 13, "reason": "sweep", "dispatch_id": "d13", "at": 4000}, 1)',
          'store["triage-target-14"] = ({"issue": 14, "reason": "sweep", "dispatch_id": "d14", "at": 4001}, 1)',
          'store["triage-run-r13"] = ({"target_key": "triage-target-13", "issue": 13, "dispatch_id": "d13", "at": 4000}, 1)',
          'store["triage-run-r14"] = ({"target_key": "triage-target-14", "issue": 14, "dispatch_id": "d14", "at": 4001}, 1)',
          'dt._CLAIM = None',
          'own = dt.claim_dispatch_target(event_payload={}, api_key="k", automation_id="a", run_id="r14", now=4000)',
          'assert own["issue"] == 14',
          'dt.release_dispatch_target()',
          // Each generation check must stand alone: dispatch_id changes while
          // `at` stays the claim value, then `at` changes while dispatch_id
          // stays. Neither may be completed or expired.
          'base = {"key": "triage-target-7", "mapping_key": "triage-run-old", "issue": 7, "reason": "comment", "dispatch_id": "d1", "claimed_at": 1000, "claimed_run_id": "old", "claim_token": "old-token", "target_at": 4001, "target_dispatch_id": "d-new", "automation_id": "a", "api_url": None}',
          'store["triage-target-7"] = ({"issue": 7, "reason": "relabel", "dispatch_id": "d-other", "at": 4001, "claimed_by": "old-token", "claimed_at": 1000}, 2)',
          'dt._CLAIM = dict(base)',
          'dt.release_dispatch_target()',
          'assert store["triage-target-7"][0]["dispatch_id"] == "d-other"',
          'assert "completed_at" not in store["triage-target-7"][0]',
          'assert "expired_at" not in store["triage-target-7"][0]',
          'store["triage-target-7"] = ({"issue": 7, "reason": "relabel", "dispatch_id": "d-new", "at": 5001, "claimed_by": "old-token", "claimed_at": 1000}, 2)',
          'dt._CLAIM = dict(base)',
          'dt.release_dispatch_target()',
          'assert store["triage-target-7"][0]["at"] == 5001',
          'assert "completed_at" not in store["triage-target-7"][0]',
          'assert "expired_at" not in store["triage-target-7"][0]',
          // A slow/timed-out KV during release must not fail an already
          // successful triage.
          'def timeout(*args, **kwargs):',
          '    raise TimeoutError("slow store")',
          'dt._request = timeout',
          'dt._CLAIM = dict(base)',
          'dt.release_dispatch_target()',
          'assert store["triage-target-7"][0]["at"] == 5001',
          'dt._request = fake',
          // Release uses completion time: a target that crossed the age limit
          // during the conversation must be marked expired now.
          'store.clear()',
          'store["triage-target-7"] = ({"issue": 7, "reason": "comment", "dispatch_id": "d-new", "at": 4001, "claimed_by": "other-token", "claimed_at": 1000, "completed_at": 2000}, 1)',
          'store["triage-target-old"] = ({"issue": 99, "reason": "sweep", "dispatch_id": "d99", "at": 5000}, 1)',
          'late = dict(base, claimed_at=10000)',
          'real_time = dt.time.time',
          'dt.time.time = lambda: 18000',
          'dt._CLAIM = late',
          'dt.release_dispatch_target()',
          'dt.time.time = real_time',
          'assert store["triage-target-old"][0]["expired_at"] == 18000',
          // A real socket timeout must be converted and stop the scan at the
          // first target; no second target read, no 25 x 30s deadline burn.
          'store.clear()',
          'store["triage-target-a"] = ({"issue": 1, "reason": "sweep", "dispatch_id": "da", "at": 1000}, 1)',
          'store["triage-target-b"] = ({"issue": 2, "reason": "sweep", "dispatch_id": "db", "at": 1000}, 1)',
          'calls = []',
          'class Resp:',
          '    status = 200',
          '    def __init__(self, body): self.body = body',
          '    def read(self): return self.body',
          '    def __enter__(self): return self',
          '    def __exit__(self, *args): return False',
          'def fake_urlopen(request, timeout=30):',
          '    calls.append(request.full_url)',
          '    if "/kv?" in request.full_url:',
          '        return Resp(b\'{"keys": ["triage-target-a", "triage-target-b"]}\')',
          '    if "triage-prune-cursor" in request.full_url:',
          '        return Resp(b\'{"value": {}, "version": 1}\')',
          '    raise TimeoutError("slow socket")',
          'dt._request = real_request',
          'dt.urllib.request.urlopen = fake_urlopen',
          'try:',
          '    dt._prune_expired_targets("k", "a", None, 10000)',
          'except dt.TargetStoreUnavailable:',
          '    pass',
          'else:',
          '    assert False',
          'assert len([u for u in calls if "triage-target-a" in u]) == 1',
          'assert not any("triage-target-b" in u for u in calls)',
          'dt._request = fake',
          // A stable completed prefix must not starve a stale key after it:
          // the cursor makes the next bounded scan continue past the prefix.
          'store.clear()',
          'for i in range(25):',
          '    store[f"triage-target-done-{i}"] = ({"issue": i + 1, "reason": "sweep", "dispatch_id": "d", "at": 1000, "completed_at": 2000}, 1)',
          'store["triage-target-stale-26"] = ({"issue": 26, "reason": "sweep", "dispatch_id": "d26", "at": 1000}, 1)',
          'dt._prune_expired_targets("k", "a", None, 10000)',
          'assert "expired_at" not in store["triage-target-stale-26"][0]',
          'dt._prune_expired_targets("k", "a", None, 10000)',
          'assert store["triage-target-stale-26"][0]["expired_at"] == 10000',
        ].join('\n'),
        module,
      ],
      { encoding: 'utf8' }
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('[triage-target] claimed issue=#7');
    expect(r.stdout).toContain('[triage-target] released');
  });

  it('fails the verifier when the API prompt matches but the tarball prompt is stale', () => {
    // The second copy is what the runner actually reads; an API-only check
    // would call a half-updated automation converged (#1195 review).
    const r = spawnSync(
      'python3',
      [join(REPO_ROOT, 'scripts', 'verify-fleet-prompts.py'), '--self-test'],
      { encoding: 'utf8' }
    );
    expect(`${r.stdout}${r.stderr}`).toContain('OK self-test');
    expect(r.status).toBe(0);
  });

  it('removes the estimate step from the single triage owner (SDLC 15)', () => {
    // 2026-11-09 (user decision): `Estimasi usaha` (SDLC 02) was folded into
    // `Triase issue` (SDLC 15). 2026-11-11 (user decision): the estimate itself
    // is dropped — the work is done by an AI, so a size/calibration estimate is
    // noise the reader has to scroll past. The step is removed from the prompt,
    // not merely retired, so no automation asks for it again.
    const script = read(join(REPO_ROOT, 'scripts', 'deploy-sdlc-agents.py'));
    // `TAILS` is a dict (`\n}\n`), `DROPPED_STEP_TEXTS` a tuple (`\n)\n`).
    const block = (name: string) => {
      const start =
        script.indexOf(`${name} = {`) >= 0
          ? script.indexOf(`${name} = {`)
          : script.indexOf(`${name} = (`);
      expect(start, `${name} block`).toBeGreaterThan(-1);
      const dict = script.indexOf('\n}\n', start);
      const tuple = script.indexOf('\n)\n', start);
      const end = dict >= 0 && (tuple < 0 || dict < tuple) ? dict : tuple;
      return script.slice(start, end);
    };
    // The retired automation stays retired.
    expect(script).toMatch(/RETIRED\s*=\s*\{/);
    expect(script).toMatch(/"SDLC 02":/);
    expect(script).toContain('apply_retire');
    // Its old managed tail is gone: no `"SDLC 02": """PERILAKU SASARAN` entry.
    expect(script).not.toMatch(/"SDLC 02":\s*"""PERILAKU SASARAN/);
    // The estimate instruction no longer lives inside SDLC 15's tail either.
    const tails = block('TAILS');
    expect(tails).not.toMatch(/ESTIMASI USAHA/);
    expect(tails).not.toContain('JANGAN menulis komentar kedua untuk estimasi');
    expect(tails).not.toContain('- Estimasi usaha');
    expect(tails).not.toContain('sdlc:estimasi');
    expect(tails).not.toMatch(/lihat bagian di bawah/);
    // A live prompt is converged by a substitution, so the step cannot survive
    // a redeploy of an already-deployed prompt.
    const dropped = block('DROPPED_STEP_TEXTS');
    expect(dropped).toContain('triase, estimasi, kriteria');
    expect(script).toContain('for old, new in DROPPED_STEP_TEXTS');
  });

  it('folds Triase bug into the single triage owner (SDLC 01 -> SDLC 15)', () => {
    // 2026-11-09 (user decision): `Triase bug` (SDLC 01) was folded into
    // `Triase issue` (SDLC 15). Both fired on `issues.opened` and both wrote a
    // triage comment, which is the "Triase ganda" defect (#848). SDLC 01's
    // deeper criticality pass now lives in SDLC 15's tail; the bridge dispatches
    // SDLC 15 as the triage owner.
    const script = read(join(REPO_ROOT, 'scripts', 'deploy-sdlc-agents.py'));
    expect(script).toMatch(/"SDLC 01":/);
    // SDLC 01's own managed tail is gone: its instructions were merged into 15.
    expect(script).not.toMatch(/"SDLC 01":\s*"""PERILAKU SASARAN/);
    expect(script).not.toContain('Triase bug ini dengan KRITIS');
    // The merged tail carries both halves: the criticality pass (SDLC 01) and
    // the evidence-backed priority rubric (SDLC 15).
    expect(script).toContain('apa kegagalan dan penyebabnya');
    expect(script).toContain('Prioritas — beri bukti, jangan mengira-ngira');
    // The bridge dispatches SDLC 15, not the retired SDLC 01 id.
    const bridge = read(BRIDGE);
    expect(bridge).toContain('cb081b20-8159-465b-b8fa-4484d619b738');
    expect(bridge).not.toContain('d648595e-b0d9-4120-bbc4-07395cdbe6bf');
  });

  it('retires the measured mapper but keeps the documentation manager', () => {
    // 2026-11-09 (corrected same day): `Peta basis kode` (SDLC 03) produced a
    // list that the documentation skill already measures (`collect_facts.py`,
    // `check_docs.py`), so it retires to `docs-drift.yml`. `Pengelola
    // dokumentasi` (SDLC 14) is KEPT: which prose went stale, and what it should
    // become, is a judgement, not a path diff. Its one issue so far (#943) names
    // a causal chain and a consequence, not a path list.
    const script = read(join(REPO_ROOT, 'scripts', 'deploy-sdlc-agents.py'));
    // SDLC 03 retired, and its own tail is gone.
    expect(script).toMatch(/"SDLC 03":/);
    expect(script).not.toMatch(/"SDLC 03":\s*"""PERILAKU SASARAN/);
    // SDLC 14 is retired too now (2026-11-12, sandbox quota) — the `push` to main
    // trigger fired on every merge and starved triage. Its tail still exists in
    // TAILS so a re-enable rebuilds it whole, but RETIRED keeps it dark.
    const retired = script.slice(
      script.indexOf('RETIRED = {'),
      script.indexOf('\n}', script.indexOf('RETIRED = {'))
    );
    expect(retired).toMatch(/"SDLC 14":/);
    expect(script).toMatch(/"SDLC 14":\s*"""PERILAKU SASARAN/);
    expect(script).toContain('nilai apakah peta modul dan arsitektur');
    // The deterministic layer must not open a second drift issue: #782 is the
    // one parent (owner decision 2026-10-11).
    const drift = read(join(REPO_ROOT, '.github', 'scripts', 'docs-drift.sh'));
    expect(drift).not.toContain('gh issue create');
    expect(drift).toContain('docs-drift:start');
    expect(drift).toContain('gh issue edit');
  });

  it('keeps docs/SDLC-FLOW.md consistent with the folded estimate', () => {
    const flow = read(join(REPO_ROOT, 'docs', 'SDLC-FLOW.md'));
    // The stage table and the issue subgraph name one triage owner; the separate
    // `Estimasi usaha` automation is gone, and so is the estimate step itself
    // (dropped 2026-11-11 — an AI does the work).
    expect(flow).not.toContain('| Estimasi usaha ');
    expect(flow).not.toContain('C2["Estimasi usaha"]');
    expect(flow).toMatch(/Triase issue — tipe \+ keparahan \+ label/);
    // No live instruction may still ask for an estimate.
    expect(flow).not.toMatch(/kesiapan, estimasi/);
    expect(flow).not.toMatch(/duplikat, dan estimasi/);
    // `Triase bug` (SDLC 01) was folded in the same day, so "Triase ganda" is
    // now finished (#848): one owner writes one comment. The doc must say so.
    expect(flow).toMatch(/Triase ganda — SELESAI/);
    expect(flow).toMatch(/Triase satu pemilik\*\* — SELESAI/);
    expect(flow).not.toMatch(/Triase ganda — sebagian/);
  });

  it('keeps every live report source in the flow diagram’s `IN` node', () => {
    // The diagram's `IN` node is where a reader learns which reports reach
    // triage. `Pemburu bug` (SDLC 19) is retired as a *label* (`bug-hunter`,
    // 2026-11-10) but the *automation* still runs and still opens `bug` issues,
    // so it stays a source; dropping it there loses the path from that
    // automation to triage. Guard the invariant, not the one string: every
    // report-opening role the doc names must appear in `IN`, and a role named
    // `RETIRED` in the deploy script must not. `Pemburu bug` is deliberately
    // absent from `RETIRED` — the label retired, not the automation.
    const flow = read(join(REPO_ROOT, 'docs', 'SDLC-FLOW.md'));
    const inNode = flow.match(/^ {2}IN\(\["([^"]+)"\]\)/m);
    expect(inNode, 'the flow diagram has an IN node').not.toBeNull();
    const sources = inNode![1];
    for (const source of ['manusia', 'Pemburu bug', 'Pemindai standar', 'Pemindai celah uji']) {
      expect(sources, source).toContain(source);
    }
    const script = read(join(REPO_ROOT, 'scripts', 'deploy-sdlc-agents.py'));
    const retired = script.slice(
      script.indexOf('RETIRED = {'),
      script.indexOf('\n}', script.indexOf('RETIRED = {'))
    );
    expect(retired, 'Pemburu bug still runs').not.toMatch(/"SDLC 19":/);
  });

  it('releases production from a vX.Y.Z tag, and only that workflow', () => {
    // 2026-11-09 decision. `Pembuat catatan rilis` (SDLC 13) cut `-rc` tags that
    // nothing consumed; it is retired, and a human-pushed `vX.Y.Z` tag is now the
    // release. This pins the shape so a later edit cannot quietly undo it:
    //   - deploy-production is triggered by a tag push;
    //   - workflow_dispatch survives ONLY as the rollback path;
    //   - no other workflow triggers on a tag, so a tag means exactly one thing.
    const wfDir = join(REPO_ROOT, '.github', 'workflows');
    const workflows = readdirSync(wfDir).filter((f) => f.endsWith('.yml'));
    for (const f of workflows) {
      const yml = readFileSync(join(wfDir, f), 'utf8');
      // Only the `on:` block decides a trigger. `tags:` also appears under a
      // docker push step, which is not a trigger and must not be read as one.
      const onStart = yml.indexOf('\non:');
      const onBlock = onStart < 0 ? '' : yml.slice(onStart, yml.indexOf('\njobs:'));
      const triggersOnTag = /^\s+tags:/m.test(onBlock);
      if (f === 'deploy-production.yml') {
        expect(yml, f).toContain("tags: ['v*']");
        expect(yml, f).toMatch(/workflow_dispatch:/);
        // The rollback input is named as such, not as the forward release path.
        expect(yml, f).toContain('Rollback only');
      } else {
        expect(triggersOnTag, `${f} must not be triggered by a tag`).toBe(false);
      }
    }
    // The retired automation is named in the deploy script's RETIRED map, so a
    // later `DEPLOY=true` run disables it rather than re-creating it.
    const script = read(join(REPO_ROOT, 'scripts', 'deploy-sdlc-agents.py'));
    expect(script).toMatch(/"SDLC 13":/);
    // The corrected rationale (including the two wrong first reasons) is kept.
    const ideas = read(join(REPO_ROOT, 'docs', 'IDEAS.md'));
    expect(ideas).toContain('DIPENSIUNKAN 2026-11-09');
    expect(ideas).toContain('tidak ada yang **mengonsumsi** tag');
  });

  it('lists `Uji beban` (SDLC 11) as retired, not only disabled', () => {
    // `Uji beban` was turned off on 2026-10-20 (#677) when the k6 smoke moved to
    // `load-tests.yml`, but unlike its sibling `Penjaga issue` (SDLC 21) it was
    // never added to `RETIRED`. A disabled automation with no `RETIRED` entry is
    // invisible to the next deploy: nothing records why it is off, and a
    // re-enable would silently restore the monthly staging load against a
    // baseline no job refreshes. This locks the entry so the gap cannot return.
    const script = read(join(REPO_ROOT, 'scripts', 'deploy-sdlc-agents.py'));
    const retired = script.slice(
      script.indexOf('RETIRED = {'),
      script.indexOf('\n}', script.indexOf('RETIRED = {'))
    );
    expect(retired).toMatch(/"SDLC 11":/);
    // The retired key must match the live automation name by substring, or
    // `retired_key()` finds nothing and the automation is redeployed instead of
    // disabled. `SDLC 11` is unique to `Uji beban` — no other live name carries
    // it — so the fold cannot misfire onto a different automation. The value
    // spans two source lines, so match the entry's text, not a single line.
    const entry = retired.slice(retired.indexOf('"SDLC 11":'));
    expect(entry.slice(0, entry.indexOf('\n    "SDLC'))).toContain('Uji beban');
    // Its deterministic replacement is a real workflow, not a promise.
    const loadTests = read(join(REPO_ROOT, '.github', 'workflows', 'load-tests.yml'));
    expect(loadTests).toMatch(/workflow_dispatch:/);
  });

  it('renames `Pelabel issue` to `Triase issue`, in the script and in the docs', () => {
    // 2026-11-09 (user decision): the automation is the single triage owner
    // (SDLC 01 and 02 folded into it), so "Pelabel issue" named only half the
    // job. Docs and the live name must not drift apart: `docs/SDLC-FLOW.md`
    // claims to describe the fleet "apa adanya". The rename lands through the
    // same deploy as the prompt, so a later run cannot leave the old name on.
    const script = read(join(REPO_ROOT, 'scripts', 'deploy-sdlc-agents.py'));
    const renames = script.slice(
      script.indexOf('RENAMES = {'),
      script.indexOf('\n}', script.indexOf('RENAMES = {'))
    );
    expect(renames).toMatch(/"SDLC 15":\s*"SDLC 15 · Triase issue"/);
    // No doc still calls the role by the old name.
    for (const doc of ['docs/SDLC-FLOW.md', 'docs/LABELS.md', 'docs/IDEAS.md']) {
      expect(read(join(REPO_ROOT, doc)), doc).not.toContain('Pelabel issue');
    }
  });

  it('writes no fleet size into the prompts or the flow doc', () => {
    // AGENTS.md: counts are never written into a guide — they drift with the
    // next change. The fleet shrank by one automation on 2026-11-09 and the
    // API still lists the retired ones, so any fixed number is wrong somewhere.
    const script = read(join(REPO_ROOT, 'scripts', 'deploy-sdlc-agents.py'));
    const flow = read(join(REPO_ROOT, 'docs', 'SDLC-FLOW.md'));
    for (const text of [script, flow]) {
      expect(text).not.toMatch(/\bke-\d+ automation\b/);
      expect(text).not.toMatch(/Daftar berisi \d+ automation/);
      expect(text).not.toMatch(/\b\d+ automation lebih banyak\b/);
    }
  });

  it('states in docs/SDLC-FLOW.md that `Tiket jadi PR` works the daily `ready` queue', () => {
    // `Tiket jadi PR` (SDLC 06) used to trigger on the `bot-implement` label. It
    // now runs on a daily cron, scans the `ready` queue oldest-first, and opens
    // at most DAILY_PR_MAX pull requests (owner decision 2026-11-11). The flow
    // doc must say so, or a reader waits on a label that no longer exists.
    const flow = read(join(REPO_ROOT, 'docs', 'SDLC-FLOW.md'));
    // Table cells are padded by prettier, so match the row, not a fixed string.
    const start5 = flow.search(/^\| 5\s+\| Implementasi/m);
    const start6 = flow.search(/^\| 6\s+\| CI/m);
    expect(start5, 'stage 5 row').toBeGreaterThan(-1);
    const stage5 = flow.slice(start5, start6);
    expect(stage5).toContain('`ready`');
    expect(stage5).toMatch(/terlama dulu/);
    // The retired hand-off label must not be named as the trigger anywhere.
    expect(flow).not.toContain('label `bot-implement` (`Bot sebutan`');
  });

  it('makes `Tiket jadi PR` hand the issue claim to Actions and un-draft its PR', () => {
    // The 2026-11-11 queue rewrite dropped the two steps that move work forward:
    // the prompt opened a draft PR and stopped. Issue #857 shows the result — the
    // PR was merged 19 days later only because a human marked it ready, and the
    // issue kept `ready` (with `bot-implement`) for two more days, so the queue
    // still held work that was already in review. The PR must leave draft, and
    // the issue must leave the queue — but the label move itself is now a
    // deterministic consequence (`issue-claim.yml`), not something the LLM prompt
    // performs, so two owners cannot disagree about it.
    const script = read(join(REPO_ROOT, 'scripts', 'deploy-sdlc-agents.py'));
    const start = script.indexOf('Anda adalah SATU-SATUNYA pembuka pull request');
    expect(start, 'SDLC 06 prompt body').toBeGreaterThan(-1);
    const prompt = script.slice(start, script.indexOf('"SDLC 07"', start));
    expect(prompt).toContain('`in-progress`');
    // The move is named as Actions' job, and the prompt is told not to do it.
    expect(prompt).toContain('issue-claim');
    expect(prompt).toMatch(/JANGAN melabeli sendiri/);
    expect(prompt).not.toMatch(/CABUT `ready`/);
    expect(prompt).toContain('ready_for_review');
    // The draft stays the escape hatch when the work is not done, so the
    // instruction is conditional, not unconditional.
    expect(prompt).toMatch(/BIARKAN draf/);
  });
});

describe('deploy-sdlc-agents.py', () => {
  const hasPy = spawnSync('python3', ['--version']).status === 0;
  // The mandate paragraph and the footer line it mandates, as a live prompt
  // still carries them. The redeploy must strip both (2026-10-14).
  const FOOTER =
    'Setiap komentar yang Anda tulis ke GitHub WAJIB diakhiri dengan baris footer persis ini, kata demi kata, dalam bahasa Inggris (guard anti-loop bergantung pada teksnya):\n_This comment was created by an AI agent (OpenHands) on behalf of the maintainer._';

  // Call the real new_prompt(name, prompt) from the script (its __main__ is
  // guarded, so importing it does nothing else).
  const runNewPrompt = (
    name: string,
    prompt: string
  ): { status: number | null; stdout: string; stderr: string } => {
    const driver = [
      'import importlib.util, sys',
      'spec = importlib.util.spec_from_file_location("d", sys.argv[1])',
      'm = importlib.util.module_from_spec(spec)',
      'spec.loader.exec_module(m)',
      'sys.stdout.write(m.new_prompt(sys.argv[2], sys.stdin.read()))',
    ].join('\n');
    const r = spawnSync('python3', ['-c', driver, DEPLOY, name], {
      encoding: 'utf8',
      input: prompt,
    });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  };

  const newPrompt = (name: string, prompt: string): string => {
    const r = runNewPrompt(name, prompt);
    if (r.status !== 0) throw new Error(r.stderr || 'python failed');
    return r.stdout;
  };

  // A distinctive line from SDLC 15's managed tail (`TAILS` in the deploy
  // script) — the single triage owner since SDLC 01 was folded into it. Its
  // presence proves the tail — the task instructions — was re-attached, not
  // merely that a budget was appended.
  const TAILS_SDLC_15_MARKER = 'Prioritas — beri bukti, jangan mengira-ngira.';

  // The pre-fix environment note, as the live prompts still carry it verbatim.
  const AMBIENT =
    'Catatan lingkungan: `gh` mungkin belum terautentikasi; gunakan REST API GitHub (https://api.github.com) dengan token yang tertanam di remote git `origin` untuk operasi baca dan tulis apa pun pada GitHub.';

  // Load the deploy script as a module and run a Python snippet against it.
  const py = (code: string, env: Record<string, string> = {}) =>
    spawnSync(
      'python3',
      [
        '-c',
        [
          'import importlib.util, json, sys',
          'spec = importlib.util.spec_from_file_location("d", sys.argv[1])',
          'm = importlib.util.module_from_spec(spec)',
          'spec.loader.exec_module(m)',
          code,
        ].join('\n'),
        DEPLOY,
      ],
      { encoding: 'utf8', env: { ...process.env, ...env } }
    );

  it.skipIf(!hasPy)(
    'tells a writer automation to author issues/PRs as adminypc, not the bot',
    () => {
      // The environment note used to authorise the `origin` token (the
      // writer's, `adminypc`) for "any read and write on GitHub". The identity
      // block is now the single source of truth for which token does what.
      const original = `Header\n\n${AMBIENT}\n\nPERILAKU SASARAN (level agentic)\nTail`;
      const out = newPrompt('SDLC 05 · Reproduksi bug', original);
      expect(out).not.toContain('untuk operasi baca dan tulis apa pun pada GitHub');
      expect(out).toContain('JANGAN memakai token yang tertanam di remote git `origin`');
      expect(out).toContain('IDENTITAS — DUA AKUN, JANGAN DITUKAR');
      expect(out).toContain('`GITHUB_TOKEN` (akun `adminypc`) — PENULIS');
      expect(out).toContain('`GITHUB_BOT_TOKEN` (akun `cipansor-bot`) — KOMUNIKATOR');
      // Issues/PRs are created without labels (label-guard revokes labels from
      // any account but the bot, #838), and body edits go through the bot.
      expect(out).toContain('TANPA field `labels`');
      expect(out).toMatch(/setiap `PATCH` body issue atau PR/);
      // Drift guard: the replacement is the bullet the block carries.
      expect(py('sys.exit(0 if m.NEW_IDENTITY_LINE in m.BODY_BLOCK else 1)').status).toBe(0);
    }
  );

  it.skipIf(!hasPy)(
    'upgrades a live prompt that already carries the BODY block, idempotently',
    () => {
      // A deployed prompt already has the BODY block, so the insert is a no-op
      // for it: only the by-text replacement upgrades the identity bullet —
      // both the original one-account bullet and the first two-account bullet
      // that reached the fleet before review (#968).
      const r = py(
        [
          'res = {}',
          'for legacy in ("OLD_IDENTITY_LINE", "FIRST_SPLIT_IDENTITY_LINE"):',
          '    live = "H\\n" + m.BODY_BLOCK.replace(m.NEW_IDENTITY_LINE, getattr(m, legacy)) + "\\n" + m.AMBIENT_TOKEN_NOTE + "\\n\\nPERILAKU SASARAN (level agentic)\\nT"',
          '    out = m.new_prompt("SDLC 05 · X", live)',
          '    res[legacy] = {',
          '        "upgraded": m.NEW_IDENTITY_LINE in out and getattr(m, legacy) not in out,',
          '        "note": m.IDENTITY_TOKEN_NOTE in out and m.AMBIENT_TOKEN_NOTE not in out,',
          '        "idempotent": m.new_prompt("SDLC 05 · X", out) == out,',
          '    }',
          'print(json.dumps(res))',
        ].join('\n')
      );
      expect(r.status, r.stderr).toBe(0);
      const res = JSON.parse(r.stdout);
      for (const legacy of ['OLD_IDENTITY_LINE', 'FIRST_SPLIT_IDENTITY_LINE']) {
        expect(res[legacy], legacy).toEqual({ upgraded: true, note: true, idempotent: true });
      }
    }
  );

  it.skipIf(!hasPy)(
    'never redeploys a retired automation, whether or not it is still enabled',
    () => {
      // The first version decided "retired" from apply_retire's return value,
      // which is False once the automation is off — so every later deploy fell
      // through to new_prompt and re-uploaded the retired prompt, and its
      // trigger and timeout were PATCHed before the check. Run main() with
      // DEPLOY on against a fake API and record every write it makes.
      const deploy = (enabled: boolean) => {
        const r = py(
          [
            'calls = []',
            'autos = [',
            `  {"id": "a02", "name": "SDLC 02 · Estimasi usaha", "enabled": ${enabled ? 'True' : 'False'}, "prompt": "x", "timeout": 900, "trigger": {}},`,
            '  {"id": "a15", "name": "SDLC 15 · Triase issue", "enabled": True, "prompt": "old", "timeout": 900, "trigger": {}},',
            ']',
            'def fake_req(method, path, body=None, *a, **k):',
            '    if method == "GET":',
            '        return {"automations": autos}',
            '    calls.append([method, path, body])',
            '    return {}',
            'm.req = fake_req',
            'm.patch_tarball = lambda aid, new, **kwargs: calls.append(["TARBALL", aid, None]) or b""',
            'm.upload = lambda blob, label: {"tarball_path": "t"}',
            'm.time.sleep = lambda s: None',
            'm.new_prompt = lambda name, base: (calls.append(["NEW_PROMPT", name, None]) or "new")',
            'm.DEPLOY = True',
            'm.KEY = "test"',
            'm.ONLY = ""',
            'm.main()',
            'print(json.dumps(calls))',
          ].join('\n')
        );
        expect(r.status, r.stderr).toBe(0);
        // main() logs its own lines first; the recorded writes are the last line.
        const last = r.stdout.trim().split('\n').pop() ?? '[]';
        return JSON.parse(last) as [string, string, unknown][];
      };

      const touches02 = (calls: [string, string, unknown][]) =>
        calls.filter(([, target]) => target.includes('a02') || target.includes('SDLC 02'));

      // Still on: exactly one write, the disable — no trigger, timeout or prompt.
      expect(touches02(deploy(true))).toEqual([['PATCH', '/a02', { enabled: false }]]);
      // Already off: not a single write.
      expect(touches02(deploy(false))).toEqual([]);
      // The automation it was folded into is still deployed as usual.
      expect(
        deploy(false).some(([kind, name]) => kind === 'NEW_PROMPT' && name.includes('SDLC 15'))
      ).toBe(true);
    }
  );

  it.skipIf(!hasPy)('strips the AI-disclosure footer mandate from the head', () => {
    const original = `Header\n\n${FOOTER}\n\nPERILAKU SASARAN (level agentic)\nTail`;
    const out = newPrompt('SDLC 03', original);
    expect(out).not.toContain('This comment was created by an AI agent');
    expect(out).not.toContain('WAJIB diakhiri dengan baris footer');
    // The body block still lands, now anchored on the task paragraph.
    expect(out).toContain('BODY ISSUE/PR — KOMENTAR DULU');
  });

  // Call the real apply_timeout(aid, name, old_timeout, dry) from the script.
  // It returns True on a change, prints the plan on a dry run, and only ever
  // raises a value below the ceiling — never lowers one.
  const applyTimeout = (
    oldTimeout: number | null,
    dry = true
  ): { changed: boolean; out: string } => {
    const driver = [
      'import importlib.util, sys, json',
      'spec = importlib.util.spec_from_file_location("d", sys.argv[1])',
      'm = importlib.util.module_from_spec(spec)',
      'spec.loader.exec_module(m)',
      'old = None if sys.argv[2] == "null" else int(sys.argv[2])',
      'dry = sys.argv[3] == "1"',
      'changed = m.apply_timeout("aid", "SDLC 03", old, dry)',
      'sys.stdout.write("CHANGED=" + str(changed))',
    ].join('\n');
    const r = spawnSync('python3', ['-c', driver, DEPLOY, String(oldTimeout), dry ? '1' : '0'], {
      encoding: 'utf8',
    });
    if (r.status !== 0) throw new Error(r.stderr || 'python failed');
    return { changed: r.stdout.includes('CHANGED=True'), out: r.stdout + r.stderr };
  };

  it.skipIf(!hasPy)('raises a timeout below the ceiling to 1800 (invariant 20)', () => {
    const r = applyTimeout(900);
    expect(r.changed).toBe(true);
    expect(r.out).toContain('1800');
  });

  it.skipIf(!hasPy)('leaves a timeout already at the ceiling alone', () => {
    expect(applyTimeout(1800).changed).toBe(false);
  });

  it.skipIf(!hasPy)('never lowers a timeout the API somehow accepted above the ceiling', () => {
    // The API refuses > 1800 with a 422, so this is defensive: a value above the
    // ceiling must not be silently rewritten downward.
    expect(applyTimeout(3600).changed).toBe(false);
  });

  it.skipIf(!hasPy)('sets a missing timeout to the ceiling', () => {
    expect(applyTimeout(null).changed).toBe(true);
  });

  it.skipIf(!hasPy)('tells the fleet watchdog to flag a timeout below the ceiling', () => {
    // The watchdog is the runtime checker for invariant 20: the deploy script
    // sets the value, but only the watchdog can notice a hand edit in the cloud.
    const original = `Header\n\n${FOOTER}\n\nPERILAKU SASARAN (level agentic)\nOLD watchdog`;
    const out = newPrompt('SDLC 23', original);
    expect(out).not.toContain('OLD watchdog');
    expect(out).toContain('tepat 1800');
    expect(out).toContain('timeout` < 1800 adalah cacat `config`');
    expect(out).toContain('ANGGARAN WAKTU');
  });

  it.skipIf(!hasPy)('gives every automation a work budget', () => {
    // Invariant 20 / §9: the 1800s ceiling cannot be raised, so an automation
    // whose task can sprawl needs an hourglass of its own. Gerbang tinjau PR
    // carries one and shows 0 wall deaths after it; Triase bug carried none and
    // shows 23 in the same window (measured 2026-10-20).
    const original = `Header\n\n${FOOTER}\n\nPERILAKU SASARAN (level agentic)\nOriginal tail`;
    // An automation with a managed tail but no tailored budget.
    expect(newPrompt('SDLC 15', original)).toContain('ANGGARAN WAKTU — JAM PASIR');
    // An automation with no managed tail keeps its tail and gains the budget.
    const plain = newPrompt('SDLC 05 · Reproduksi bug', original);
    expect(plain).toContain('ANGGARAN WAKTU — JAM PASIR');
    expect(plain).toContain('Original tail');
    // Idempotent: a redeploy must not stack a second copy.
    expect(
      newPrompt('SDLC 05 · Reproduksi bug', plain).match(/ANGGARAN WAKTU — JAM PASIR/g)
    ).toHaveLength(1);
    // A tailored budget is not doubled with the generic one.
    expect(newPrompt('SDLC 18', original)).not.toContain('JAM PASIR');
    expect(newPrompt('SDLC 23', original)).not.toContain('JAM PASIR');
  });

  it.skipIf(!hasPy)('upgrades a live prompt carrying the old command-only budget, once', () => {
    // #907: the generic budget the fleet deployed before this change counted
    // commands only (10/25/35) and named no seconds. A live prompt still
    // carries that text inside its tarball, and its `ANGGARAN WAKTU` marker
    // satisfies the insert guard, so a redeploy would keep the command-only
    // budget forever. `new_prompt` must recognise the old block and swap it
    // for the deadline budget — exactly once, and without touching a prompt
    // that already carries the new one.
    const oldBudget = py('print(json.dumps(m.OLD_WORK_BUDGET))');
    expect(oldBudget.status, oldBudget.stderr).toBe(0);
    const legacy = JSON.parse(oldBudget.stdout) as string;
    expect(legacy).toContain('JAM PASIR');
    expect(legacy).not.toContain('date -u +%s');

    // A prompt as the live tarball holds it: head, then the old budget, then
    // the tail.
    const original = `Header\n\n${FOOTER}\n\n${legacy}\n\nPERILAKU SASARAN (level agentic)\nOriginal tail`;
    const redeployed = newPrompt('SDLC 05 · Reproduksi bug', original);

    // The command-only text is gone, replaced by the deadline budget.
    expect(redeployed).not.toContain(legacy);
    expect(redeployed).toContain('date -u +%s');
    expect(redeployed).toContain('~1200 detik');
    // The task's own tail survives the swap.
    expect(redeployed).toContain('Original tail');
    // Exactly one budget: the redeploy must not stack the generic one on top
    // of the text it just replaced.
    expect(redeployed.match(/ANGGARAN WAKTU — JAM PASIR/g)).toHaveLength(1);
    expect(redeployed.match(/date -u \+%s/g)).toHaveLength(1);
    // Idempotent: a second redeploy is a no-op.
    const again = newPrompt('SDLC 05 · Reproduksi bug', redeployed);
    expect(again.match(/ANGGARAN WAKTU — JAM PASIR/g)).toHaveLength(1);
    expect(again.match(/date -u \+%s/g)).toHaveLength(1);
  });

  it.skipIf(!hasPy)(
    'gives every work budget a wall-clock deadline, not only a command count',
    () => {
      // #907: the budget counted commands, not seconds. Ten heavy commands
      // (`pnpm install` alone is ~140s) burn past the 1800s ceiling while the
      // command count still reads compliant, so the agent that obeys the budget
      // can still be killed at the wall. Every budget must name a readable
      // deadline in seconds and say how to read the clock; the guard fails on a
      // budget that carries only command counts.
      const r = py(
        [
          'print(json.dumps({"generic": m.WORK_BUDGET,',
          '  "tails": {k: v for k, v in m.TAILS.items() if "ANGGARAN WAKTU" in v}}))',
        ].join('\n')
      );
      expect(r.status).toBe(0);
      const parsed = JSON.parse(r.stdout) as {
        generic: string;
        tails: Record<string, string>;
      };
      // The generic budget plus the two tailored ones (`Gerbang tinjau PR`,
      // `Pengawas armada`) are the budgets the fleet actually ships.
      expect(Object.keys(parsed.tails)).toEqual(expect.arrayContaining(['SDLC 18', 'SDLC 23']));
      const budgets: Record<string, string> = { generic: parsed.generic, ...parsed.tails };
      for (const [name, text] of Object.entries(budgets)) {
        // How to read the clock ...
        expect(text, `${name} must tell the agent to read the clock`).toMatch(/date -u \+%s/);
        // ... and a seconds deadline must sit in the SAME clause as each of the
        // two instructions that bound the work: "stop collecting" and "must
        // have sent / opened the result". Counting bare numbers is not enough —
        // `Pengawas armada` (SDLC 23) names `1000 detik` in its `wall` failure
        // classification, so a count would still read two after the `~1200
        // detik` stop instruction was deleted. The band starts at 1000s on
        // purpose: the writing reserve (~300 detik) and the first checkpoint
        // (~500 detik) are not the work deadline, and the ceiling sentence
        // names `1800 detik`, which the band excludes.
        const clauses = text.split(/[.;]\s+|\n+/);
        const namesDeadline = (c: string) => /\b1[0-6]\d\d\s*detik/.test(c);
        const stopClause = clauses.some(
          (c) => namesDeadline(c) && /hentikan|berhenti mengumpulkan/.test(c)
        );
        const sendClause = clauses.some(
          (c) => namesDeadline(c) && /mengirim|memanggil|buka issue/.test(c)
        );
        expect(
          stopClause,
          `${name} must pair a seconds deadline (1000–1700) with the stop-collecting instruction`
        ).toBe(true);
        expect(
          sendClause,
          `${name} must pair a seconds deadline (1000–1700) with the send-the-result instruction`
        ).toBe(true);
      }
    }
  );

  it.skipIf(!hasPy)('renames the live automation in place, and is idempotent', () => {
    // `apply_rename` must PATCH only the display name — the id, prompt and
    // tarball are untouched — and must be a no-op once the name already
    // matches, or every later deploy would PATCH the same rename forever.
    const r = py(
      [
        'calls = []',
        'def fake_req(method, path, body=None, *a, **k):',
        '    calls.append([method, path, body])',
        '    return {}',
        'm.req = fake_req',
        'res = {}',
        'res["renamed"] = m.apply_rename("a15", "SDLC 15 · Pelabel issue", False)',
        'res["calls"] = calls',
        'res["idempotent"] = m.apply_rename("a15", "SDLC 15 · Triase issue", False)',
        'res["other"] = m.apply_rename("a01", "SDLC 01 · Triase bug", False)',
        'print(json.dumps(res))',
      ].join('\n')
    );
    expect(r.status, r.stderr).toBe(0);
    // apply_rename prints its own line first; the JSON is the last line.
    const last = r.stdout.trim().split('\n').pop() ?? '{}';
    const res = JSON.parse(last) as {
      renamed: boolean;
      calls: [string, string, Record<string, string>][];
      idempotent: boolean;
      other: boolean;
    };
    expect(res.renamed).toBe(true);
    expect(res.calls).toEqual([['PATCH', '/a15', { name: 'SDLC 15 · Triase issue' }]]);
    expect(res.idempotent).toBe(false);
    expect(res.other).toBe(false);
  });

  it.skipIf(!hasPy)('refuses a truncated prompt whose task instructions are gone', () => {
    // A live prompt truncated by the old head-slicing bug carries no
    // `PERILAKU SASARAN` marker. For an automation with no managed tail
    // (`TAILS`), that marker held the task's own instructions — appending a
    // budget to the surviving head would ship a prompt that cannot do its job.
    // The deploy must refuse and name the repair (`ORIGINALS`), not deploy it.
    const r = runNewPrompt('SDLC 05 · Reproduksi bug', 'Header tanpa ekor');
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('no ');
    expect(r.stderr).toContain('ORIGINALS');
  });

  it.skipIf(!hasPy)('rebuilds a truncated prompt whole when given the original', () => {
    // The repair path: `ORIGINALS` supplies the untruncated prompt as the base,
    // so the head is rebuilt and the tail (the task instructions) is restored —
    // not merely given a budget. The tail's own instruction text must come back.
    const original =
      'Header\n\nSertakan tes bersama perubahan kode.\n\n' +
      'PERILAKU SASARAN (level agentic)\nInstruksi tugas yang hilang saat terpotong.';
    const out = newPrompt('SDLC 05 · Reproduksi bug', original);
    expect(out).toContain('Instruksi tugas yang hilang saat terpotong.');
    expect(out).toContain('BODY ISSUE/PR');
    expect(out).toContain('ANGGARAN WAKTU — JAM PASIR');
    // Idempotent on that result.
    expect(
      newPrompt('SDLC 05 · Reproduksi bug', out).match(/ANGGARAN WAKTU — JAM PASIR/g)
    ).toHaveLength(1);
  });

  it.skipIf(!hasPy)('rebuilds a managed-tail automation whole even from a truncated head', () => {
    // For an automation with a managed tail (`TAILS`), a missing live tail is
    // harmless: the tail is re-attached from the script, so the automation is
    // rebuilt whole and its instructions are not lost. No refusal.
    const out = newPrompt('SDLC 15', 'Header tanpa ekor');
    expect(out).toContain('BODY ISSUE/PR');
    expect(out).toContain('ANGGARAN WAKTU — JAM PASIR');
    expect(out).toContain(TAILS_SDLC_15_MARKER);
  });

  it.skipIf(!hasPy)('tells the triage owner never to pair `ready` with `blocked`', () => {
    // `ready` and `blocked` contradict each other (owner decision 2026-11-10):
    // an issue that cannot proceed is not one a contributor can pick up. The
    // label-guard enforces it deterministically, but the prompt must not create
    // the conflict in the first place — the triage owner wrote it 29 times.
    const out = newPrompt('SDLC 15', 'Header');
    expect(out).toContain('`ready` tidak boleh bersama `question` atau `blocked`');
    expect(out).toContain('Issue `blocked` TIDAK boleh `ready`');
  });

  it.skipIf(!hasPy)(
    'upgrades the exclusion list in a body block the live prompt already carries',
    () => {
      // The body block is inserted once, so a live prompt keeps its old one. The
      // instruction to withdraw contradicting labels before `ready` must drop
      // the removed `needs-info`/`pending-maintainer` by text — and it must
      // upgrade both older forms (without `blocked`, and with it), or a prompt
      // deployed by an earlier version keeps naming labels that no longer exist.
      const live =
        'Header\n\nBODY ISSUE/PR — KOMENTAR DULU, BODY SAAT SIAP (WAJIB)\n' +
        'Sebelum memasang `ready`, cabut dulu `question`/`needs-info`/`pending-maintainer` yang bertentangan. ' +
        'Bila belum `ready`, jangan mengubah body issue.';
      const out = newPrompt('SDLC 15', live);
      expect(out).toContain('cabut dulu `question`/`blocked` yang bertentangan');
      expect(out).not.toContain('needs-info');
      const mid =
        'Header\n\nBODY ISSUE/PR — KOMENTAR DULU, BODY SAAT SIAP (WAJIB)\n' +
        'Sebelum memasang `ready`, cabut dulu `question`/`needs-info`/`pending-maintainer`/`blocked` yang bertentangan. ' +
        'Bila belum `ready`, jangan mengubah body issue.';
      const out2 = newPrompt('SDLC 15', mid);
      expect(out2).toContain('cabut dulu `question`/`blocked` yang bertentangan');
      expect(out2).not.toContain('needs-info');
    }
  );

  it.skipIf(!hasPy)('strips the retired `bug-hunter` label from a live tail', () => {
    // The label is deleted from the repository, and the labels API creates a
    // missing label on `POST`, so a live prompt that still applies it would
    // resurrect it on the next run. The redeploy must drop the mention, and it
    // must match the real SDLC 19 wording (a narrower pattern missed it).
    const original =
      'Header\n\nPERILAKU SASARAN (level agentic)\n' +
      'berlabel `bug`, satu prioritas dari priority:critical/high/medium/low, `bug-hunter`, ' +
      'dan `bot-implement` — jangan membuka pull request.';
    const out = newPrompt('SDLC 19 · Pemburu bug', original);
    expect(out).not.toContain('bug-hunter');
    // `bot-implement` went the same way on 2026-11-11 (the fleet implements from
    // `ready`), so the strip leaves the bare priority list.
    expect(out).toContain('priority:critical/high/medium/low');
    expect(out).not.toContain('bot-implement');
    // Idempotent: a second pass changes nothing.
    expect(newPrompt('SDLC 19 · Pemburu bug', out)).toBe(out);
  });

  it.skipIf(!hasPy)('keeps the guidance sentence about the retired label intact', () => {
    // The strip must touch the live prompt's text only. Applied to the whole
    // assembled result it also rewrote the tail this script authors — leaving
    // "JANGAN memakai label ;" — so the SDLC 15 rule about `bug-hunter` must
    // survive a redeploy.
    const out = newPrompt('SDLC 15', 'Header');
    expect(out).toContain('JANGAN memakai label `bug-hunter`');
  });

  it.skipIf(!hasPy)('still enforces the 1800s timeout when a truncated prompt is refused', () => {
    // Config fixes do not depend on the prompt: when new_prompt refuses a
    // truncated prompt, the automation must still get `timeout=1800` (and its
    // trigger guard) — otherwise it stays on the old, too-short wall clock
    // that caused the wall deaths in the first place. And the refused prompt
    // itself must NOT be deployed (no PATCH carrying `prompt`).
    const driver = [
      'import importlib.util, sys, os, json',
      "os.environ['DEPLOY'] = 'true'",
      "os.environ['OPENHANDS_API_KEY'] = 'test-key'",
      'spec = importlib.util.spec_from_file_location("d", sys.argv[1])',
      'm = importlib.util.module_from_spec(spec)',
      'spec.loader.exec_module(m)',
      'calls = []',
      'def fake_req(method, path, data=None, raw=False):',
      '    calls.append({"method": method, "path": path, "data": data})',
      '    if method == "GET" and path == "/":',
      '        return {"automations": [{"id": "aid-1", "name": "SDLC 99 · Contoh",',
      '            "prompt": "Header tanpa ekor", "timeout": 900, "trigger": {}}]}',
      '    return {}',
      'm.req = fake_req',
      'm.patch_tarball = lambda aid, prompt, **kwargs: b""',
      'm.upload = lambda blob, name: {"tarball_path": "x"}',
      'code = 0',
      'try:',
      '    m.main()',
      'except SystemExit as e:',
      '    code = e.code if e.code is not None else 0',
      'print("RESULT " + json.dumps({"code": code, "calls": calls}))',
    ].join('\n');
    const r = spawnSync('python3', ['-c', driver, DEPLOY], { encoding: 'utf8' });
    const line = r.stdout.split('\n').find((l) => l.startsWith('RESULT '));
    if (!line) throw new Error(`no RESULT line: ${r.stdout}\n${r.stderr}`);
    const result = JSON.parse(line.slice('RESULT '.length)) as {
      code: number;
      calls: { method: string; path: string; data: unknown }[];
    };
    // The prompt was refused, so the script reports failure.
    expect(result.code).toBe(2);
    // The wall clock was still raised to the ceiling.
    expect(result.calls).toContainEqual({
      method: 'PATCH',
      path: '/aid-1',
      data: { timeout: 1800 },
    });
    // No PATCH carried the prompt: a refused prompt is never deployed.
    const promptPatches = result.calls.filter(
      (c) => c.method === 'PATCH' && c.data && 'prompt' in (c.data as object)
    );
    expect(promptPatches).toHaveLength(0);
  });

  it.skipIf(!hasPy)('cites the automation API endpoints the retry script actually uses', () => {
    // The fleet's own integration (the removed `automation-retry.sh`) read
    // the list at the API root and runs at `/{id}/runs`. `/automations` answers
    // 422 and `/automations/{id}/runs` answers 404, so a watchdog told to use
    // them gets no data at all.
    const out = newPrompt('SDLC 23', `x\n\nPERILAKU SASARAN (level agentic)\ny`);
    expect(out).not.toContain('/api/automation/v1/automations');
    expect(out).toContain('GET https://app.all-hands.dev/api/automation/v1`');
    expect(out).toContain('/api/automation/v1/{id}/runs?limit=5');
  });

  it.skipIf(!hasPy)(
    'tells the watchdog to classify wall failures by timeout_at, and to rotate coverage',
    () => {
      const out = newPrompt('SDLC 23', `x\n\nPERILAKU SASARAN (level agentic)\ny`);
      // A fixed 1780s threshold misclassifies the ~1000s deaths from the era of
      // `timeout=900`; the run's own deadline is the robust discriminator.
      expect(out).toContain('completed_at >= timeout_at');
      // A `command timed out` run that dies *before* its own deadline is a
      // distinct class (`wall-short`), not lumped into `wall`: the `wall` advice
      // (add budget) is wrong for a hung command. No timed-out run is classless.
      expect(out).toContain('wall-short');
      expect(out).toContain('Lima kelas');
      // 24 automations, ~19 run reads: without rotation the tail is never seen.
      expect(out).toContain('ROTASI WAJIB');
      expect(out).toContain('%j');
    }
  );

  it.skipIf(!hasPy)(
    'tells the watchdog to classify failures from error_detail, not conversation_id',
    () => {
      // The dominant fleet failure is the wall clock, not a wrong task: 128 of
      // 253 FAILED runs died at >=1780s with the agent still working. A watchdog
      // keyed on `conversation_id` would mislabel them — that field is null on
      // almost every run that dies at the wall (234 of 253 FAILED runs still had
      // a `sandbox_id`), so the classification must key on `error_detail` plus
      // time.
      const original = `Header\n\n${FOOTER}\n\nPERILAKU SASARAN (level agentic)\nOLD watchdog`;
      const out = newPrompt('SDLC 23', original);
      expect(out).toContain('`conversation_id` **bukan** penanda sandbox');
      expect(out).toContain('Timed out: command timed out or was killed');
      expect(out).toContain('Timed out: Sandbox not available');
      expect(out).toContain('Failed to get execution context');
    }
  );

  it.skipIf(!hasPy)('keeps the original tail when it has no replacement tail', () => {
    const original = `Header\n\n${FOOTER}\n\nPERILAKU SASARAN (level agentic)\nAturan khusus yang harus utuh`;
    const out = newPrompt('SDLC 03', original);
    // The old tail survives, the BODY block is inserted, nothing is truncated.
    expect(out).toContain('Aturan khusus yang harus utuh');
    expect(out).toContain('BODY ISSUE/PR');
    expect(out.endsWith('Aturan khusus yang harus utuh')).toBe(true);
  });

  it.skipIf(!hasPy)('is idempotent: a second pass does not duplicate the body block', () => {
    const original = `Header\n\n${FOOTER}\n\nPERILAKU SASARAN (level agentic)\nTail`;
    const once = newPrompt('SDLC 03', original);
    const twice = newPrompt('SDLC 03', once);
    expect(twice).toBe(once);
    expect(twice.split('BODY ISSUE/PR').length - 1).toBe(1);
  });

  it.skipIf(!hasPy)('uses the replacement tail for an automation that has one', () => {
    const original = `Header\n\n${FOOTER}\n\nPERILAKU SASARAN (level agentic)\nOLD tail`;
    const out = newPrompt('SDLC 15', original);
    expect(out).not.toContain('OLD tail');
    expect(out).toContain('KRITIS dan habis-habisan');
  });

  it.skipIf(!hasPy)('rewrites the legacy footer filter in a kept tail to the author filter', () => {
    // A tail with no replacement keeps its text, except the self-comment filter:
    // the footer is gone, so a body-text match would match nothing.
    const legacy = "!icontains(comment.body, 'This comment was created by an AI agent')";
    const original = `Header\n\n${FOOTER}\n\nPERILAKU SASARAN (level agentic)\nPeriksa filter ${legacy} pada tiap trigger.`;
    const out = newPrompt('SDLC 03', original);
    expect(out).not.toContain(legacy);
    expect(out).toContain("comment.user.login != 'cipansor-bot' && comment.user.type != 'Bot'");
  });

  it.skipIf(!hasPy)('summons @cipansor-bot in the Bot sebutan tail, not @openhands', () => {
    // `@openhands` wakes the OpenHands GitHub App; the fleet's summon is
    // `@cipansor-bot` (split 2026-10-14, one mention must not fire two agents).
    const original = `Header\n\n${FOOTER}\n\nPERILAKU SASARAN (level agentic)\nOLD tail`;
    const out = newPrompt('SDLC 07', original);
    expect(out).toContain('menyebut @cipansor-bot');
    expect(out).toContain('`@openhands` bukan pemicu Anda');
  });

  it.skipIf(!hasPy)('rebuilds from an original even when the live prompt lost its tail', () => {
    // The repair path: the truncated live prompt is not the base when the
    // original is supplied, so the tail comes back.
    const truncated = `Header\n\n${FOOTER}\n\nBODY ISSUE/PR — KOMENTAR DULU, BODY SAAT SIAP (WAJIB)\n- x`;
    const original = `Header\n\n${FOOTER}\n\nPERILAKU SASARAN (level agentic)\nAturan khusus`;
    expect(newPrompt('SDLC 03', original)).toContain('Aturan khusus');
    // The truncated base is refused outright (its task instructions are gone),
    // rather than silently rebuilt as a head-only prompt.
    expect(runNewPrompt('SDLC 03', truncated).status).not.toBe(0);
  });

  it.skipIf(!hasPy)('inserts the comment-first body block exactly once', () => {
    const original = `Header\n\n${FOOTER}\n\nPERILAKU SASARAN (level agentic)\nTail`;
    const out = newPrompt('SDLC 03', original);
    expect(out).toContain('KOMENTAR DULU, BODY SAAT SIAP');
    expect(out.split('KOMENTAR DULU, BODY SAAT SIAP').length - 1).toBe(1);
  });

  it.skipIf(!hasPy)('replaces the old body block instead of stacking a second one', () => {
    // A live prompt deployed before 2026-10-14 still carries the previous
    // marker. The redeploy must replace it, not leave both blocks in place.
    const old = `Header\n\n${FOOTER}\n\nBODY ISSUE/PR — SATU DESKRIPSI (WAJIB)\n- aturan lama\n\nPERILAKU SASARAN (level agentic)\nTail`;
    const out = newPrompt('SDLC 03', old);
    expect(out).not.toContain('SATU DESKRIPSI');
    expect(out).not.toContain('aturan lama');
    expect(out.split('KOMENTAR DULU, BODY SAAT SIAP').length - 1).toBe(1);
  });

  it.skipIf(!hasPy)(
    'tells the issue triage owner to comment first and edit the body only at ready',
    () => {
      const original = `Header\n\n${FOOTER}\n\nPERILAKU SASARAN (level agentic)\nOLD`;
      const out = newPrompt('SDLC 15', original);
      // Comment first while not ready...
      expect(out).toContain('KOMENTAR BARU');
      // ...the body only once `ready` is applied.
      expect(out).toContain('pasang `ready`');
      expect(out).toMatch(/DESKRIPSI UTAMA issue/);
      // The two halves are exclusive, and the prompt must say so: while the
      // triage is NOT final the body is untouched (ordinary Q&A in comments),
      // and once it IS final (`ready`) the summary lands in the body under
      // `<!-- sdlc:triase -->` with NO new comment. The owner asked for this
      // shape twice (2026-11-12, on the #1053 triage comment), so both the
      // "do not touch the body" and the "no new comment" halves are pinned.
      expect(out).toContain('JANGAN menyentuh deskripsi utama issue');
      expect(out).toMatch(/JANGAN menulis komentar baru/);
      expect(out).toContain('<!-- sdlc:triase -->');
      expect(out).toContain('## Triase');
      expect(out).toMatch(/satu triase, satu tempat/);
      // And the priority rubric weighs impact, urgency and risk with evidence.
      expect(out).toContain('Prioritas — beri bukti');
      expect(out).toContain('layanan mati total');
      expect(out).toContain('kehilangan/korupsi data');
      expect(out).toContain('UU PDP');
      expect(out).toContain('tanpa bukti, maksimum `medium`');
      expect(out).toContain('pilih yang LEBIH RENDAH');
      expect(out).toContain('Jangan menginflasi `critical`');
    }
  );

  it.skipIf(!hasPy)('tells the review gate to check the acceptance criteria as a checklist', () => {
    // The user asked twice (2026-10-14): a PR review must say whether every
    // acceptance criterion of the linked issue is met or not, as a simple
    // markdown checkbox list — the diff, not the PR description, decides.
    // `Peninjau kode` (SDLC 08) was retired into the gate (2026-11-12), so the
    // gate is the one owner of this checklist now.
    const out = newPrompt(
      'SDLC 18',
      `Header\n\n${FOOTER}\n\nPERILAKU SASARAN (level agentic)\nOLD`
    );
    expect(out).toContain('KRITERIA PENERIMAAN (WAJIB)');
    expect(out).toContain('- [x] <kriteria>');
    expect(out).toContain('- [ ] <kriteria>');
    // Two states only, and a derived criterion is marked as derived — the
    // prompt, the PR body and the reviewer's output must agree (finding:
    // the body promised a `sebagian` state the prompt never had).
    expect(out).not.toContain('sebagian');
    expect(out).toContain('(turunan)');
    expect(out).toMatch(/Fixes #n/);
    // The QA half folded in with SDLC 10: the gate runs the changed flow and
    // reports pass/fail with evidence.
    expect(out).toContain('QA — JALANKAN ALUR YANG BERUBAH');
  });

  it('requires the final acceptance-criteria checklist in the triage summary, in order', () => {
    // The triage that ends `ready` writes the final summary into the issue
    // body, and the review gate (SDLC 18) checks every criterion against the
    // diff. Nothing required the upstream half to produce that list, so three
    // `ready` triages on 2026-11-20 shipped no checkbox at all (#1162). The
    // summary must carry the final list — replacing the form's — in a fixed
    // order, so dropping a section cannot pass.
    //
    // Deliberately NOT `it.skipIf(!hasPy)`: a missing `python3` must fail
    // loudly and name the cause instead of turning this contract into a
    // silent pass — the same defect #1160 fixed for the Python suites.
    expect(
      hasPy,
      'python3 tidak ditemukan — uji kontrak prompt ini butuh python3; pasang python3 di runner, jangan melewatinya'
    ).toBe(true);
    const out = newPrompt(
      'SDLC 15',
      `Header\n\n${FOOTER}\n\nPERILAKU SASARAN (level agentic)\nOLD`
    );
    // The final list, its shape, and the fact that it REPLACES the form's.
    expect(out).toContain('Kriteria penerimaan — final (hasil triase)');
    expect(out).toContain('`- [ ]`');
    expect(out).toContain('`- [x]`');
    expect(out).toMatch(/MENGGANTIKAN daftar formulir issue/);
    // A triage correction is marked on the criterion it changes.
    expect(out).toMatch(/ditandai pada butir kriteria yang bersangkutan/);
    // Order: type/priority/readiness → premise → corrections → evidence →
    // reproduction → area/module → final criteria → open questions →
    // duplicates. Every section the summary promises has a marker here, so
    // dropping any one of them leaves `indexOf` at -1 and fails.
    const order = [
      '- Tipe / Prioritas / Kesiapan',
      '- Premis',
      '- Koreksi triase',
      '- Bukti prioritas',
      '- Bukti reproduksi',
      '- Area/modul',
      'Kriteria penerimaan — final',
      '- Pertanyaan terbuka',
      '- Duplikat',
    ].map((marker) => out.indexOf(marker));
    expect(order, `bagian ringkasan final tidak berurutan: ${JSON.stringify(order)}`).toEqual(
      [...order].sort((a, b) => a - b)
    );
    expect(
      order.every((index) => index >= 0),
      'setiap bagian ringkasan final harus ada'
    ).toBe(true);
  });

  it('keeps the criteria list a proposal until the body block, where it becomes final', () => {
    // The same summary text serves two states: a comment before `ready` and
    // the body block at `ready`. Saying "MENGGANTIKAN daftar formulir" in both
    // announced a proposal as binding, while SDLC 18 only reads the body
    // block (#1162, review finding). Each state now has its own heading.
    expect(
      hasPy,
      'python3 tidak ditemukan — uji kontrak prompt ini butuh python3; pasang python3 di runner, jangan melewatinya'
    ).toBe(true);
    const out = newPrompt(
      'SDLC 15',
      `Header\n\n${FOOTER}\n\nPERILAKU SASARAN (level agentic)\nOLD`
    );
    expect(out).toContain('Kriteria penerimaan — usulan');
    expect(out).toContain('Kriteria penerimaan — final (hasil triase)');
    expect(out).toContain('belum menggantikan daftar formulir');
    // The proposal is named before the final list may claim to replace it.
    expect(out.indexOf('Kriteria penerimaan — usulan')).toBeGreaterThan(-1);
    expect(out.indexOf('Kriteria penerimaan — usulan')).toBeLessThan(
      out.indexOf('MENGGANTIKAN daftar formulir issue')
    );
    // Only the body list is checked downstream.
    expect(out).toMatch(/Hanya daftar final di body yang diperiksa/);
  });

  it('tells the writer and the gate to read only the final criteria list when one exists', () => {
    // The triage summary lands BELOW the description, so the issue body keeps
    // both lists: the form's (superseded) and the final one. Without a source
    // rule, `Tiket jadi PR` (SDLC 06) implements and the review gate (SDLC 18)
    // judges the form's stale items too, so a PR that meets the final list is
    // reported as incomplete (issue #1162, review finding).
    expect(
      hasPy,
      'python3 tidak ditemukan — uji kontrak prompt ini butuh python3; pasang python3 di runner, jangan melewatinya'
    ).toBe(true);
    const base = `Header\n\n${FOOTER}\n\nPERILAKU SASARAN (level agentic)\nOLD`;
    for (const name of ['SDLC 06', 'SDLC 18']) {
      const out = newPrompt(name, base);
      expect(out, name).toContain('SUMBER KRITERIA — SATU DAFTAR YANG BERLAKU');
      expect(out, name).toContain('<!-- sdlc:triase -->');
      expect(out, name).toContain('Kriteria penerimaan — final (hasil triase)');
      expect(out, name).toMatch(/HANYA daftar final itu/);
      expect(out, name).toMatch(/sudah digantikan/);
      // The old behaviour stays for an issue that has no final list yet.
      expect(out, name).toMatch(
        /Bila tidak ada daftar final, pakai kriteria dari issue seperti biasa/
      );
    }
  });

  it('names the acceptance-criteria list the same way in triage and review', () => {
    // Upstream (triage) writes the list, downstream (the review gate) reads it
    // and checks each item against the diff. Two different names for the same
    // list is how the gate came to check a list the triage never had to write.
    expect(
      hasPy,
      'python3 tidak ditemukan — uji kontrak prompt ini butuh python3; pasang python3 di runner, jangan melewatinya'
    ).toBe(true);
    const base = `Header\n\n${FOOTER}\n\nPERILAKU SASARAN (level agentic)\nOLD`;
    const triage = newPrompt('SDLC 15', base);
    const gate = newPrompt('SDLC 18', base);
    expect(triage).toContain('Kriteria penerimaan — final');
    expect(gate).toContain('KRITERIA PENERIMAAN (WAJIB)');
    for (const out of [triage, gate]) {
      expect(out).toMatch(/[Kk]riteria penerimaan/);
      expect(out).toContain('- [ ]');
      expect(out).toContain('- [x]');
    }
  });

  it.skipIf(!hasPy)('gives the review gate a target rule and a no-build budget', () => {
    // The gate's own runs died on the 1800s platform ceiling (PATCH timeout
    // above it is rejected 422): a 3224-line diff plus `pnpm install` and
    // repeated `vitest` runs burned the budget before the review was posted.
    // The prompt must (a) tell the gate where its target is when a payload-less
    // API dispatch carries none, and (b) forbid building/testing in the
    // sandbox — CI already did that, and reading check-runs is enough.
    const out = newPrompt(
      'SDLC 18',
      `Header\n\n${FOOTER}\n\nPERILAKU SASARAN (level agentic)\nOLD`
    );
    expect(out).toContain('SASARAN (WAJIB saat payload kosong)');
    expect(out).toContain('requested_reviewers');
    expect(out).toContain('ANGGARAN WAKTU — JANGAN MEMBANGUN DI SANDBOX');
    expect(out).toContain('1800');
    expect(out).toMatch(/JANGAN `pnpm install`/);
    expect(out).toMatch(/JANGAN menjalankan suite tes repo/);
    // The tiebreak must pick the *freshest* owed head, not the oldest: a
    // payload-less dispatch fires the moment a head turns green, so the newest
    // green head is the one that asked for this run. With "oldest green" the
    // gate kept choosing a stale PR (a big diff) and starved the head that had
    // just triggered it (PR #837 review of SDLC 18).
    expect(out).toContain('paling baru hijau');
    expect(out).not.toContain('paling lama hijau');
    // A single target and a bounded investigation, so a large diff cannot burn
    // the whole budget before a review is posted.
    expect(out).toMatch(/jangan meninjau lebih dari satu PR/);
    expect(out).toContain('BATAS PENELUSURAN — WAJIB');
    // The investigation cap is concrete and self-checked (count your own
    // terminal commands): a soft "be brief" was ignored — a run spent 182
    // commands / 36 min and never posted before the 1800s ceiling.
    expect(out).toMatch(/Setelah \*\*30 perintah\*\*/);
    expect(out).toMatch(/Jangan pernah melewati 30 perintah/);
  });

  it.skipIf(!hasPy)(
    'gives the triage owner an explicit runner target and a fail-closed rule',
    () => {
      // #1199 root cause: the agent cannot read the KV mailbox (no API key), and
      // the old fallback picked the newest unanswered issue. Three concurrent runs
      // then triaged the same issue. The prompt must use the runner-injected block
      // or the native event payload, and must stop rather than guess.
      const out = newPrompt(
        'SDLC 15',
        `Header\n\n${FOOTER}\n\nPERILAKU SASARAN (level agentic)\nOLD`
      );
      expect(out).toContain('SASARAN (WAJIB — TARGET EKSPLISIT)');
      expect(out).toContain('## Dispatch Target');
      expect(out).toContain('tak ada target dispatch');
      expect(out).toMatch(/jangan menebak/i);
      expect(out).toMatch(/jangan men-triase lebih dari satu issue/i);
      expect(out).toContain('klaim dilakukan proses runner');
      expect(out).toContain('BATAS SASARAN');
      expect(out).toContain('dispatch_id');
      // The old GitHub candidate search is gone: it is the source of the shared
      // newest-issue choice when three payload-less runs start together.
      expect(out).not.toContain('-f page=2');
      expect(out).not.toContain('Ini hanya inferensi cadangan');
      expect(out).not.toContain('TIDAK mewarisi `$AUTOMATION_*`');
      // Pre-write recheck is the second line of defence if two runs ever overlap.
      expect(out).toContain('SEBELUM MENULIS');
      expect(out).toMatch(/sudah dijawab/);
    }
  );

  it.skipIf(!hasPy)('forbids the review gate from calling its verdict the final word', () => {
    // The owner asked (2026-11-12, on PR #1033): the gate's verdict is a
    // recommendation, not the last word — merge stays with the maintainer.
    // A body section titled "Gerbang tinjau — putusan akhir" reads as if the
    // bot had decided, so the phrase must never be produced. Pin both halves:
    // the forbidden wording is absent, and the replacement rule is present.
    const out = newPrompt(
      'SDLC 18',
      `Header\n\n${FOOTER}\n\nPERILAKU SASARAN (level agentic)\nOLD`
    );
    expect(out).not.toMatch(/putusan akhir/i);
    expect(out).not.toMatch(/keputusan akhir/i);
    expect(out).toContain('BAHASA — PUTUSANMU REKOMENDASI, BUKAN KATA TERAKHIR');
    expect(out).toContain('## Gerbang tinjau — putusan (head <sha>)');
    // The rule is fleet-wide, not gate-only: it rides in the shared BODY_BLOCK
    // that every automation's prompt gains, so a non-gate automation (e.g. the
    // verifier that titled a comment "putusan akhir") is bound by it too.
    const other = newPrompt(
      'SDLC 05',
      `Header\n\n${FOOTER}\n\nPERILAKU SASARAN (level agentic)\nOLD`
    );
    expect(other).toContain('BAHASA — JANGAN MENGAKUI WEWENANG YANG BUKAN MILIKMU');
    expect(other).not.toMatch(/putusan akhir/i);
  });

  it.skipIf(!hasPy)(
    'resolves the CI-gate rule against the priority-ceiling correction (#1054)',
    () => {
      // The two rules contradicted each other: "a red check -> just
      // REQUEST_CHANGES" told the gate to ask for a change, while the priority
      // correction told it to fix the label itself. `Issue label sync` is not a
      // required check (ruleset 19429529: Build/Lint/Tests/Security/E2E/PR
      // template reminder), so its red does not block dispatch and its fix — the
      // label write — is the gate's own. Pin both halves of the carve-out.
      const out = newPrompt(
        'SDLC 18',
        `Header\n\n${FOOTER}\n\nPERILAKU SASARAN (level agentic)\nOLD`
      );
      // The CI paragraph names the exception rather than leaving "just
      // REQUEST_CHANGES" as the unqualified rule.
      expect(out).toMatch(/Pengecualian — `Issue label sync` merah/);
      expect(out).toMatch(/bukan check wajib/);
      // The priority paragraph states it is the single exception, so the two
      // paragraphs agree instead of contradicting.
      expect(out).toMatch(/Inilah pengecualian tunggal pada aturan GERBANG CI/);
    }
  );
});

// The EXTRACT mode archives the fleet source that only lives in the automation
// API. Two defects found in review (issue #933) are pinned here so they cannot
// come back: a relative destination wrote nothing, and two automation names
// could slugify to one directory.
describe('deploy-sdlc-agents.py --EXTRACT', () => {
  const hasPy = spawnSync('python3', ['--version']).status === 0;
  const PY_HEAD = [
    'import importlib.util, sys, os, json, tempfile',
    'spec = importlib.util.spec_from_file_location("d", sys.argv[1])',
    'm = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(m)',
  ].join('\n');

  const runDriver = (body: string): unknown => {
    const r = spawnSync('python3', ['-c', `${PY_HEAD}\n${body}`, DEPLOY], {
      encoding: 'utf8',
    });
    const line = r.stdout.split('\n').find((l) => l.startsWith('RESULT '));
    if (!line) throw new Error(`no RESULT line: ${r.stdout}\n${r.stderr}`);
    return JSON.parse(line.slice('RESULT '.length));
  };

  it.skipIf(!hasPy)(
    'writes the archive for a relative destination and still refuses a path escape',
    () => {
      // `EXTRACT=fleet-source` is relative. The guard compared a relative
      // `target` against an absolute root, so every member failed the prefix
      // test: the archive came out empty while the report claimed success.
      const result = runDriver(
        [
          'work = tempfile.mkdtemp()',
          'os.chdir(work)',
          'members = {"main.py": b"print(1)\\n", "prompt.txt": b"p", "../evil": b"boom"}',
          'rep = m.extract_one("rel-out", "SDLC 01", "sdlc-01", members)',
          'written = sorted(os.path.relpath(os.path.join(r, f), work)',
          '                 for r, _, fs in os.walk(work) for f in fs)',
          'print("RESULT " + json.dumps({"written": written, "members": sorted(rep["members"])}))',
        ].join('\n')
      ) as { written: string[]; members: string[] };

      expect(result.written).toContain('rel-out/sdlc-01/main.py');
      expect(result.written).toContain('rel-out/sdlc-01/prompt.txt');
      // The escape is neither written nor reported as an archived member.
      expect(result.written.some((p) => p.includes('evil'))).toBe(false);
      expect(result.members).not.toContain('../evil');
    }
  );

  it.skipIf(!hasPy)('gives colliding automation names their own directory', () => {
    // "SDLC 01 · Bug" and "SDLC 01 Bug" slugify alike. Sharing a directory made
    // them overwrite each other and report the same runner_digest, faking the
    // shared runner this report exists to check.
    const result = runDriver(
      [
        'autos = [{"id": "a1", "name": "SDLC 01 \\u00b7 Bug"}, {"id": "a2", "name": "SDLC 01 Bug"}]',
        'm.req = lambda method, path, raw=False: {"automations": autos}',
        'm.tarball_members = lambda aid: {"main.py": b"x", "prompt.txt": b"y"}',
        'dest = tempfile.mkdtemp()',
        'm.extract(dest)',
        'print("RESULT " + json.dumps({"dirs": sorted(os.listdir(dest))}))',
      ].join('\n')
    ) as { dirs: string[] };

    expect(result.dirs).toEqual(['manifest.json', 'sdlc-01-bug', 'sdlc-01-bug-2']);
  });
});

describe('issue-triage-bridge.sh', () => {
  const labeledEvent = (sender: string, label: string) =>
    JSON.stringify({
      action: 'labeled',
      sender: { login: sender },
      label: { name: label },
      issue: { number: 818, labels: [{ name: 'bug' }, { name: 'priority:high' }] },
    });

  // The sweep checkpoint is a hash of the issue body plus the non-fleet comments
  // (author + `updated_at` + body), serialized as two compact JSON lines exactly
  // as the script pipes them to `sha256sum` — including the trailing newline of
  // each line, so a body that only gains a trailing newline hashes differently.
  const signal = (body: string, nonfleet = '') => {
    const line1 = JSON.stringify({ body });
    const line2 = nonfleet
      ? JSON.stringify([{ login: 'reporter', updated: '2026-01-01T00:00:00Z', body: nonfleet }])
      : '[]';
    return createHash('sha256').update(`${line1}\n${line2}\n`).digest('hex').slice(0, 16);
  };
  const sweepMarker = (n: number, sig: string, run = '') =>
    `<!-- triage-bridge-sweep:${n}:${sig}:${run} -->`;

  it('dispatches the triage owner when a bot applies a type label', () => {
    const { calls, out, kv } = runBridge(
      { GH_STUB_ISSUE_LABELS: 'bug+priority:high' },
      ['--stdin'],
      labeledEvent('cipansor-bot', 'bug')
    );
    expect(calls).toContain('DISPATCH');
    expect(calls).toContain('/dispatch');
    expect(out).toContain('Dispatched the triage owner for #818');
    // The checkpoints go to the KV store, not to comments: a marker comment
    // renders empty and notifies every subscriber (the noise this fixes).
    expect(calls).not.toContain('POST_MARKER');
    expect(kv['triage-state-818']).toMatchObject({ state: 'bug+priority:high' });
    expect(kv['triage-sweep-818']).toMatchObject({ run: 'run-1' });
  });

  it('records the dispatch target in KV, because POST /dispatch has no body', () => {
    // The run cannot see the issue number in the dispatch body (the endpoint
    // has no request body). The bridge writes `triage-target-<n>` before the
    // dispatch so the agent can triage exactly that issue (#1191).
    const { kv } = runBridge(
      { GH_STUB_ISSUE_LABELS: 'bug+priority:high' },
      ['--stdin'],
      labeledEvent('cipansor-bot', 'bug')
    );
    expect(kv['triage-target-818']).toMatchObject({ issue: 818, reason: 'labeled' });
    // #1199: the dispatch id is what lets the runner's claim and the bridge's
    // checkpoint be matched; it must be present before the run starts.
    const target = kv['triage-target-818'] as { dispatch_id?: string };
    expect(target.dispatch_id).toMatch(/^[0-9]+-[0-9]+-[0-9]+$/);
    expect(kv['triage-run-run-1']).toMatchObject({
      target_key: 'triage-target-818',
      issue: 818,
      dispatch_id: target.dispatch_id,
    });
  });

  it('does not dispatch a label while this issue already has a run in flight', () => {
    // The triage owner changes priority/status as it works; that label write is
    // a bot's, so without this guard it wakes a second blind run (#1169/#1168).
    const { calls, out } = runBridge(
      {
        GH_STUB_ISSUE_LABELS: 'bug+priority:high',
        KV_SEED: { 'triage-sweep-818': { signal: 'sig', run: 'run-live' } },
        CURL_STUB_RUNS: '{"runs":[{"id":"run-live","status":"RUNNING"}]}',
      },
      ['--stdin'],
      labeledEvent('cipansor-bot', 'bug')
    );
    expect(calls).not.toContain('DISPATCH');
    expect(out).toContain('already has run run-live in flight');
  });

  it('dispatches when a bot applies a priority label', () => {
    const { calls } = runBridge(
      { GH_STUB_ISSUE_LABELS: 'bug+priority:high' },
      ['--stdin'],
      labeledEvent('cipansor-bot', 'priority:high')
    );
    expect(calls).toContain('DISPATCH');
  });

  // #1054: `Gerbang tinjau PR` (SDLC 18) corrects an issue's priority when a
  // PR's priority exceeds the ceiling, then records the correction under
  // `triage-gate-<n>`. That label write is a bot's, so without reading the
  // record the `labeled` path would wake the triage owner to re-judge a priority
  // the gate already decided with evidence.
  it("does not dispatch triage when the label matches the gate's correction (#1054)", () => {
    const now = Math.floor(Date.now() / 1000);
    const { calls, out, kv } = runBridge(
      {
        GH_STUB_ISSUE_LABELS: 'bug+priority:critical',
        KV_SEED: { 'triage-gate-818': { state: 'bug+priority:critical', at: now } },
      },
      ['--stdin'],
      labeledEvent('cipansor-bot', 'priority:critical')
    );
    expect(calls).not.toContain('DISPATCH');
    expect(out).toContain("carries the gate's correction");
    // The state is adopted so the next sweep does not read it as a change either.
    expect(kv['triage-state-818']).toMatchObject({ state: 'bug+priority:critical' });
  });

  it("dispatches on a later label that differs from the gate's correction (#1054)", () => {
    const now = Math.floor(Date.now() / 1000);
    const { calls } = runBridge(
      {
        GH_STUB_ISSUE_LABELS: 'bug+priority:high',
        KV_SEED: { 'triage-gate-818': { state: 'bug+priority:critical', at: now } },
      },
      ['--stdin'],
      labeledEvent('cipansor-bot', 'priority:high')
    );
    expect(calls).toContain('DISPATCH');
  });

  it('ignores a stale gate correction, dispatching the fresh label (#1054)', () => {
    // A record older than BURST_WINDOW is not the correction answering this
    // label: a genuine later change is a fresh response and dispatches.
    const old = Math.floor(Date.now() / 1000) - 100000;
    const { calls } = runBridge(
      {
        GH_STUB_ISSUE_LABELS: 'bug+priority:critical',
        KV_SEED: { 'triage-gate-818': { state: 'bug+priority:critical', at: old } },
      },
      ['--stdin'],
      labeledEvent('cipansor-bot', 'priority:critical')
    );
    expect(calls).toContain('DISPATCH');
  });

  it('ignores a label a person applied', () => {
    const { calls } = runBridge(
      { GH_STUB_ISSUE_LABELS: 'bug+priority:high' },
      ['--stdin'],
      labeledEvent('adminypc', 'bug')
    );
    expect(calls).not.toContain('DISPATCH');
  });

  it('ignores a status label the labeler also sets', () => {
    const { calls } = runBridge(
      { GH_STUB_ISSUE_LABELS: 'bug+priority:high' },
      ['--stdin'],
      labeledEvent('cipansor-bot', 'ready')
    );
    expect(calls).not.toContain('DISPATCH');
  });

  // #1083: a `ready`/`in-progress` issue is out of triage scope. The labeler
  // applies type+priority+status in one burst, so without this guard a `ready`
  // issue's own type label would re-dispatch the triage owner right after it was
  // queued. A maintainer's `@cipansor-bot` mention is the one way back in.
  it('refuses to triage a label on an `in-progress` issue (#1083)', () => {
    const { calls, out } = runBridge(
      { GH_STUB_ISSUE_LABELS: 'bug+priority:high', GH_STUB_STATUS_LABELS: 'in-progress' },
      ['--stdin'],
      labeledEvent('cipansor-bot', 'bug')
    );
    expect(calls).not.toContain('DISPATCH');
    expect(out).toContain('triage is closed until a maintainer mentions');
  });

  it('refuses to triage a label on a `ready` issue (#1083)', () => {
    const { calls } = runBridge(
      { GH_STUB_ISSUE_LABELS: 'bug+priority:high', GH_STUB_STATUS_LABELS: 'ready' },
      ['--stdin'],
      labeledEvent('cipansor-bot', 'priority:high')
    );
    expect(calls).not.toContain('DISPATCH');
  });

  it('triages a `ready` issue again when a maintainer mentions the bot (#1083)', () => {
    const { calls } = runBridge(
      { GH_STUB_ISSUE_LABELS: 'bug+priority:high', GH_STUB_STATUS_LABELS: 'ready' },
      ['--comment'],
      commentEvent('adminypc', {
        body: '@cipansor-bot tolong perbaiki prioritasnya',
        assoc: 'MEMBER',
      })
    );
    expect(calls).toContain('DISPATCH');
  });

  // #1084: the event-driven paths. Before them, only the hourly sweep noticed
  // new activity, and its cap left a maintainer's reply waiting hours behind
  // ~40 candidates.
  const commentEvent = (
    login: string,
    opts: { pr?: boolean; body?: string; assoc?: string } = {}
  ) =>
    JSON.stringify({
      action: 'created',
      sender: { login },
      issue: { number: 818, pull_request: opts.pr ? { url: 'x' } : null },
      comment: {
        body: opts.body ?? 'terima kasih, saya jawab',
        author_association: opts.assoc ?? 'NONE',
      },
    });
  const editedEvent = (login: string) =>
    JSON.stringify({
      action: 'edited',
      sender: { login },
      issue: { number: 818, pull_request: null },
      changes: { body: { from: 'a' } },
    });

  it('dispatches triage on a new non-fleet comment (#1084)', () => {
    const { calls, out } = runBridge({}, ['--comment'], commentEvent('adminypc'));
    expect(calls).toContain('DISPATCH');
    expect(out).toContain('Dispatched the triage owner for #818');
  });

  it('dispatches triage on an edited issue body (#1084)', () => {
    const { calls } = runBridge({}, ['--edited'], editedEvent('adminypc'));
    expect(calls).toContain('DISPATCH');
  });

  it('ignores a comment posted by the fleet, so the loop stays closed (#1084)', () => {
    for (const login of ['cipansor-bot', 'github-actions[bot]', 'some-app[bot]']) {
      const { calls } = runBridge({}, ['--comment'], commentEvent(login));
      expect(calls, login).not.toContain('DISPATCH');
    }
  });

  it('ignores a body edit made by the fleet (#1084)', () => {
    const { calls } = runBridge({}, ['--edited'], editedEvent('github-actions[bot]'));
    expect(calls).not.toContain('DISPATCH');
  });

  it('ignores activity on a pull request (#1084)', () => {
    const { calls, out } = runBridge({}, ['--comment'], commentEvent('adminypc', { pr: true }));
    expect(calls).not.toContain('DISPATCH');
    expect(out).toContain('is a pull request');
  });

  it('refuses activity on a `ready`/`in-progress` issue unless a maintainer mentions the bot (#1083)', () => {
    for (const status of ['ready', 'in-progress']) {
      const { calls } = runBridge(
        { GH_STUB_STATUS_LABELS: status },
        ['--comment'],
        commentEvent('adminypc')
      );
      expect(calls, status).not.toContain('DISPATCH');
    }
    const { calls } = runBridge(
      { GH_STUB_STATUS_LABELS: 'in-progress' },
      ['--comment'],
      commentEvent('adminypc', {
        body: '@cipansor-bot mohon tinjau ulang tipe issue ini',
        assoc: 'MEMBER',
      })
    );
    expect(calls).toContain('DISPATCH');
  });

  it('does not let a non-maintainer mention open the gate (#1083)', () => {
    const { calls } = runBridge(
      { GH_STUB_STATUS_LABELS: 'ready' },
      ['--comment'],
      commentEvent('someone', { body: '@cipansor-bot tolong', assoc: 'NONE' })
    );
    expect(calls).not.toContain('DISPATCH');
  });

  it('collapses a burst of comments on one issue to one dispatch (#1084)', () => {
    const now = Math.floor(Date.now() / 1000);
    const { calls, out } = runBridge(
      { KV_SEED: { 'triage-activity-818': { at: now } } },
      ['--comment'],
      commentEvent('adminypc')
    );
    expect(calls).not.toContain('DISPATCH');
    expect(out).toContain('burst collapsed');
  });

  it('triages a `stale` issue on new activity, since it is not a lifecycle end (#1084)', () => {
    const { calls } = runBridge(
      { GH_STUB_STATUS_LABELS: 'stale' },
      ['--comment'],
      commentEvent('adminypc')
    );
    expect(calls).toContain('DISPATCH');
  });

  it('triages a `blocked` issue on new activity, since only ready/in-progress are exempt (#1083)', () => {
    const { calls } = runBridge(
      { GH_STUB_STATUS_LABELS: 'blocked' },
      ['--comment'],
      commentEvent('adminypc')
    );
    expect(calls).toContain('DISPATCH');
  });

  it('ignores a comment on a closed issue, which has no lifecycle label left (#1083)', () => {
    // A comment can still arrive on a closed issue: the workflow subscribes to
    // `issue_comment.created`, and the cleanup removes `ready`/`in-progress` on
    // close, so a label-only gate would see no lifecycle label and re-triage
    // finished work. The state read closes that hole.
    const { calls, out } = runBridge(
      { GH_STUB_ACTIVITY_SNAPSHOT: 'closed' },
      ['--comment'],
      commentEvent('reporter')
    );
    expect(calls).not.toContain('DISPATCH');
    expect(out).toContain('closed');
  });

  it('does not collapse a maintainer mention behind a recent reporter comment (#1083)', () => {
    // The burst key holds only a time: a reporter comment that ran a moment
    // earlier would collapse the maintainer's deliberate correction. The mention
    // must be dispatched whatever the key says.
    const now = Math.floor(Date.now() / 1000);
    const { calls, out } = runBridge(
      {
        KV_SEED: { 'triage-activity-818': { at: now } },
        GH_STUB_STATUS_LABELS: 'ready',
      },
      ['--comment'],
      commentEvent('adminypc', {
        body: '@cipansor-bot ubah prioritasnya',
        assoc: 'MEMBER',
      })
    );
    expect(calls).toContain('DISPATCH');
    expect(out).not.toContain('burst collapsed');
  });

  it('still collapses a reporter comment that follows a mention (#1083)', () => {
    // The mention is not collapsed, but it records its own time, so an ordinary
    // comment right after it collapses as usual.
    const now = Math.floor(Date.now() / 1000);
    const { calls, out } = runBridge(
      { KV_SEED: { 'triage-activity-818': { at: now } } },
      ['--comment'],
      commentEvent('reporter')
    );
    expect(calls).not.toContain('DISPATCH');
    expect(out).toContain('burst collapsed');
  });

  it('recovers a maintainer mention deferred on an `in-progress` issue (#1083)', () => {
    // The mention defers while the pool is full; the sweep excludes `in-progress`
    // and the recovery pass refused it too, so the checkpoint would be stranded
    // and the mention never triaged. The `mention` flag on the checkpoint is what
    // lets the recovery pass re-enter the issue. Round-trip: defer, then recover.
    const deferred = runBridge(
      {
        GH_STUB_STATUS_LABELS: 'in-progress',
        CURL_STUB_RUNS: '{"runs":[{"status":"RUNNING"}]}',
        MAX_INFLIGHT: '1',
      },
      ['--comment'],
      commentEvent('adminypc', {
        body: '@cipansor-bot perbaiki prioritasnya',
        assoc: 'MEMBER',
      })
    );
    expect(deferred.calls).not.toContain('DISPATCH');
    expect(deferred.kv['triage-sweep-818']).toMatchObject({ run: 'pending', mention: true });

    const recovered = runBridge(
      {
        KV_SEED: { 'triage-sweep-818': deferred.kv['triage-sweep-818'] },
        GH_STUB_STATE_LABELS: 'open bug in-progress',
        GH_STUB_BODY: 'triaged',
      },
      ['--recover-ready']
    );
    expect(recovered.calls).toContain('DISPATCH');
  });

  it('still refuses a plain deferred comment on an `in-progress` issue in recovery (#1083)', () => {
    // A plain comment's checkpoint carries no `mention` flag, so the recovery
    // pass must keep refusing the `in-progress` issue — only a maintainer's
    // mention re-enters one.
    const recovered = runBridge(
      {
        KV_SEED: { 'triage-sweep-818': { signal: signal('reporter'), run: 'pending' } },
        GH_STUB_STATE_LABELS: 'open bug in-progress',
        GH_STUB_BODY: 'reporter',
      },
      ['--recover-ready']
    );
    expect(recovered.calls).not.toContain('DISPATCH');
  });

  // #838: `label-guard` removes a protected label a person applied and applies
  // nothing in its place, leaving the issue with no type or no priority. The
  // guard cannot trigger the bridge through GitHub (its removal is made with the
  // automatic `GITHUB_TOKEN`, and GitHub starts no run for an event that token
  // creates), so `label-guard.yml` calls `--relabel` in the same run.
  it('dispatches the labeler when a guard revocation leaves no type or priority', () => {
    const { calls, out } = runBridge({ GH_STUB_LABELS_LIST: '' }, ['--relabel', '818']);
    expect(calls).toContain('DISPATCH');
    expect(calls).toContain('/dispatch');
    expect(out).toContain('Dispatched the triage owner for #818');
  });

  it('dispatches when only the priority was revoked and the type survives', () => {
    const { calls } = runBridge({ GH_STUB_LABELS_LIST: 'bug' }, ['--relabel', '818']);
    expect(calls).toContain('DISPATCH');
  });

  it('does not dispatch when a type and a priority survive the revocation', () => {
    const { calls, out } = runBridge({ GH_STUB_LABELS_LIST: 'bug+priority:high' }, [
      '--relabel',
      '818',
    ]);
    expect(calls).not.toContain('DISPATCH');
    expect(out).toContain('still holds a type and a priority');
  });

  it('treats refactor and security as types, so a priority+type set is not a gap', () => {
    // The old `case "$left"` used a prefix test: `priority:high+refactor` matched
    // `priority:*` and was read as having no type, because `refactor` and
    // `security` sort *after* `priority:` in the `+`-joined set. Membership is now
    // tested per element, so these sets keep their type and do not dispatch.
    for (const set of ['priority:high+refactor', 'priority:high+security']) {
      const { calls, out } = runBridge({ GH_STUB_LABELS_LIST: set }, ['--relabel', '818']);
      expect(calls, `set ${set}`).not.toContain('DISPATCH');
      expect(out).toContain('still holds a type and a priority');
    }
  });

  it('still dispatches when only the priority survives beside a type', () => {
    // The fix must not overcorrect: `refactor` alone (no priority) is still a gap.
    const { calls } = runBridge({ GH_STUB_LABELS_LIST: 'refactor' }, ['--relabel', '818']);
    expect(calls).toContain('DISPATCH');
  });

  it('records a pending checkpoint when a relabel dispatch fails, so the sweep retries', () => {
    // A failed dispatch must not be lost. Without a checkpoint the sweep compares
    // the signal with a stale or absent one and can read the issue as already
    // answered, so the failed dispatch never retries. The `pending` form (the same
    // the MAX_INFLIGHT deferral writes) names no run, so the next sweep dispatches
    // it. The relabel response is tracked in its own slot, so a relabel dispatch
    // cannot overwrite a type-conflict one (#838 follow-up).
    const { out, kv } = runBridge({ GH_STUB_LABELS_LIST: '', CURL_STUB_CODE: '503' }, [
      '--relabel',
      '818',
    ]);
    expect(out).toContain('relabel dispatch failed');
    expect(kv['triage-sweep-818']).toMatchObject({ extra: { relabel: 'pending' } });
  });

  it('retries a pending relabel checkpoint on the next sweep', () => {
    // The checkpoint the failed relabel wrote: `pending` is not a finished form,
    // so the sweep dispatches it instead of reading it as already answered.
    const { calls } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: '',
        KV_SEED: {
          'triage-sweep-818': { signal: signal(''), run: '', extra: { relabel: 'pending' } },
        },
      },
      ['--sweep']
    );
    expect(calls).toContain('DISPATCH');
  });

  it('does not dispatch a relabel for a closed issue', () => {
    const { calls, out } = runBridge({ GH_STUB_LABELS_LIST: '', GH_STUB_ISSUE_STATE: 'closed' }, [
      '--relabel',
      '818',
    ]);
    expect(calls).not.toContain('DISPATCH');
    expect(out).toContain('closed');
  });

  // #838 follow-up: a person who removes the bot's type while holding another
  // type is changing the type. Restoring the old one would leave two types, which
  // `issue-label-sync` refuses, so the guard declines and signals the workflow,
  // which calls this mode to dispatch the triage owner — the taxonomy's owner.
  it('dispatches the triage owner when a type change leaves a conflicting type', () => {
    const { calls, out } = runBridge({ GH_STUB_LABELS_LIST: 'enhancement' }, [
      '--type-conflict',
      '818',
      'bug',
    ]);
    expect(calls).toContain('DISPATCH');
    expect(out).toContain('Dispatched the triage owner for #818');
  });

  it('does not dispatch a type conflict when the declined type is back', () => {
    const { calls, out } = runBridge({ GH_STUB_LABELS_LIST: 'bug' }, [
      '--type-conflict',
      '818',
      'bug',
    ]);
    expect(calls).not.toContain('DISPATCH');
    expect(out).toContain('again');
  });

  it('does not dispatch a type conflict when the issue has no type left', () => {
    // No type at all is the `--relabel` path's job, not this one's.
    const { calls, out } = runBridge({ GH_STUB_LABELS_LIST: '' }, [
      '--type-conflict',
      '818',
      'bug',
    ]);
    expect(calls).not.toContain('DISPATCH');
    expect(out).toContain('no type');
  });

  it('does not dispatch a type conflict for a closed issue', () => {
    const { calls } = runBridge(
      { GH_STUB_LABELS_LIST: 'enhancement', GH_STUB_ISSUE_STATE: 'closed' },
      ['--type-conflict', '818', 'bug']
    );
    expect(calls).not.toContain('DISPATCH');
  });

  it('does not collapse a type conflict behind a recent relabel dispatch', () => {
    // #838 follow-up: a revocation can dispatch `--relabel` (a missing priority)
    // and a type change can follow within the burst window. They are different
    // responses — the relabel fills a gap, the conflict reconciles a type — so the
    // relabel's burst key must not collapse the conflict, or the wrong type
    // survives and `issue-label-sync` fails the closing PR's sync.
    const { calls } = runBridge(
      {
        GH_STUB_LABELS_LIST: 'enhancement',
        KV_SEED: { 'triage-unlabeled-818': { at: Math.floor(Date.now() / 1000) } },
      },
      ['--type-conflict', '818', 'bug']
    );
    expect(calls).toContain('DISPATCH');
  });

  it('collapses a type-conflict burst to one dispatch per issue', () => {
    // The conflict's own burst: a person who removes several bot labels signals a
    // conflict for each, and the guard's concurrency group is per label, so the
    // runs race. The collapse is keyed on the issue and the burst window.
    const { calls, out } = runBridge(
      {
        GH_STUB_LABELS_LIST: 'enhancement',
        KV_SEED: { 'triage-conflict-818': { at: Math.floor(Date.now() / 1000) } },
      },
      ['--type-conflict', '818', 'bug']
    );
    expect(calls).not.toContain('DISPATCH');
    expect(out).toContain('burst collapsed');
  });

  it('records a pending checkpoint when it defers a type conflict, so the sweep recovers it', () => {
    // A deferred conflict must not be lost. It goes in its own `extra.conflict`
    // slot — a `pending` marker the sweep and `--recover-ready` both read — so it
    // neither clobbers nor is clobbered by a relabel run on the same issue.
    const { calls, kv } = runBridge(
      {
        GH_STUB_LABELS_LIST: 'enhancement',
        CURL_STUB_RUNS: '{"runs":[{"status":"RUNNING"}]}',
        MAX_INFLIGHT: '1',
      },
      ['--type-conflict', '818', 'bug']
    );
    expect(calls).not.toContain('DISPATCH');
    expect(kv['triage-sweep-818']).toMatchObject({ extra: { conflict: 'pending' } });
  });

  it('keeps a relabel run and a conflict run in separate slots on one issue', () => {
    // #838 follow-up: a revocation can dispatch `--relabel` and a type change can
    // dispatch `--type-conflict` for the same issue. They share one checkpoint, so
    // each response is recorded in its own slot — the later write must not drop
    // the earlier run, or the sweep would finalise the issue while a run is still
    // unread.
    const first = runBridge({ GH_STUB_LABELS_LIST: '', CURL_STUB_RUN_ID: 'relabel-run' }, [
      '--relabel',
      '818',
    ]);
    expect(first.kv['triage-sweep-818']).toMatchObject({ extra: { relabel: 'relabel-run' } });

    const second = runBridge(
      {
        GH_STUB_LABELS_LIST: 'enhancement',
        CURL_STUB_RUN_ID: 'conflict-run',
        KV_SEED: { 'triage-sweep-818': first.kv['triage-sweep-818'] },
      },
      ['--type-conflict', '818', 'bug']
    );
    expect(second.kv['triage-sweep-818']).toMatchObject({
      extra: { relabel: 'relabel-run', conflict: 'conflict-run' },
    });
  });

  it('retries a failed side run even after another run on the issue completed', () => {
    // The checkpoint names two runs: a conflict run that FAILED and a relabel run
    // that COMPLETED. The sweep must re-dispatch the failed one, not read the
    // completed run and mark the issue done.
    const { calls, out } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'triaged',
        KV_SEED: {
          'triage-sweep-818': {
            signal: signal('triaged'),
            run: '',
            extra: { conflict: 'conflict-run', relabel: 'relabel-run' },
          },
        },
        CURL_STUB_RUNS:
          '{"runs":[{"id":"conflict-run","status":"FAILED"},{"id":"relabel-run","status":"COMPLETED"}]}',
      },
      ['--sweep']
    );
    expect(calls).toContain('DISPATCH');
    expect(out).toContain('side run conflict-run did not complete');
  });

  it('leaves the issue in flight while a side run is still running', () => {
    const { calls } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'triaged',
        KV_SEED: {
          'triage-sweep-818': {
            signal: signal('triaged'),
            run: '',
            extra: { conflict: 'conflict-run' },
          },
        },
        CURL_STUB_RUNS: '{"runs":[{"id":"conflict-run","status":"RUNNING"}]}',
      },
      ['--sweep']
    );
    expect(calls).not.toContain('DISPATCH');
  });

  it('finalises the checkpoint once every side run has completed', () => {
    const { calls, kv } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'triaged',
        KV_SEED: {
          'triage-sweep-818': {
            signal: signal('triaged'),
            run: '',
            extra: { conflict: 'conflict-run' },
          },
        },
        CURL_STUB_RUNS: '{"runs":[{"id":"conflict-run","status":"COMPLETED"}]}',
      },
      ['--sweep']
    );
    expect(calls).not.toContain('DISPATCH');
    expect(kv['triage-sweep-818']).toEqual({ signal: signal('triaged'), run: '' });
  });

  it('keeps a conflict slot when the label path writes the main slot', () => {
    // #838 follow-up: the label path (`--stdin`) and the side responses share one
    // checkpoint, because a label change does not move `activity_signal`. A main
    // write must not drop a side slot the sweep still has to read — else a bot
    // label applied after a type conflict erases the conflict run and the wrong
    // type is never reconciled. The reviewer's "checkpoint konflik tertimpa run
    // pelabelan": whichever response writes last must preserve the other's slot.
    const { kv } = runBridge(
      {
        GH_STUB_ISSUE_LABELS: 'enhancement+priority:high',
        GH_STUB_BODY: 'triaged',
        CURL_STUB_RUN_ID: 'labeler-run',
        KV_SEED: {
          'triage-sweep-818': { signal: signal('triaged'), run: '', extra: { conflict: 'c1' } },
        },
      },
      ['--stdin'],
      labeledEvent('cipansor-bot', 'priority:high')
    );
    expect(kv['triage-sweep-818']).toMatchObject({
      run: 'labeler-run',
      extra: { conflict: 'c1' },
    });
  });

  it('recovers a conflict a labeling run did not overwrite', () => {
    // The reviewer's sequence on one issue: a type conflict dispatches, then a
    // bot label dispatches (the labeling run), then the sweep runs. The labeling
    // run must keep the conflict slot, so the sweep still sees the failed
    // conflict and re-dispatches — the recovery the point asked to prove.
    const conflict = runBridge({ GH_STUB_LABELS_LIST: 'enhancement' }, [
      '--type-conflict',
      '818',
      'bug',
    ]);
    expect(conflict.kv['triage-sweep-818']).toMatchObject({ extra: { conflict: 'run-1' } });

    const labeled = runBridge(
      {
        GH_STUB_ISSUE_LABELS: 'enhancement+priority:high',
        GH_STUB_BODY: '',
        CURL_STUB_RUN_ID: 'labeler-run',
        KV_SEED: { 'triage-sweep-818': conflict.kv['triage-sweep-818'] },
      },
      ['--stdin'],
      labeledEvent('cipansor-bot', 'priority:high')
    );
    expect(labeled.kv['triage-sweep-818']).toMatchObject({
      run: 'labeler-run',
      extra: { conflict: 'run-1' },
    });

    const swept = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: '',
        KV_SEED: { 'triage-sweep-818': labeled.kv['triage-sweep-818'] },
        CURL_STUB_RUNS:
          '{"runs":[{"id":"run-1","status":"FAILED"},{"id":"labeler-run","status":"COMPLETED"}]}',
      },
      ['--sweep']
    );
    expect(swept.calls).toContain('DISPATCH');
    expect(swept.out).toContain('side run run-1 did not complete');
  });

  it('does not carry a retried side slot into the sweep’s own re-dispatch', () => {
    // The sweep re-dispatches the triage owner to retry a failed slot; that run
    // supersedes the slot, so the sweep clears it. Keeping it would make every
    // later sweep re-read the same failed run and re-dispatch forever.
    const { kv } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'triaged',
        CURL_STUB_RUN_ID: 'sweep-run',
        KV_SEED: {
          'triage-sweep-818': {
            signal: signal('triaged'),
            run: '',
            extra: { conflict: 'c1' },
          },
        },
        CURL_STUB_RUNS: '{"runs":[{"id":"c1","status":"FAILED"}]}',
      },
      ['--sweep']
    );
    expect(kv['triage-sweep-818']).toMatchObject({ run: 'sweep-run' });
    expect(kv['triage-sweep-818']).not.toHaveProperty('extra');
  });

  it('keeps a side slot when the main writer records a deferred `pending`', () => {
    // The reviewer's "penulisan ulang pending menghapus slot sisi": when the main
    // writer rewrites the checkpoint as a deferral (`pending`), it must keep a
    // side slot the sweep still has to read. Here the label path defers because
    // the pool is full, and a conflict slot is already on the issue.
    const { kv } = runBridge(
      {
        GH_STUB_ISSUE_LABELS: 'enhancement+priority:high',
        GH_STUB_BODY: 'triaged',
        KV_SEED: {
          'triage-sweep-818': { signal: signal('triaged'), run: '', extra: { conflict: 'c1' } },
        },
        CURL_STUB_RUNS: '{"runs":[{"status":"RUNNING"}]}',
        MAX_INFLIGHT: '1',
      },
      ['--stdin'],
      labeledEvent('cipansor-bot', 'priority:high')
    );
    expect(kv['triage-sweep-818']).toMatchObject({
      run: 'pending',
      extra: { conflict: 'c1', pending: 'label' },
    });
  });

  it('keeps a foreign `at` field when the side writer records a run', () => {
    const { kv } = runBridge(
      {
        GH_STUB_LABELS_LIST: '',
        CURL_STUB_RUN_ID: 'relabel-run',
        KV_SEED: {
          'triage-sweep-818': { signal: signal(''), run: 'pending', at: 1794493156 },
        },
      },
      ['--relabel', '818']
    );
    expect(kv['triage-sweep-818']).toMatchObject({
      extra: { relabel: 'relabel-run' },
      at: 1794493156,
    });
  });

  it('keeps a side slot a concurrent writer stored while the label path writes', () => {
    // #838 follow-up, the reviewer's "pelestarian slot belum atomik": the label
    // path (`--stdin`) and a side response run in *different* workflows and can
    // write the same checkpoint at once. A plain read-merge-write lets the slower
    // writer clobber the field the faster one just stored — the slot loss the
    // merge prevents, only moved to the interleaving. The write is conditional:
    // the label path's stale version gets a 409, it re-reads and re-merges, and
    // the conflict slot the concurrent writer stored survives.
    const sig = signal('triaged');
    const { kv, calls } = runBridge(
      {
        GH_STUB_ISSUE_LABELS: 'enhancement+priority:high',
        GH_STUB_BODY: 'triaged',
        CURL_STUB_RUN_ID: 'labeler-run',
        // The store the label path reads: the checkpoint, with no side slot yet.
        KV_SEED: { 'triage-sweep-818': { signal: sig, run: '' } },
        // A concurrent writer stores a conflict slot between that read and the
        // write. It bumps the version, so only a conditional write notices.
        CURL_STUB_KV_RACE_KEY: 'triage-sweep-818',
        CURL_STUB_KV_RACE_TO: JSON.stringify({ signal: sig, run: '', extra: { conflict: 'c1' } }),
        CURL_STUB_KV_RACE_ONCE: '1',
      },
      ['--stdin'],
      labeledEvent('cipansor-bot', 'priority:high')
    );
    expect(calls).toContain('DISPATCH');
    expect(kv['triage-sweep-818']).toMatchObject({
      run: 'labeler-run',
      extra: { conflict: 'c1' },
    });
  });

  it('keeps a main slot a concurrent writer stored while the side writer records', () => {
    // The mirror race: a `--relabel` side write races the label path's main
    // write. The side writer's stale version gets a 409, it re-reads and
    // re-merges, and the main `run` slot the concurrent writer stored survives
    // instead of being reset to the empty string the side writer had read.
    const sig = signal('');
    const { kv } = runBridge(
      {
        GH_STUB_LABELS_LIST: '',
        CURL_STUB_RUN_ID: 'relabel-run',
        KV_SEED: { 'triage-sweep-818': { signal: sig, run: '' } },
        CURL_STUB_KV_RACE_KEY: 'triage-sweep-818',
        CURL_STUB_KV_RACE_TO: JSON.stringify({ signal: sig, run: 'labeler-run' }),
        CURL_STUB_KV_RACE_ONCE: '1',
      },
      ['--relabel', '818']
    );
    expect(kv['triage-sweep-818']).toMatchObject({
      run: 'labeler-run',
      extra: { relabel: 'relabel-run' },
    });
  });

  it('gives up on a checkpoint that keeps moving, with a warning', () => {
    // A hot key — another workflow writing between every read and write — must
    // not spin forever. The conditional write is bounded; when the bound is
    // reached it leaves the store as the last writer left it and warns, so the
    // next sweep re-reads rather than the run hanging.
    const sig = signal('triaged');
    const { kv, out } = runBridge(
      {
        GH_STUB_ISSUE_LABELS: 'enhancement+priority:high',
        GH_STUB_BODY: 'triaged',
        CURL_STUB_RUN_ID: 'labeler-run',
        KV_SEED: { 'triage-sweep-818': { signal: sig, run: '' } },
        SWEEP_MARKER_CAS_MAX: '1',
        CURL_STUB_KV_RACE_KEY: 'triage-sweep-818',
        CURL_STUB_KV_RACE_TO: JSON.stringify({ signal: sig, run: 'other-run' }),
      },
      ['--stdin'],
      labeledEvent('cipansor-bot', 'priority:high')
    );
    expect(out).toContain('could not record the triage checkpoint on #818');
    expect(kv['triage-sweep-818']).toEqual({ signal: sig, run: 'other-run' });
  });

  it('collapses the guard’s removal burst to one relabel dispatch per issue', () => {
    // The guard removes one label per event, and its concurrency group is per
    // label, so the runs race. The collapse is keyed on the issue and the burst
    // window: a second relabel within the window is the same burst.
    const { calls, out } = runBridge(
      {
        GH_STUB_LABELS_LIST: 'bug',
        KV_SEED: { 'triage-unlabeled-818': { at: Math.floor(Date.now() / 1000) } },
      },
      ['--relabel', '818']
    );
    expect(calls).not.toContain('DISPATCH');
    expect(out).toContain('burst collapsed');
  });

  it('collapses a full-revocation burst even when no labels remain', () => {
    // The reported case (#836) is *every* label revoked: the resulting set is
    // empty, and the collapse must still hold or each event dispatches again.
    const { calls, out } = runBridge(
      {
        GH_STUB_LABELS_LIST: '',
        KV_SEED: { 'triage-unlabeled-818': { at: Math.floor(Date.now() / 1000) } },
      },
      ['--relabel', '818']
    );
    expect(calls).not.toContain('DISPATCH');
    expect(out).toContain('burst collapsed');
  });

  it('re-dispatches a relabel when the previous burst is older than the window', () => {
    // A genuine later revocation (a fresh hand-applied label removed after the
    // window) is a new response, not the same burst.
    const { calls } = runBridge(
      {
        GH_STUB_LABELS_LIST: '',
        KV_SEED: { 'triage-unlabeled-818': { at: 0 } },
      },
      ['--relabel', '818']
    );
    expect(calls).toContain('DISPATCH');
  });

  it('posts no comment at all, so no empty marker lands on the issue', () => {
    // Every checkpoint used to be an HTML marker comment, which renders as an
    // *empty* comment: it notified the issue's subscribers and left an
    // unreadable husk (2026-11-11: 153 of them). The bridge must create no
    // comment on any path.
    const { calls } = runBridge(
      { GH_STUB_ISSUE_LABELS: 'bug+priority:high', GH_STUB_BODY: 'triaged' },
      ['--stdin'],
      labeledEvent('cipansor-bot', 'bug')
    );
    expect(calls).toContain('DISPATCH');
    expect(calls).not.toContain('POST_MARKER');
    expect(calls).not.toContain('PATCH_BODY');
    expect(calls).not.toContain('POST /issues/818/comments');
    expect(calls).not.toContain(AI_FOOTER);
  });

  it('collapses the labeler’s burst to one dispatch per type+priority state', () => {
    // The state was recorded seconds ago, so a second label of the same burst
    // does not dispatch again.
    const { calls, out } = runBridge(
      {
        GH_STUB_ISSUE_LABELS: 'bug+priority:high',
        KV_SEED: {
          'triage-state-818': {
            state: 'bug+priority:high',
            at: Math.floor(Date.now() / 1000),
          },
        },
      },
      ['--stdin'],
      labeledEvent('cipansor-bot', 'priority:high')
    );
    expect(calls).not.toContain('DISPATCH');
    expect(out).toContain('burst collapsed');
  });

  it('re-dispatches when the issue returns to an old label state', () => {
    // The same state is recorded, but older than the burst window, so a fresh
    // move back to that state is a new response and dispatches again.
    const { calls } = runBridge(
      {
        GH_STUB_ISSUE_LABELS: 'bug+priority:high',
        KV_SEED: { 'triage-state-818': { state: 'bug+priority:high', at: 0 } },
      },
      ['--stdin'],
      labeledEvent('cipansor-bot', 'priority:high')
    );
    expect(calls).toContain('DISPATCH');
  });

  it('records no checkpoint when the label dispatch fails, so it retries', () => {
    const { calls, status, out, kv } = runBridge(
      { GH_STUB_ISSUE_LABELS: 'bug+priority:high', CURL_STUB_CODE: '503' },
      ['--stdin'],
      labeledEvent('cipansor-bot', 'bug')
    );
    expect(calls).not.toContain('POST_MARKER');
    expect(kv['triage-state-818']).toBeUndefined();
    expect(kv['triage-sweep-818']).toBeUndefined();
    expect(status).not.toBe(0);
    expect(out).toContain('failed (HTTP 503)');
  });

  it('records the sweep checkpoint after a label dispatch, so the sweep does not repeat it', () => {
    // Finding R265: the label path wrote only the state marker, so the next
    // sweep saw an empty checkpoint and dispatched the same activity again — two
    // dispatches for one label. The label path must also record the sweep
    // checkpoint of the activity it just answered.
    const { calls, kv } = runBridge(
      { GH_STUB_ISSUE_LABELS: 'bug+priority:high', GH_STUB_BODY: 'triaged' },
      ['--stdin'],
      labeledEvent('cipansor-bot', 'bug')
    );
    expect(calls).toContain('DISPATCH');
    expect(kv['triage-sweep-818']).toEqual({
      signal: signal('triaged'),
      run: 'run-1',

      run_kind: 'label',
      run_at: expect.any(Number),
    });
  });

  it('snapshots the signal before the label dispatch, so an edit during it is not lost', () => {
    // Finding R243: taking the signal *after* the dispatch folds an edit landing
    // in that window into the checkpoint, and no `issues.edited` event recovers
    // it. The checkpoint must hold the pre-dispatch signal; the edit then
    // differs from it and the next sweep dispatches.
    const { calls, kv } = runBridge(
      {
        GH_STUB_ISSUE_LABELS: 'bug+priority:high',
        GH_STUB_BODY: 'before',
        GH_STUB_BODY2: 'edited-during-dispatch',
      },
      ['--stdin'],
      labeledEvent('cipansor-bot', 'bug')
    );
    expect(calls).toContain('DISPATCH');
    // The checkpoint is the activity the label dispatch actually answered...
    expect(kv['triage-sweep-818']).toEqual({
      signal: signal('before'),
      run: 'run-1',
      run_kind: 'label',
      run_at: expect.any(Number),
    });
    // ...not the post-dispatch edit, which would have hidden it.
    expect(kv['triage-sweep-818']).not.toMatchObject({
      signal: signal('edited-during-dispatch'),
    });
  });

  it('skips an issue whose state read fails, instead of sweeping it', () => {
    // Finding R261: a failed state read left `state` empty, no `closed`/`ready`
    // pattern matched, and the issue was swept as if it were open.
    const { calls, out } = runBridge(
      { GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818', GH_STUB_READ_FAIL: 'state' },
      ['--sweep']
    );
    expect(calls).not.toContain('DISPATCH');
    expect(out).toContain('could not read #818');
  });

  it('skips an issue whose activity read fails, instead of dispatching an empty signal', () => {
    // Finding R270: `activity_signal` swallowed the error, so an empty pipe still
    // hashed to `e3b0c44298fc1c14` — a non-empty value that looked like a change
    // and dispatched an unchanged issue on every sweep.
    const { calls, out } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_STATE_LABELS: 'open bug priority:medium',
        GH_STUB_READ_FAIL: 'comments',
      },
      ['--sweep']
    );
    expect(calls).not.toContain('DISPATCH');
    expect(calls).not.toContain('POST_MARKER');
    expect(out).toContain('could not read the activity of #818');
  });

  it('dispatches a legacy issue whose body holds the summary but has no marker comment', () => {
    // #818: the triage summary lives in the body (`<!-- sdlc:triase -->`) and no
    // fleet comment exists. It must still be swept, not skipped forever.
    const { calls } = runBridge(
      { GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818', GH_STUB_BODY: 'summary' },
      ['--sweep']
    );
    expect(calls).toContain('DISPATCH');
    expect(calls).toContain('sweep-activity');
    expect(calls).not.toContain('POST_MARKER');
  });

  it('dispatches when the description changed since the checkpoint', () => {
    const { calls } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'edited',
        KV_SEED: { 'triage-sweep-818': { signal: signal('before'), run: '' } },
      },
      ['--sweep']
    );
    expect(calls).toContain('DISPATCH');
  });

  it('dispatches when only a trailing newline was added to the body', () => {
    // Finding R161: reading the body through `$(…)` strips trailing newlines, so
    // `A` and `A\n` hashed the same and the edit was missed. The body is read as
    // JSON and hashed straight from the pipe, so the two differ.
    expect(signal('A')).not.toBe(signal('A\n'));
    const { calls } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'A\n',
        KV_SEED: { 'triage-sweep-818': { signal: signal('A'), run: '' } },
      },
      ['--sweep']
    );
    expect(calls).toContain('DISPATCH');
  });

  it('does not dispatch when nothing changed since the checkpoint', () => {
    // The checkpoint stores the signal of the activity already answered, so an
    // unchanged issue is not re-dispatched — this is what keeps the loop closed.
    const { calls } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'same',
        KV_SEED: { 'triage-sweep-818': { signal: signal('same'), run: '' } },
      },
      ['--sweep']
    );
    expect(calls).not.toContain('DISPATCH');
  });

  it('does not dispatch on a fleet comment alone', () => {
    // The bot's own comment is excluded from the signal, so a bot reply never
    // re-triages the issue.
    const { calls } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'same',
        GH_STUB_NONFLEET: '',
        KV_SEED: { 'triage-sweep-818': { signal: signal('same', ''), run: '' } },
      },
      ['--sweep']
    );
    expect(calls).not.toContain('DISPATCH');
  });

  it('scopes a checkpoint to its own issue number, not a foreign key', () => {
    // #837 R512: the old listing scraped marker comments, so a comment quoting
    // the syntax could name an unrelated issue. The key is `triage-sweep-<n>`, so
    // a checkpoint under another number must not satisfy #818 — the issue has no
    // checkpoint of its own and is dispatched.
    const { calls } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'same',
        GH_STUB_NONFLEET: '',
        KV_SEED: { 'triage-sweep-999': { signal: signal('same', ''), run: '' } },
      },
      ['--sweep']
    );
    expect(calls).toContain('DISPATCH');
  });

  it('keeps sweeping after an issue that needs no dispatch (set -e must not abort)', () => {
    // #819 is unchanged (process_one returns 1); #818 was edited. Both must be
    // visited: a bare call under `set -e` would stop the sweep at #819.
    const { calls } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 819\n2026-10-14T02:14:00Z 818',
        GH_STUB_BODY: 'edited',
        KV_SEED: {
          'triage-sweep-818': { signal: signal('before'), run: '' },
          'triage-sweep-819': { signal: signal('edited'), run: '' },
        },
      },
      ['--sweep']
    );
    expect(calls).toContain('/issues/818');
    expect(calls).toContain('/issues/819');
    expect(calls).toContain('DISPATCH');
  });

  it('reads at most SWEEP_PAGES pages of the search', () => {
    // A full page 1 would normally make `--paginate` read every page; the sweep
    // requests pages one at a time and stops at SWEEP_PAGES, so the search cost
    // is bounded (finding: the page cap did not bound the API calls).
    const items = Array.from({ length: 100 }, (_, i) => `2026-10-14T02:00:00Z ${900 - i}`).join(
      '\n'
    );
    const { calls } = runBridge({ GH_STUB_SEARCH: items, SWEEP_PAGES: '2', SWEEP_MAX: '0' }, [
      '--sweep',
    ]);
    const searchCalls = calls.split('\n').filter((l) => l.includes('search/issues')).length;
    expect(searchCalls).toBe(2);
  });

  it('records no sweep marker and fails the run when the dispatch fails', () => {
    const { calls, status } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'edited',
        CURL_STUB_CODE: '500',
      },
      ['--sweep']
    );
    expect(calls).not.toContain('POST_MARKER');
    expect(status).not.toBe(0);
  });

  it('drops a stale checkpoint on an issue that is now ready', () => {
    const { calls, kv } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_STATE_LABELS: 'open ready',
        KV_SEED: { 'triage-sweep-818': { signal: 'deadbeefdeadbeef', run: '' } },
      },
      ['--sweep']
    );
    expect(kv['triage-sweep-818']).toBeUndefined();
    expect(calls).not.toContain('DISPATCH');
  });

  // --- #836/#841: retry on the run's result, and cap the burst ---------------

  it('retries an issue whose marked run did not complete, instead of skipping it', () => {
    // #836: the marker was written at the 201, so an unchanged signal made the
    // sweep skip an issue whose run then died. The marker now names the run; a
    // FAILED run must re-dispatch the same activity.
    const { calls } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'edited',
        KV_SEED: { 'triage-sweep-818': { signal: signal('edited'), run: 'run-x' } },
        CURL_STUB_RUNS: '{"runs":[{"id":"run-x","status":"FAILED"}]}',
      },
      ['--sweep']
    );
    expect(calls).toContain('DISPATCH');
  });

  it('reads the named run from the listing, not the newest run', () => {
    // #836 regression: the runs endpoint ignores `run_id=`, so a read that
    // trusted it would see the newest run (here COMPLETED) for any id and
    // finalise a failed run without retrying. The read must select `.id`.
    const { calls } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'edited',
        KV_SEED: { 'triage-sweep-818': { signal: signal('edited'), run: 'run-x' } },
        CURL_STUB_RUNS:
          '{"runs":[{"id":"newest","status":"COMPLETED"},{"id":"run-x","status":"FAILED"}]}',
      },
      ['--sweep']
    );
    // The named run FAILED (not the newest, which COMPLETED), so it re-dispatches.
    expect(calls).toContain('DISPATCH');
  });

  it('finalises the checkpoint, without re-dispatching, when the marked run completed', () => {
    const { calls, kv } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'edited',
        KV_SEED: { 'triage-sweep-818': { signal: signal('edited'), run: 'run-x' } },
        CURL_STUB_RUNS: '{"runs":[{"id":"run-x","status":"COMPLETED"}]}',
      },
      ['--sweep']
    );
    expect(calls).not.toContain('DISPATCH');
    // The run field is cleared, so a later sweep sees a finished checkpoint.
    expect(kv['triage-sweep-818']).toEqual({ signal: signal('edited'), run: '' });
  });

  // #877 review, "issue asal terlantar setelah salah sasaran": a completed run
  // proves the RUN finished, not that it answered THIS issue — `POST /dispatch`
  // names no issue, so a run can triage a different one. The checkpoint's issue
  // is trusted answered only when it shows a triage marker; otherwise the run is
  // retried (bounded), so a mis-targeted run cannot strand the issue.
  it('re-dispatches a completed run whose issue shows no triage answer', () => {
    const { calls, kv } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'edited',
        GH_STUB_TRIAGE_ANSWER: '0',
        KV_SEED: { 'triage-sweep-818': { signal: signal('edited'), run: 'run-x' } },
        CURL_STUB_RUNS: '{"runs":[{"id":"run-x","status":"COMPLETED"}]}',
      },
      ['--sweep']
    );
    expect(calls).toContain('DISPATCH');
    expect(kv['triage-sweep-818']).toMatchObject({ run: 'run-1', attempt: 1 });
  });

  it('finalises a completed run whose answer predates the run but postdates the activity', () => {
    // #1208: the prompt tells a run that the activity is already answered to
    // stop without writing. The sweep must compare the answer with the
    // ACTIVITY time, not the run start; otherwise a compliant run looks like a
    // failed one and is retried to ATTEMPT_MAX.
    const activityAt = Math.floor(Date.parse('2026-12-02T01:27:45Z') / 1000);
    const runAt = Math.floor(Date.parse('2026-12-02T01:35:59Z') / 1000);
    const { calls, kv } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'edited',
        GH_STUB_TRIAGE_AT: '2026-12-02T01:31:25Z',
        KV_SEED: {
          'triage-sweep-818': {
            signal: signal('edited'),
            run: 'run-x',
            run_at: runAt,
            activity_at: activityAt,
          },
        },
        CURL_STUB_RUNS: '{"runs":[{"id":"run-x","status":"COMPLETED"}]}',
      },
      ['--sweep']
    );
    expect(calls).not.toContain('DISPATCH');
    expect(kv['triage-sweep-818']).toEqual({ signal: signal('edited'), run: '' });
  });

  it('still retries when the answer is older than the activity', () => {
    // #877 stays intact: an answer from an earlier episode must not close a
    // newer activity just because the run started later.
    const activityAt = Math.floor(Date.parse('2026-12-02T01:27:45Z') / 1000);
    const runAt = Math.floor(Date.parse('2026-12-02T01:35:59Z') / 1000);
    const { calls } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'edited',
        GH_STUB_TRIAGE_AT: '2026-12-02T01:20:00Z',
        KV_SEED: {
          'triage-sweep-818': {
            signal: signal('edited'),
            run: 'run-x',
            run_at: runAt,
            activity_at: activityAt,
          },
        },
        CURL_STUB_RUNS: '{"runs":[{"id":"run-x","status":"COMPLETED"}]}',
      },
      ['--sweep']
    );
    expect(calls).toContain('DISPATCH');
  });

  it('does not copy an old retry activity time onto a new signal', () => {
    // #1208 review: a comment queued while an old run was active, then edited
    // before the sweep, leaves a retry marker for the OLD hash. Copying its time
    // onto the new hash lets an answer to the old comment close the edit.
    const oldActivityAt = Math.floor(Date.parse('2026-12-02T01:20:00Z') / 1000);
    const newActivityAt = Math.floor(Date.parse('2026-12-02T01:30:00Z') / 1000);
    const runAt = Math.floor(Date.parse('2026-12-02T01:40:00Z') / 1000);
    const bodyEdit = JSON.stringify({
      data: {
        repository: {
          issue: {
            createdAt: '2026-12-02T01:00:00Z',
            userContentEdits: {
              nodes: [{ editedAt: '2026-12-02T01:30:00Z' }],
            },
          },
        },
      },
    });
    const { calls, kv } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'new',
        GH_STUB_BODY_EDIT_JSON: bodyEdit,
        GH_STUB_TRIAGE_ANSWER: '0',
        KV_SEED: {
          'triage-sweep-818': {
            signal: signal('old'),
            run: 'run-x',
            run_at: runAt,
          },
          'triage-retry-818': {
            signal: signal('old-comment'),
            at: oldActivityAt,
            activity_at: oldActivityAt,
            kind: 'activity',
          },
        },
        CURL_STUB_RUNS: '{"runs":[{"id":"run-x","status":"COMPLETED"}]}',
      },
      ['--sweep']
    );
    expect(calls).toContain('DISPATCH');
    expect(kv['triage-sweep-818']).toMatchObject({
      signal: signal('new'),
      activity_at: newActivityAt,
    });
  });

  it('does not let an answer before a label change close the label run', () => {
    // #1208 review: a label change is not part of `activity_signal`; a prior
    // triage answer must not be accepted merely because it is newer than the
    // last comment. A label run falls back to its run start.
    const raw = JSON.stringify([
      {
        user: { login: 'reporter' },
        updated_at: '2026-01-01T00:00:00Z',
        body: 'comment',
      },
      {
        user: { login: 'cipansor-bot' },
        updated_at: '2026-12-02T10:05:00Z',
        body: '<!-- sdlc:triase -->',
      },
    ]);
    const runAt = Math.floor(Date.parse('2026-12-02T10:20:00Z') / 1000);
    const { calls } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'triaged',
        GH_STUB_RAW_COMMENTS_JSON: raw,
        KV_SEED: {
          'triage-sweep-818': {
            signal: signal('triaged', 'comment'),
            run: 'run-x',
            run_at: runAt,
          },
        },
        CURL_STUB_RUNS: '{"runs":[{"id":"run-x","status":"COMPLETED"}]}',
      },
      ['--sweep']
    );
    expect(calls).toContain('DISPATCH');
  });

  it('does not let an answer before a label change close a side label run', () => {
    // The same separation applies to the shared checkpoint's side slot
    // (`extra.conflict`/`extra.relabel`), which is also a label review.
    const raw = JSON.stringify([
      {
        user: { login: 'reporter' },
        updated_at: '2026-01-01T00:00:00Z',
        body: 'comment',
      },
      {
        user: { login: 'cipansor-bot' },
        updated_at: '2026-12-02T10:05:00Z',
        body: '<!-- sdlc:triase -->',
      },
    ]);
    const runAt = Math.floor(Date.parse('2026-12-02T10:20:00Z') / 1000);
    const { calls } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'triaged',
        GH_STUB_RAW_COMMENTS_JSON: raw,
        KV_SEED: {
          'triage-sweep-818': {
            signal: signal('triaged', 'comment'),
            run: '',
            run_at: runAt,
            extra: { conflict: 'conflict-run' },
          },
        },
        CURL_STUB_RUNS: '{"runs":[{"id":"conflict-run","status":"COMPLETED"}]}',
      },
      ['--sweep']
    );
    expect(calls).toContain('DISPATCH');
  });

  it('does not attach an activity time when retrying a label run', () => {
    // A label run has no activity timestamp; retrying it must keep the run
    // start as the bound instead of dating it with the last comment.
    const raw = JSON.stringify([
      {
        user: { login: 'reporter' },
        updated_at: '2026-01-01T00:00:00Z',
        body: 'comment',
      },
      {
        user: { login: 'cipansor-bot' },
        updated_at: '2026-12-02T10:05:00Z',
        body: '<!-- sdlc:triase -->',
      },
    ]);
    const runAt = Math.floor(Date.parse('2026-12-02T10:20:00Z') / 1000);
    const { calls, kv } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'triaged',
        GH_STUB_RAW_COMMENTS_JSON: raw,
        KV_SEED: {
          'triage-sweep-818': {
            signal: signal('triaged', 'comment'),
            run: 'run-x',
            run_at: runAt,
          },
        },
        CURL_STUB_RUNS: '{"runs":[{"id":"run-x","status":"COMPLETED"}]}',
      },
      ['--sweep']
    );
    expect(calls).toContain('DISPATCH');
    expect(kv['triage-sweep-818']).not.toHaveProperty('activity_at');
  });

  it('keeps the queued activity time through deferral, dispatch, and completion', () => {
    // #1208 review: a full pool must not lose the activity time. Without it the
    // dispatched run is compared with its own start, so a valid answer from
    // before the run looks stale and the issue is retried to ATTEMPT_MAX.
    const activityAt = Math.floor(Date.parse('2026-12-01T10:00:00Z') / 1000);
    const bodyEdit = JSON.stringify({
      data: {
        repository: {
          issue: {
            createdAt: '2026-12-01T09:00:00Z',
            userContentEdits: {
              nodes: [{ editedAt: '2026-12-01T10:00:00Z' }],
            },
          },
        },
      },
    });
    const base = {
      GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
      GH_STUB_BODY: 'queued',
      GH_STUB_BODY_EDIT_JSON: bodyEdit,
      GH_STUB_TRIAGE_ANSWER: '0',
    };

    const queued = runBridge(
      {
        ...base,
        MAX_INFLIGHT: '2',
        CURL_STUB_RUNS: '{"runs":[{"status":"RUNNING"},{"status":"RUNNING"}]}',
      },
      ['--sweep']
    );
    expect(queued.calls).not.toContain('DISPATCH');
    expect(queued.kv['triage-sweep-818']).toMatchObject({
      run: 'pending',
      activity_at: activityAt,
      extra: { pending: 'activity' },
    });

    const requeued = runBridge(
      {
        ...base,
        MAX_INFLIGHT: '2',
        KV_SEED: { 'triage-sweep-818': queued.kv['triage-sweep-818'] },
        CURL_STUB_RUNS: '{"runs":[{"status":"RUNNING"},{"status":"RUNNING"}]}',
      },
      ['--sweep']
    );
    expect(requeued.calls).not.toContain('DISPATCH');
    expect(requeued.kv['triage-sweep-818']).toMatchObject({
      run: 'pending',
      activity_at: activityAt,
    });

    const dispatched = runBridge(
      {
        ...base,
        KV_SEED: { 'triage-sweep-818': requeued.kv['triage-sweep-818'] },
        CURL_STUB_RUNS: '{"runs":[]}',
      },
      ['--sweep']
    );
    expect(dispatched.calls).toContain('DISPATCH');
    expect(dispatched.kv['triage-sweep-818']).toMatchObject({
      run: 'run-1',
      activity_at: activityAt,
    });

    const completed = runBridge(
      {
        ...base,
        GH_STUB_TRIAGE_ANSWER: '1',
        GH_STUB_TRIAGE_AT: '2026-12-01T10:05:00Z',
        KV_SEED: { 'triage-sweep-818': dispatched.kv['triage-sweep-818'] },
        CURL_STUB_RUNS: '{"runs":[{"id":"run-1","status":"COMPLETED"}]}',
      },
      ['--sweep']
    );
    expect(completed.calls).not.toContain('DISPATCH');
    expect(completed.kv['triage-sweep-818']).toEqual({
      signal: signal('queued'),
      run: '',
    });
  });

  it('does not carry activity time into a deferred label dispatch', () => {
    // A label review is not activity; a stale activity_at on its pending
    // checkpoint must not become its answer cutoff when it finally dispatches.
    const { calls, kv } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'triaged',
        KV_SEED: {
          'triage-sweep-818': {
            signal: signal('triaged'),
            run: 'pending',
            at: 0,
            activity_at: 1796000000,
            extra: { pending: 'label' },
          },
        },
        CURL_STUB_RUNS: '{"runs":[]}',
      },
      ['--sweep']
    );
    expect(calls).toContain('DISPATCH');
    expect(kv['triage-sweep-818']).not.toHaveProperty('activity_at');
  });

  it('keeps a label retry a label when the pool is full', () => {
    // A completed label run that wrote no answer must retry as a label. Marking
    // the queued retry as activity lets a later sweep date it with an older
    // comment, so an answer from before the label change closes the retry.
    const runAt = Math.floor(Date.parse('2026-12-01T10:00:00Z') / 1000);
    const bodyEdit = JSON.stringify({
      data: {
        repository: {
          issue: {
            createdAt: '2026-12-01T08:00:00Z',
            userContentEdits: {
              nodes: [{ editedAt: '2026-12-01T09:00:00Z' }],
            },
          },
        },
      },
    });
    const base = {
      GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
      GH_STUB_BODY: 'triaged',
      GH_STUB_BODY_EDIT_JSON: bodyEdit,
      GH_STUB_TRIAGE_ANSWER: '1',
      GH_STUB_TRIAGE_AT: '2026-12-01T09:15:00Z',
    };
    const labelCheckpoint = {
      signal: signal('triaged'),
      run: 'label-run',
      run_at: runAt,
      run_kind: 'label',
    };

    const deferred = runBridge(
      {
        ...base,
        MAX_INFLIGHT: '1',
        KV_SEED: { 'triage-sweep-818': labelCheckpoint },
        CURL_STUB_RUNS:
          '{"runs":[{"id":"label-run","status":"COMPLETED"},{"id":"other","status":"RUNNING"}]}',
      },
      ['--sweep']
    );
    expect(deferred.calls).not.toContain('DISPATCH');
    expect(deferred.kv['triage-sweep-818']).toMatchObject({
      run: 'pending',
      run_kind: 'label',
      extra: { pending: 'label' },
    });
    expect(deferred.kv['triage-sweep-818']).not.toHaveProperty('activity_at');

    const dispatched = runBridge(
      {
        ...base,
        KV_SEED: { 'triage-sweep-818': deferred.kv['triage-sweep-818'] },
        CURL_STUB_RUNS: '{"runs":[]}',
      },
      ['--sweep']
    );
    expect(dispatched.calls).toContain('DISPATCH');
    expect(dispatched.kv['triage-sweep-818']).toMatchObject({
      run: 'run-1',
      run_kind: 'label',
    });
    expect(dispatched.kv['triage-sweep-818']).not.toHaveProperty('activity_at');

    const completed = runBridge(
      {
        ...base,
        KV_SEED: { 'triage-sweep-818': dispatched.kv['triage-sweep-818'] },
        CURL_STUB_RUNS: '{"runs":[{"id":"run-1","status":"COMPLETED"}]}',
      },
      ['--sweep']
    );
    expect(completed.calls).toContain('DISPATCH');
  });

  it('finalises a completed run whose issue carries only a contract-shaped triage comment', () => {
    // #877 review, "triase nonfinal sah memicu retry palsu": the writing
    // contract once asked only for a `## Triase` comment, so a comment written
    // under it carries no `<!-- sdlc:triase` marker. Requiring the marker alone
    // rejected that legitimate answer and retried a finished run to the attempt
    // cap. The heading counts too, so the checkpoint finalises without a retry.
    const { calls, kv } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'edited',
        GH_STUB_TRIAGE_ANSWER: 'legacy',
        KV_SEED: { 'triage-sweep-818': { signal: signal('edited'), run: 'run-x' } },
        CURL_STUB_RUNS: '{"runs":[{"id":"run-x","status":"COMPLETED"}]}',
      },
      ['--sweep']
    );
    expect(calls).not.toContain('DISPATCH');
    expect(kv['triage-sweep-818']).toEqual({ signal: signal('edited'), run: '' });
  });

  it('finds a triage answer on an earlier page of a paginated comment listing', () => {
    // #877 review, "jawaban triase terabaikan sebelum halaman terakhir": an
    // issue past 100 comments returns one JSON array PER PAGE from `gh api
    // --paginate`. A filter without `-s` decides on the LAST page alone, so an
    // answer on page 1 with a label notice on page 2 read as "no answer" and
    // retried a finished run to the attempt cap. `-s` + `.[][]` reads every
    // page, so the answer is found and the checkpoint finalises.
    // Two pages hash as two non-fleet lines, so the checkpoint's signal is the
    // two-page hash — the sweep then reaches `triage_answered` on a matching
    // signal, exactly as it would on a real >100-comment issue.
    const pagesSig = createHash('sha256')
      .update(`${JSON.stringify({ body: 'edited' })}\n[]\n[]\n`)
      .digest('hex')
      .slice(0, 16);
    const { calls, kv } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'edited',
        GH_STUB_TRIAGE_ANSWER: 'pages',
        KV_SEED: { 'triage-sweep-818': { signal: pagesSig, run: 'run-x' } },
        CURL_STUB_RUNS: '{"runs":[{"id":"run-x","status":"COMPLETED"}]}',
      },
      ['--sweep']
    );
    expect(calls).not.toContain('DISPATCH');
    expect(kv['triage-sweep-818']).toEqual({ signal: pagesSig, run: '' });
  });

  it('still retries a completed run whose issue shows only another bot notice', () => {
    // The counterpart: a `cipansor-bot` comment that carries NEITHER the marker
    // nor the `## Triase` heading (a label-guard notice) is not a triage answer,
    // so the run must still be retried — the broadening must not swallow it.
    const { calls } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'edited',
        GH_STUB_TRIAGE_ANSWER: 'noise',
        KV_SEED: { 'triage-sweep-818': { signal: signal('edited'), run: 'run-x' } },
        CURL_STUB_RUNS: '{"runs":[{"id":"run-x","status":"COMPLETED"}]}',
      },
      ['--sweep']
    );
    expect(calls).toContain('DISPATCH');
  });

  it('finalises an unanswered completed run at the attempt cap, without retrying forever', () => {
    const { calls, kv } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'edited',
        GH_STUB_TRIAGE_ANSWER: '0',
        KV_SEED: { 'triage-sweep-818': { signal: signal('edited'), run: 'run-x', attempt: 3 } },
        CURL_STUB_RUNS: '{"runs":[{"id":"run-x","status":"COMPLETED"}]}',
      },
      ['--sweep']
    );
    expect(calls).not.toContain('DISPATCH');
    expect(kv['triage-sweep-818']).toEqual({ signal: signal('edited'), run: '' });
  });

  it('leaves an in-flight run alone rather than dispatching it again', () => {
    const { calls } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'edited',
        KV_SEED: { 'triage-sweep-818': { signal: signal('edited'), run: 'run-x' } },
        CURL_STUB_RUNS: '{"runs":[{"id":"run-x","status":"RUNNING"}]}',
      },
      ['--sweep']
    );
    expect(calls).not.toContain('DISPATCH');
    expect(calls).not.toContain('POST_MARKER');
  });

  it('finds a marked run on a later page instead of re-dispatching it', () => {
    // R220: the listing is paged. A run pushed past the first 100 newer ones must
    // still be found, or its checkpoint never finalises and it re-dispatches on
    // every sweep.
    const fillers = Array.from({ length: 100 }, (_, i) => ({ id: `f${i}`, status: 'COMPLETED' }));
    const runs = JSON.stringify({ runs: [...fillers, { id: 'run-x', status: 'COMPLETED' }] });
    const { calls, kv } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'edited',
        KV_SEED: { 'triage-sweep-818': { signal: signal('edited'), run: 'run-x' } },
        CURL_STUB_RUNS: runs,
      },
      ['--sweep']
    );
    expect(calls).not.toContain('DISPATCH');
    expect(kv['triage-sweep-818']).toEqual({ signal: signal('edited'), run: '' });
  });

  it('does not re-dispatch when the run listing cannot be read', () => {
    // R220: a read hiccup must not masquerade as a failed run. The marker is left
    // for the next sweep, and nothing is dispatched or rewritten.
    const { calls } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'edited',
        KV_SEED: { 'triage-sweep-818': { signal: signal('edited'), run: 'run-x' } },
        CURL_STUB_RUNS_RAW: 'not json',
      },
      ['--sweep']
    );
    expect(calls).not.toContain('DISPATCH');
    expect(calls).not.toContain('POST_MARKER');
  });

  it('treats a page with runs:null as unreadable, not as a missing run', () => {
    // R226: `has("runs")` passed for `{"runs":null}`, then `.runs[]` failed and
    // length read 0 — the run looked gone and was re-dispatched though it may
    // still be in flight. A non-array `runs` is an unreadable page.
    const { calls } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'edited',
        KV_SEED: { 'triage-sweep-818': { signal: signal('edited'), run: 'run-x' } },
        CURL_STUB_RUNS_RAW: '{"runs":null}',
      },
      ['--sweep']
    );
    expect(calls).not.toContain('DISPATCH');
    expect(calls).not.toContain('POST_MARKER');
  });

  it('retries when the marked run is absent from the whole listing', () => {
    const { calls } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'edited',
        KV_SEED: { 'triage-sweep-818': { signal: signal('edited'), run: 'run-x' } },
        CURL_STUB_RUNS: '{"runs":[{"id":"other","status":"COMPLETED"}]}',
      },
      ['--sweep']
    );
    expect(calls).toContain('DISPATCH');
  });

  it('records the run id in the checkpoint, not just the 201', () => {
    const { calls, kv } = runBridge(
      { GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818', GH_STUB_BODY: 'edited' },
      ['--sweep']
    );
    expect(calls).toContain('DISPATCH');
    expect(kv['triage-sweep-818']).toEqual({
      signal: signal('edited'),
      run: 'run-1',
      run_at: expect.any(Number),
    });
  });

  it('defers a candidate once MAX_INFLIGHT triage runs are already in flight', () => {
    // #841: the fleet never forms the burst. With the pool already full, the
    // candidate is deferred to the next sweep, not dispatched into a dead run.
    const { calls, out } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'edited',
        CURL_STUB_RUNS: '{"runs":[{"status":"RUNNING"},{"status":"RUNNING"}]}',
        MAX_INFLIGHT: '2',
      },
      ['--sweep']
    );
    expect(calls).not.toContain('DISPATCH');
    expect(out).toContain('deferred');
  });

  it('dispatches when the in-flight count is below the cap', () => {
    const { calls } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'edited',
        CURL_STUB_RUNS: '{"runs":[{"status":"RUNNING"}]}',
        MAX_INFLIGHT: '2',
      },
      ['--sweep']
    );
    expect(calls).toContain('DISPATCH');
  });

  it('adopts a legacy marker comment into the store, then deletes the comment', () => {
    // The pre-KV checkpoints are marker comments. When a key is absent but such a
    // comment exists, it is adopted and the comment is deleted — the store
    // becomes the only home, and the empty comment disappears from the issue.
    // A pre-#836 marker has no run field, so its outcome was never recorded: it
    // maps to `pending` and re-dispatches once, exactly as before.
    const { calls, kv } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'edited',
        GH_STUB_LEGACY_BODY: `<!-- triage-bridge-sweep:818:${signal('edited')} -->`,
      },
      ['--sweep']
    );
    // The checkpoint is now in the store (the run the re-dispatch started).
    expect(kv['triage-sweep-818']).toEqual({
      signal: signal('edited'),
      run: 'run-1',
      run_at: expect.any(Number),
    });
    expect(calls).toContain('DISPATCH');
    // The legacy comment is deleted, and no new comment is written.
    expect(calls).toContain('DELETE_MARKER');
    expect(calls).not.toContain('POST_MARKER');
  });

  it('adopts a legacy in-flight marker without re-dispatching', () => {
    // A marker that names a run (the post-#836 form) records an outcome to read,
    // so adoption must not re-dispatch: the checkpoint is adopted as-is.
    const { calls, kv } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'edited',
        GH_STUB_LEGACY_BODY: `<!-- triage-bridge-sweep:818:${signal('edited')}:run-x -->`,
        CURL_STUB_RUNS: '{"runs":[{"id":"run-x","status":"COMPLETED"}]}',
      },
      ['--sweep']
    );
    expect(calls).not.toContain('DISPATCH');
    expect(kv['triage-sweep-818']).toEqual({ signal: signal('edited'), run: '' });
    expect(calls).toContain('DELETE_MARKER');
  });

  it('reads an empty run field as a finished checkpoint', () => {
    // `run` empty means the run finished: the checkpoint is final, so an
    // unchanged issue is not re-dispatched.
    const { calls } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'edited',
        KV_SEED: { 'triage-sweep-818': { signal: signal('edited'), run: '' } },
      },
      ['--sweep']
    );
    expect(calls).not.toContain('DISPATCH');
  });

  it('treats a 2xx dispatch that names no run as failed, so the checkpoint is not finalised blind', () => {
    // R121: a 2xx without `.id` wrote an empty run field, which the next sweep
    // read as finished and skipped — a silent failure. It is now a failure: no
    // marker, a non-zero exit, and a retry.
    const { calls, status, out } = runBridge(
      { GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818', GH_STUB_BODY: 'edited', CURL_STUB_RUN_ID: '' },
      ['--sweep']
    );
    expect(calls).toContain('DISPATCH');
    expect(calls).not.toContain('POST_MARKER');
    expect(status).not.toBe(0);
    expect(out).toContain('named no run');
  });

  it('defers a labelled issue once MAX_INFLIGHT triage runs are in flight', () => {
    // R319: the label path bypassed the cap, so a burst of labels formed the
    // burst the sweep cap prevents. It honours the same cap.
    const { calls, out } = runBridge(
      {
        GH_STUB_ISSUE_LABELS: 'bug+priority:high',
        CURL_STUB_RUNS: '{"runs":[{"status":"RUNNING"},{"status":"RUNNING"}]}',
        MAX_INFLIGHT: '2',
      },
      ['--stdin'],
      labeledEvent('cipansor-bot', 'bug')
    );
    expect(calls).not.toContain('DISPATCH');
    expect(out).toContain('deferred');
  });

  it('records a pending checkpoint when it defers, and dispatches it once capacity frees', () => {
    // A deferred issue must not be lost: the pending checkpoint keeps it
    // re-triable, and once the pool has room the sweep dispatches it.
    const deferred = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'edited',
        CURL_STUB_RUNS: '{"runs":[{"status":"RUNNING"}]}',
        MAX_INFLIGHT: '1',
      },
      ['--sweep']
    );
    expect(deferred.kv['triage-sweep-818']).toMatchObject({
      signal: signal('edited'),
      run: 'pending',
      extra: { pending: 'activity' },
    });
    // The first-deferral time is stamped so the sweep can order it (K25, #872).
    expect(typeof (deferred.kv['triage-sweep-818'] as { at?: unknown }).at).toBe('number');

    const resumed = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'edited',
        KV_SEED: {
          'triage-sweep-818': {
            signal: signal('edited'),
            run: 'pending',
            extra: { pending: 'activity' },
          },
        },
        CURL_STUB_RUNS: '{"runs":[]}',
        MAX_INFLIGHT: '1',
      },
      ['--sweep']
    );
    expect(resumed.calls).toContain('DISPATCH');
    expect(resumed.kv['triage-sweep-818']).toEqual({
      signal: signal('edited'),
      run: 'run-1',

      run_at: expect.any(Number),
    });
  });

  it('keeps a deferred checkpoint pending while the pool stays full, writing no comment', () => {
    // The full-pool sweep re-writes the same `pending` checkpoint. That used to
    // PATCH the marker comment every run and bump the issue's update time
    // (R402); the store upsert is silent, and no comment is written at all. The
    // first-deferral time is preserved: a re-deferral must not reset the FIFO
    // slot (K25, #872).
    const { calls, out, kv } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'edited',
        KV_SEED: {
          'triage-sweep-818': { signal: signal('edited'), run: 'pending', at: 1700000000 },
        },
        CURL_STUB_RUNS: '{"runs":[{"status":"RUNNING"}]}',
        MAX_INFLIGHT: '1',
      },
      ['--sweep']
    );
    expect(out).toContain('deferred');
    expect(kv['triage-sweep-818']).toEqual({
      signal: signal('edited'),
      run: 'pending',
      at: 1700000000,
      extra: { pending: 'activity' },
    });
    expect(calls).not.toContain('POST_MARKER');
    expect(calls).not.toContain('PATCH_BODY');
    expect(calls).not.toContain('/issues/comments/');
  });

  // ---- #872: head-of-line starvation (K25) ---------------------------------

  it('dispatches a deferred issue from the store even when the search no longer holds it', () => {
    // #872: a `pending` checkpoint is rewritten in place, so the issue's
    // `updated_at` never moves and a search ordered by activity eventually drops
    // it below the window while fresh activity keeps taking the slots — the
    // head-of-line starvation. The sweep now discovers deferred issues from the
    // store (FIFO by first deferral), so #818 is dispatched even though the
    // search returns only #900.
    const { calls, kv } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 900',
        GH_STUB_BODY: 'edited',
        KV_SEED: {
          'triage-sweep-818': { signal: signal('edited'), run: 'pending', at: 1700000000 },
        },
        CURL_STUB_RUNS: '{"runs":[]}',
      },
      ['--sweep']
    );
    expect(calls).toContain('/issues/818');
    expect(calls).toContain('DISPATCH');
    // The deferred checkpoint is answered (its run recorded), not left pending.
    expect(kv['triage-sweep-818']).toEqual({
      signal: signal('edited'),
      run: 'run-1',
      run_at: expect.any(Number),
    });
  });

  it('advances a deferred tail across three sweeps instead of deferring it again', () => {
    // K25's acceptance test for #872: three consecutive sweeps with more
    // candidates than capacity must not leave the same issue at the tail every
    // time. Sweep 1 defers #818 (pool full); sweep 2, still full, keeps it
    // queued with the same first-deferral time; sweep 3, with room and a search
    // that no longer names #818, dispatches it — the oldest wait wins a slot.
    const first = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'edited',
        CURL_STUB_RUNS: '{"runs":[{"status":"RUNNING"}]}',
        MAX_INFLIGHT: '1',
      },
      ['--sweep']
    );
    expect(first.calls).not.toContain('DISPATCH');
    const at1 = (first.kv['triage-sweep-818'] as { at?: number }).at;
    expect(typeof at1).toBe('number');

    const second = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 900',
        GH_STUB_BODY: 'edited',
        KV_SEED: first.kv,
        CURL_STUB_RUNS: '{"runs":[{"status":"RUNNING"}]}',
        MAX_INFLIGHT: '1',
      },
      ['--sweep']
    );
    expect(second.calls).not.toContain('DISPATCH');
    // The tail did not move: the same first-deferral time is kept.
    expect((second.kv['triage-sweep-818'] as { at?: number }).at).toBe(at1);

    const third = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 900',
        GH_STUB_BODY: 'edited',
        KV_SEED: second.kv,
        CURL_STUB_RUNS: '{"runs":[]}',
        MAX_INFLIGHT: '1',
      },
      ['--sweep']
    );
    expect(third.calls).toContain('/issues/818');
    expect(third.kv['triage-sweep-818']).toEqual({
      signal: signal('edited'),
      run: 'run-1',
      run_at: expect.any(Number),
    });
  });

  it('orders deferred issues oldest-first, so the longest wait wins the slot', () => {
    // FIFO by first deferral: with room for one run, #700 (deferred earlier) must
    // be dispatched before #818 (deferred later), regardless of the search order.
    const { calls } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 900',
        GH_STUB_BODY: 'edited',
        KV_SEED: {
          'triage-sweep-700': { signal: signal('edited'), run: 'pending', at: 1600000000 },
          'triage-sweep-818': { signal: signal('edited'), run: 'pending', at: 1700000000 },
        },
        CURL_STUB_RUNS: '{"runs":[]}',
        MAX_INFLIGHT: '1',
      },
      ['--sweep']
    );
    const i700 = calls.indexOf('/issues/700');
    const i818 = calls.indexOf('/issues/818');
    expect(i700).toBeGreaterThanOrEqual(0);
    expect(i818).toBeGreaterThan(i700);
  });

  it('keeps a deferred checkpoint on a ready issue for the recovery pass', () => {
    // #872 review: `pending_keys` hands every deferred checkpoint to the ordinary
    // sweep, including a `ready` issue's. That sweep is out of scope for `ready`
    // issues and used to drop the checkpoint — but `--recover-ready` runs *after*
    // the sweep and reads the store, so the deferred dispatch was lost forever.
    // Round-trip: the sweep must leave the checkpoint, then the recovery pass
    // dispatches it.
    const swept = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 900',
        GH_STUB_BODY: 'edited',
        GH_STUB_STATE_LABELS: 'open bug ready priority:high',
        KV_SEED: {
          'triage-sweep-818': { signal: signal('edited'), run: 'pending', at: 1700000000 },
        },
        CURL_STUB_RUNS: '{"runs":[]}',
      },
      ['--sweep']
    );
    // The ordinary sweep skips the `ready` issue and must not dispatch it...
    expect(swept.calls).not.toContain('DISPATCH');
    // ...but its deferred checkpoint must remain for `--recover-ready`.
    expect(swept.kv['triage-sweep-818']).toEqual({
      signal: signal('edited'),
      run: 'pending',
      at: 1700000000,
    });

    const recovered = runBridge(
      {
        GH_STUB_STATE_LABELS: 'open bug ready priority:high',
        GH_STUB_BODY: 'edited',
        KV_SEED: swept.kv,
        CURL_STUB_RUNS: '{"runs":[]}',
      },
      ['--recover-ready']
    );
    expect(recovered.calls).toContain('DISPATCH');
    expect(recovered.kv['triage-sweep-818']).toEqual({
      signal: signal('edited'),
      run: 'run-1',
      run_at: expect.any(Number),
    });
  });

  it('keeps the first-deferral time when a KV read hiccups in the label path', () => {
    // #872 review: a failed `read_sweep_marker` leaves MARK_RUN empty, so the
    // label path read `at=""` and `write_sweep_marker` stamped a fresh `at` —
    // pushing a long-waiting issue to the back of the FIFO, the very starvation
    // #872 fixes, only via a transient hiccup. A failed read must leave the
    // checkpoint alone.
    const { kv, out } = runBridge(
      {
        GH_STUB_ISSUE_LABELS: 'bug+priority:high',
        GH_STUB_BODY: 'edited',
        KV_SEED: {
          'triage-sweep-818': { signal: signal('edited'), run: 'pending', at: 1700000000 },
        },
        CURL_STUB_KV_GET_FAIL_KEY: 'triage-sweep-818',
        CURL_STUB_RUNS: '{"runs":[{"status":"RUNNING"}]}',
        MAX_INFLIGHT: '1',
      },
      ['--stdin'],
      labeledEvent('cipansor-bot', 'bug')
    );
    expect(out).toContain('deferred');
    // The old `at` survives; a hiccup must not reset the FIFO position.
    expect(kv['triage-sweep-818']).toEqual({
      signal: signal('edited'),
      run: 'pending',
      at: 1700000000,
    });
  });

  it('keeps a deferral on a ready issue whose checkpoint read failed, then dispatches it', () => {
    // #872 review: the label path deferred on a `ready` issue with no pending
    // checkpoint, and the store read failed. Skipping the write (the previous
    // guard for the FIFO reset) lost the deferral for good — the sweep excludes
    // `ready`, and `recover_ready` only reads checkpoints that exist. The
    // deferral now goes to a retry key the next pass drains.
    const deferred = runBridge(
      {
        GH_STUB_ISSUE_LABELS: 'bug+priority:high',
        GH_STUB_BODY: 'edited',
        CURL_STUB_KV_GET_FAIL_KEY: 'triage-sweep-818',
        CURL_STUB_RUNS: '{"runs":[{"status":"RUNNING"}]}',
        MAX_INFLIGHT: '1',
      },
      ['--stdin'],
      labeledEvent('cipansor-bot', 'bug')
    );
    expect(deferred.out).toContain('deferred');
    expect(deferred.calls).not.toContain('DISPATCH');
    // The deferral survives under its own key; no sweep checkpoint was minted
    // blind, so the issue's `ready` state cannot get it dropped.
    expect(deferred.kv['triage-retry-818']).toMatchObject({ signal: signal('edited') });
    expect(typeof (deferred.kv['triage-retry-818'] as { at?: unknown }).at).toBe('number');
    expect(deferred.kv['triage-sweep-818']).toBeUndefined();

    // Capacity frees. The recovery pass folds the retry marker into a pending
    // checkpoint and dispatches it — the label is answered, not lost.
    const recovered = runBridge(
      {
        KV_SEED: deferred.kv,
        GH_STUB_STATE_LABELS: 'open bug ready priority:high',
        GH_STUB_BODY: 'edited',
        CURL_STUB_RUNS: '{"runs":[]}',
      },
      ['--recover-ready']
    );
    expect(recovered.calls).toContain('DISPATCH');
    expect(recovered.kv['triage-sweep-818']).toMatchObject({
      signal: signal('edited'),
      run: 'run-1',
      run_at: expect.any(Number),
    });
    expect(recovered.kv['triage-retry-818']).toBeUndefined();
  });

  it('drains a retry marker from the ordinary sweep too, for a not-ready issue', () => {
    // The same hiccup on a not-`ready` issue must not need the recovery pass:
    // the sweep drains the retry key as well, so the deferral is queued either
    // way. The retry's `at` is what orders it, so the FIFO slot survives.
    const { calls, kv } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 900',
        GH_STUB_BODY: 'edited',
        KV_SEED: { 'triage-retry-818': { signal: signal('edited'), at: 1700000000 } },
        CURL_STUB_RUNS: '{"runs":[]}',
      },
      ['--sweep']
    );
    expect(calls).toContain('DISPATCH');
    expect(kv['triage-sweep-818']).toEqual({
      signal: signal('edited'),
      run: 'run-1',
      run_kind: 'label',
      run_at: expect.any(Number),
    });
    expect(kv['triage-retry-818']).toBeUndefined();
  });

  it('keeps the older of the two deferral times when folding a retry marker', () => {
    // A retry marker that began before the existing pending checkpoint must not
    // lose its place in the FIFO queue: the earlier `at` wins.
    const { kv } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 900',
        GH_STUB_BODY: 'edited',
        KV_SEED: {
          'triage-sweep-818': { signal: signal('edited'), run: 'pending', at: 1700000000 },
          'triage-retry-818': { signal: signal('edited'), at: 1600000000 },
        },
        CURL_STUB_RUNS: '{"runs":[{"status":"RUNNING"}]}',
        MAX_INFLIGHT: '1',
      },
      ['--sweep']
    );
    expect((kv['triage-sweep-818'] as { at?: number }).at).toBe(1600000000);
    expect(kv['triage-retry-818']).toBeUndefined();
  });

  it('keeps a deferred label while a run that predates it is in flight', () => {
    // #872 review: the checkpoint's signal is a hash of the body and comments —
    // it excludes labels. So a run dispatched *before* the label was applied
    // cannot prove the label was reviewed, and the drain must not discard the
    // retry while such a run is still in flight. Here the issue is `ready` (out
    // of the ordinary sweep's scope) and a run for the older activity is
    // RUNNING; the label's deferral has to survive.
    const seed = {
      'triage-sweep-818': { signal: signal('edited'), run: 'run-old' },
      'triage-retry-818': { signal: signal('edited'), at: 1700000000 },
    };
    const base = {
      GH_STUB_STATE_LABELS: 'open bug ready priority:high',
      GH_STUB_BODY: 'edited',
      KV_SEED: seed,
    };

    // Pass 1: the run is in flight. Nothing is dispatched, and the retry stays.
    const inFlight = runBridge(
      { ...base, CURL_STUB_RUNS: '{"runs":[{"id":"run-old","status":"RUNNING"}]}' },
      ['--recover-ready']
    );
    expect(inFlight.calls).not.toContain('DISPATCH');
    expect(inFlight.kv['triage-retry-818']).toMatchObject({ signal: signal('edited') });
    expect(inFlight.kv['triage-sweep-818']).toEqual({
      signal: signal('edited'),
      run: 'run-old',
    });

    // Pass 2: the run completes. The checkpoint is finalised; the retry is still
    // kept, because a *finished* checkpoint for the old activity is not the
    // label's dispatch either.
    const finished = runBridge(
      { ...base, CURL_STUB_RUNS: '{"runs":[{"id":"run-old","status":"COMPLETED"}]}' },
      ['--recover-ready']
    );
    expect(finished.kv['triage-sweep-818']).toEqual({ signal: signal('edited'), run: '' });
    expect(finished.kv['triage-retry-818']).toBeDefined();

    // Pass 3: with the run out of the way, the retry is folded into a `pending`
    // checkpoint and dispatched — the label is answered, not lost.
    const drained = runBridge(
      {
        GH_STUB_STATE_LABELS: 'open bug ready priority:high',
        GH_STUB_BODY: 'edited',
        KV_SEED: finished.kv,
        CURL_STUB_RUNS: '{"runs":[]}',
      },
      ['--recover-ready']
    );
    expect(drained.calls).toContain('DISPATCH');
    expect(drained.kv['triage-sweep-818']).toEqual({
      signal: signal('edited'),
      run: 'run-1',
      run_kind: 'label',
      run_at: expect.any(Number),
    });
    expect(drained.kv['triage-retry-818']).toBeUndefined();
  });

  it('keeps a deferred label request when a full sweep rewrites the checkpoint', () => {
    // A label deferred while the pool is full must not be rewritten to
    // `activity` by the next full sweep: the label run is the only review of the
    // label change, and a later `ready` would finalise it unseen (#1195 review).
    const deferred = runBridge(
      {
        KV_SEED: {
          'triage-sweep-818': {
            signal: signal('edited'),
            run: 'pending',
            at: 1700000000,
            extra: { pending: 'label' },
          },
        },
        GH_STUB_STATE_LABELS: 'open bug',
        GH_STUB_BODY: 'edited',
        CURL_STUB_RUNS: '{"runs":[{"status":"RUNNING"}]}',
        MAX_INFLIGHT: '1',
      },
      ['--sweep']
    );
    expect(deferred.calls).not.toContain('DISPATCH');
    expect(deferred.kv['triage-sweep-818']).toMatchObject({
      run: 'pending',
      at: 1700000000,
      extra: { pending: 'label' },
    });

    const recovered = runBridge(
      {
        KV_SEED: { 'triage-sweep-818': deferred.kv['triage-sweep-818'] },
        GH_STUB_STATE_LABELS: 'open bug ready',
        GH_STUB_BODY: 'edited',
        CURL_STUB_RUNS: '{"runs":[]}',
      },
      ['--recover-ready']
    );
    expect(recovered.status).toBe(0);
    expect(recovered.calls).toContain('DISPATCH');
    expect(recovered.kv['triage-sweep-818']).toMatchObject({ run: 'run-1' });
  });

  it('keeps a pending conflict when a ready issue finalises its activity slot', () => {
    // Only the activity request is moot on a `ready` issue; a side correction
    // (relabel/conflict) must survive for the recovery pass (#1195 review).
    const { calls, kv } = runBridge(
      {
        KV_SEED: {
          'triage-sweep-818': {
            signal: signal('edited'),
            run: 'pending',
            extra: { pending: 'activity', conflict: 'pending' },
          },
        },
        GH_STUB_STATE_LABELS: 'open bug ready',
        GH_STUB_BODY: 'edited',
      },
      ['--recover-ready']
    );
    expect(calls).not.toContain('DISPATCH');
    expect(kv['triage-sweep-818']).toEqual({
      signal: signal('edited'),
      run: '',
      extra: { conflict: 'pending' },
    });
  });

  it('finalises a deferred activity on an in-progress issue instead of leaving it pending', () => {
    const { calls, kv } = runBridge(
      {
        KV_SEED: {
          'triage-sweep-818': {
            signal: signal('edited'),
            run: 'pending',
            extra: { pending: 'activity' },
          },
        },
        GH_STUB_STATE_LABELS: 'open bug in-progress',
        GH_STUB_BODY: 'edited',
      },
      ['--sweep']
    );
    expect(calls).not.toContain('DISPATCH');
    expect(kv['triage-sweep-818']).toBeUndefined();
  });

  it('finalises a deferred activity on an in-progress issue in recovery', () => {
    // The review's finding: `--recover-ready` must not leave the pending
    // activity checkpoint on an `in-progress` issue, nor dispatch it.
    const { calls, kv, status } = runBridge(
      {
        KV_SEED: {
          'triage-sweep-818': {
            signal: signal('edited'),
            run: 'pending',
            extra: { pending: 'activity' },
          },
        },
        GH_STUB_STATE_LABELS: 'open bug in-progress',
        GH_STUB_BODY: 'edited',
      },
      ['--recover-ready']
    );
    expect(status).toBe(0);
    expect(calls).not.toContain('DISPATCH');
    const sweep = kv['triage-sweep-818'] as { run?: string } | undefined;
    expect(sweep?.run ?? '').toBe('');
  });

  it('queues a label change that lands while the issue has a run in flight', () => {
    // Another bot's label write during a run is not discarded: it is separate
    // work, folded in after the run finishes (#1195 review).
    const event = JSON.stringify({
      action: 'labeled',
      sender: { login: 'cipansor-bot' },
      label: { name: 'bug' },
      issue: { number: 818 },
    });
    const { calls, kv } = runBridge(
      {
        KV_SEED: { 'triage-sweep-818': { signal: signal('edited'), run: 'r1' } },
        GH_STUB_STATE_LABELS: 'open bug',
        GH_STUB_BODY: 'edited',
        CURL_STUB_RUNS: '{"runs":[{"id":"r1","status":"RUNNING"}]}',
      },
      ['--stdin'],
      event
    );
    expect(calls).not.toContain('DISPATCH');
    expect(kv['triage-retry-818']).toMatchObject({ signal: signal('edited'), kind: 'label' });
  });

  it('does not queue a label that matches the run’s own recorded state', () => {
    // The run sets priority/status itself. A label event with the same state is
    // the run's own write, not a second request; queueing it would start a
    // self-triggering second run (#1195 review).
    const event = JSON.stringify({
      action: 'labeled',
      sender: { login: 'cipansor-bot' },
      label: { name: 'bug' },
      issue: { number: 818 },
    });
    const { calls, kv } = runBridge(
      {
        KV_SEED: {
          'triage-sweep-818': { signal: signal('edited'), run: 'r1' },
          'triage-state-818': {
            state: 'bug+priority:medium',
            at: Math.floor(Date.now() / 1000),
          },
        },
        GH_STUB_STATE_LABELS: 'open bug priority:medium',
        GH_STUB_BODY: 'edited',
        CURL_STUB_RUNS: '{"runs":[{"id":"r1","status":"RUNNING"}]}',
      },
      ['--stdin'],
      event
    );
    expect(calls).not.toContain('DISPATCH');
    expect(kv['triage-retry-818']).toBeUndefined();
  });

  it('queues a comment that lands while the issue has a bridge run in flight', () => {
    const event = JSON.stringify({
      action: 'created',
      sender: { login: 'reporter' },
      comment: { body: 'more info' },
      issue: { number: 818 },
    });
    const { calls, kv } = runBridge(
      {
        KV_SEED: { 'triage-sweep-818': { signal: signal('edited'), run: 'r1' } },
        GH_STUB_STATE_LABELS: 'open bug',
        GH_STUB_BODY: 'edited',
        CURL_STUB_RUNS: '{"runs":[{"id":"r1","status":"RUNNING"}]}',
      },
      ['--comment'],
      event
    );
    expect(calls).not.toContain('DISPATCH');
    expect(kv['triage-retry-818']).toMatchObject({ kind: 'activity' });
  });

  it('records a finished checkpoint when the triage comment arrives', () => {
    // A `question` issue must not be re-dispatched just because the native run
    // wrote no checkpoint; the answer itself closes the episode (#1195 review).
    const event = JSON.stringify({
      action: 'created',
      sender: { login: 'cipansor-bot' },
      comment: { body: '<!-- sdlc:triase -->\n\n## Triase\nok' },
      issue: { number: 818 },
    });
    const { calls, kv } = runBridge(
      {
        GH_STUB_BODY: 'edited',
        GH_STUB_RAW_COMMENTS_JSON: JSON.stringify([
          {
            user: { login: 'cipansor-bot' },
            body: '<!-- sdlc:triase -->',
            updated_at: '2026-11-30T00:00:00Z',
          },
        ]),
      },
      ['--comment'],
      event
    );
    expect(calls).not.toContain('DISPATCH');
    expect(kv['triage-sweep-818']).toEqual({ signal: signal('edited'), run: '' });
    expect(kv['triage-native-818']).toBeUndefined();
  });

  it('does not trust a triage answer older than the run it is checking', () => {
    // #1191's root cause: a completed run that triaged a different issue must
    // not be credited with an old answer on this one (#1195 review).
    const { calls } = runBridge(
      {
        KV_SEED: {
          'triage-sweep-818': { signal: signal('edited'), run: 'r1', run_at: 1790000000 },
        },
        GH_STUB_STATE_LABELS: 'open bug ready',
        GH_STUB_BODY: 'edited',
        CURL_STUB_RUNS: '{"runs":[{"id":"r1","status":"COMPLETED"}]}',
        GH_STUB_RAW_COMMENTS_JSON: JSON.stringify([
          {
            user: { login: 'cipansor-bot' },
            body: '<!-- sdlc:triase -->',
            updated_at: '2026-01-01T00:00:00Z',
          },
        ]),
      },
      ['--recover-ready']
    );
    expect(calls).toContain('DISPATCH');
  });

  it('keeps a deferred maintainer mention on a ready issue through the regular sweep', () => {
    // The scheduled flow runs the regular sweep before recovery. The sweep must
    // not finalise a mention it cannot dispatch; recovery is the pass that can.
    const seed = {
      'triage-sweep-818': {
        signal: signal('edited'),
        run: 'pending',
        mention: true,
        extra: { pending: 'activity' },
      },
    };
    const swept = runBridge(
      { KV_SEED: seed, GH_STUB_STATE_LABELS: 'open bug ready', GH_STUB_BODY: 'edited' },
      ['--sweep']
    );
    expect(swept.calls).not.toContain('DISPATCH');
    expect(swept.kv['triage-sweep-818']).toMatchObject({
      run: 'pending',
      mention: true,
      extra: { pending: 'activity' },
    });

    const recovered = runBridge(
      {
        KV_SEED: swept.kv,
        GH_STUB_STATE_LABELS: 'open bug ready',
        GH_STUB_BODY: 'edited',
        CURL_STUB_RUNS: '{"runs":[]}',
      },
      ['--recover-ready']
    );
    expect(recovered.calls).toContain('DISPATCH');
  });

  it('keeps a deferred maintainer mention on an in-progress issue through the regular sweep', () => {
    const seed = {
      'triage-sweep-818': {
        signal: signal('edited'),
        run: 'pending',
        mention: true,
        extra: { pending: 'activity' },
      },
    };
    const swept = runBridge(
      { KV_SEED: seed, GH_STUB_STATE_LABELS: 'open bug in-progress', GH_STUB_BODY: 'edited' },
      ['--sweep']
    );
    expect(swept.calls).not.toContain('DISPATCH');
    expect(swept.kv['triage-sweep-818']).toMatchObject({ run: 'pending', mention: true });

    const recovered = runBridge(
      {
        KV_SEED: swept.kv,
        GH_STUB_STATE_LABELS: 'open bug in-progress',
        GH_STUB_BODY: 'edited',
        CURL_STUB_RUNS: '{"runs":[]}',
      },
      ['--recover-ready']
    );
    expect(recovered.calls).toContain('DISPATCH');
  });

  it('waits for the run in flight when a comment changes the signal, then consumes the retry', () => {
    // Dispatching the new signal while the old run is in flight starts a second
    // run; the retry marker then starts a third after the second answers (#1195
    // review).
    const base = {
      KV_SEED: {
        'triage-sweep-818': {
          signal: signal('before'),
          run: 'r1',
          run_at: 1796000000,
        },
        'triage-retry-818': { signal: signal('after'), at: 1796000001, kind: 'activity' },
      },
      GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
      GH_STUB_STATE_LABELS: 'open bug question',
      GH_STUB_BODY: 'after',
      GH_STUB_TRIAGE_ANSWER: '0',
    };

    const waiting = runBridge(
      { ...base, CURL_STUB_RUNS: '{"runs":[{"id":"r1","status":"RUNNING"}]}' },
      ['--sweep']
    );
    expect(waiting.calls).not.toContain('DISPATCH');
    expect(waiting.kv['triage-retry-818']).toBeDefined();

    const dispatched = runBridge(
      { ...base, CURL_STUB_RUNS: '{"runs":[{"id":"r1","status":"COMPLETED"}]}' },
      ['--sweep']
    );
    expect(dispatched.calls).toContain('DISPATCH');
    expect(dispatched.kv['triage-retry-818']).toBeUndefined();
    expect(dispatched.kv['triage-sweep-818']).toMatchObject({
      signal: signal('after'),
      run: 'run-1',
    });

    const answered = runBridge(
      {
        KV_SEED: dispatched.kv,
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_STATE_LABELS: 'open bug question',
        GH_STUB_BODY: 'after',
        CURL_STUB_RUNS: '{"runs":[{"id":"run-1","status":"COMPLETED"}]}',
      },
      ['--sweep']
    );
    expect(answered.calls).not.toContain('DISPATCH');
    expect(answered.kv['triage-sweep-818']).toEqual({ signal: signal('after'), run: '' });
  });

  it('dates a body answer by its edit, not the issue updated_at', () => {
    // #1208: the body answer is compared with the activity, so a body answer
    // from an earlier episode must not close a newer non-fleet comment.
    const body = '<!-- sdlc:triase -->\n\n## Triase\nok';
    const old = JSON.stringify({
      data: {
        repository: {
          issue: {
            createdAt: '2026-01-01T00:00:00Z',
            userContentEdits: { nodes: [{ editedAt: '2025-12-31T00:00:00Z' }] },
          },
        },
      },
    });
    const fresh = JSON.stringify({
      data: {
        repository: {
          issue: {
            createdAt: '2026-01-01T00:00:00Z',
            userContentEdits: { nodes: [{ editedAt: '2026-12-02T00:00:00Z' }] },
          },
        },
      },
    });
    const base = {
      KV_SEED: {
        'triage-sweep-818': {
          signal: signal(body, 'activity'),
          run: 'r1',
          run_at: 1790000000,
        },
      },
      GH_STUB_STATE_LABELS: 'open bug ready',
      GH_STUB_BODY: body,
      GH_STUB_NONFLEET: 'activity',
      GH_STUB_NONFLEET_AT: '2026-01-01T00:00:00Z',
      GH_STUB_TRIAGE_ANSWER: '0',
      CURL_STUB_RUNS: '{"runs":[{"id":"r1","status":"COMPLETED"}]}',
    };

    const stale = runBridge({ ...base, GH_STUB_BODY_EDIT_JSON: old }, ['--recover-ready']);
    expect(stale.calls).toContain('DISPATCH');

    const covered = runBridge({ ...base, GH_STUB_BODY_EDIT_JSON: fresh }, ['--recover-ready']);
    expect(covered.calls).not.toContain('DISPATCH');
    expect(covered.kv['triage-sweep-818']).toEqual({
      signal: signal(body, 'activity'),
      run: '',
    });
  });

  it('queues a label when a side relabel run is still in flight', () => {
    // The main slot can be empty while `--relabel`/`--type-conflict` is running;
    // that run writes labels too, so a label event must not start a second one.
    const { calls, kv } = runBridge(
      {
        GH_STUB_ISSUE_LABELS: 'enhancement+priority:high',
        GH_STUB_STATE_LABELS: 'open bug priority:medium',
        CURL_STUB_RUNS: '{"runs":[{"id":"relabel-run","status":"RUNNING"}]}',
        KV_SEED: {
          'triage-sweep-818': { signal: signal(''), run: '', extra: { relabel: 'relabel-run' } },
        },
      },
      ['--stdin'],
      labeledEvent('cipansor-bot', 'priority:high')
    );
    expect(calls).not.toContain('DISPATCH');
    expect(kv['triage-retry-818']).toMatchObject({ kind: 'label' });
  });

  it('requires a reply after a queued mention, not just after the old run', () => {
    // The old run answered at 10:00:00; the maintainer mentioned the bot at
    // 10:00:30 while it was still running. The 10:00:00 answer must not satisfy
    // the mention, even with the run-clock tolerance (#1195 review).
    const answerAt = 1796000000;
    const answerIso = new Date(answerAt * 1000).toISOString().replace('.000Z', 'Z');
    const { calls, kv } = runBridge(
      {
        KV_SEED: {
          'triage-sweep-818': {
            signal: signal('before'),
            run: 'r1',
            run_at: 1795999990,
          },
          'triage-retry-818': {
            signal: signal('after'),
            at: 1796000030,
            activity_at: 1796000030,
            mention: true,
            kind: 'activity',
          },
        },
        GH_STUB_SEARCH: '2026-11-30T10:00:30Z 818',
        GH_STUB_STATE_LABELS: 'open bug question',
        GH_STUB_BODY: 'after',
        GH_STUB_RAW_COMMENTS_JSON: JSON.stringify([
          {
            id: 1,
            user: { login: 'cipansor-bot' },
            body: '<!-- sdlc:triase -->',
            created_at: answerIso,
            updated_at: answerIso,
          },
        ]),
        CURL_STUB_RUNS: '{"runs":[{"id":"r1","status":"COMPLETED"}]}',
      },
      ['--sweep']
    );
    expect(calls).toContain('DISPATCH');
    expect(kv['triage-retry-818']).toBeUndefined();
    expect(kv['triage-sweep-818']).toMatchObject({
      signal: signal('after'),
      run: 'run-1',
    });
  });

  it('does not treat a basmalah prepend as a triage answer', () => {
    const summary = '<!-- sdlc:triase -->\n\n## Triase\nold';
    const body = `Bismillah\n\n${summary}`;
    const event = JSON.stringify({
      action: 'edited',
      sender: { login: 'cipansor-bot' },
      issue: { number: 818, body },
      changes: { body: { from: summary } },
    });
    const { calls, kv } = runBridge(
      { GH_STUB_BODY: body, GH_STUB_RAW_COMMENTS_JSON: '[]' },
      ['--edited'],
      event
    );
    expect(calls).not.toContain('DISPATCH');
    expect(kv['triage-sweep-818']).toBeUndefined();
  });

  it('finalises a bot summary edit with the new hash and keeps side slots', () => {
    const body = '<!-- sdlc:triase -->\n\n## Triase\nnew';
    const event = JSON.stringify({
      action: 'edited',
      sender: { login: 'cipansor-bot' },
      issue: { number: 818, body },
      changes: { body: { from: 'old body' } },
    });
    const { calls, kv } = runBridge(
      {
        KV_SEED: {
          'triage-sweep-818': {
            signal: signal('old body'),
            run: 'r1',
            run_at: 1796000000,
            extra: { conflict: 'c1' },
          },
        },
        GH_STUB_BODY: body,
        GH_STUB_RAW_COMMENTS_JSON: '[]',
      },
      ['--edited'],
      event
    );
    expect(calls).not.toContain('DISPATCH');
    expect(kv['triage-sweep-818']).toMatchObject({
      signal: signal(body),
      run: '',
      extra: { conflict: 'c1' },
    });
  });

  it('keeps a deferred mention pending when the summary edit arrives', () => {
    const body = '<!-- sdlc:triase -->\n\n## Triase\nnew';
    const event = JSON.stringify({
      action: 'edited',
      sender: { login: 'cipansor-bot' },
      issue: { number: 818, body },
      changes: { body: { from: 'before' } },
    });
    const edited = runBridge(
      {
        KV_SEED: {
          'triage-sweep-818': {
            signal: signal('before'),
            run: 'pending',
            at: 1796000000,
            mention: true,
            extra: { pending: 'activity' },
          },
        },
        GH_STUB_BODY: body,
        GH_STUB_RAW_COMMENTS_JSON: '[]',
      },
      ['--edited'],
      event
    );
    expect(edited.kv['triage-sweep-818']).toMatchObject({
      signal: signal(body),
      run: 'pending',
      at: 1796000000,
      mention: true,
      extra: { pending: 'activity' },
    });

    const recovered = runBridge(
      {
        KV_SEED: edited.kv,
        GH_STUB_STATE_LABELS: 'open bug ready',
        GH_STUB_BODY: body,
        CURL_STUB_RUNS: '{"runs":[]}',
      },
      ['--recover-ready']
    );
    expect(recovered.status).toBe(0);
    expect(recovered.calls).toContain('DISPATCH');
  });

  it('keeps the activity time when a deferred mention is dispatched', () => {
    const { calls, kv, status } = runBridge(
      {
        KV_SEED: {
          'triage-sweep-818': {
            signal: signal('body'),
            run: 'pending',
            at: 1796000000,
            activity_at: 1796000000,
            mention: true,
            extra: { pending: 'activity' },
          },
        },
        GH_STUB_STATE_LABELS: 'open bug ready',
        GH_STUB_BODY: 'body',
        CURL_STUB_RUNS: '{"runs":[]}',
      },
      ['--recover-ready']
    );
    expect(status).toBe(0);
    expect(calls).toContain('DISPATCH');
    expect(kv['triage-sweep-818']).toMatchObject({
      run: 'run-1',
      activity_at: 1796000000,
    });
  });

  it('keeps a label queued after the main run when the summary edit arrives', () => {
    const body = '<!-- sdlc:triase -->\n\n## Triase\nnew';
    const event = JSON.stringify({
      action: 'edited',
      sender: { login: 'cipansor-bot' },
      issue: { number: 818, body },
      changes: { body: { from: 'before' } },
    });
    const edited = runBridge(
      {
        KV_SEED: {
          'triage-sweep-818': {
            signal: signal('before'),
            run: 'r1',
            run_at: 1796000000,
            extra: { pending: 'label' },
          },
        },
        GH_STUB_BODY: body,
        GH_STUB_RAW_COMMENTS_JSON: '[]',
      },
      ['--edited'],
      event
    );
    // The summary answers the main run; the label request must survive the
    // conditional update, then the recovery pass must still see it.
    expect(edited.kv['triage-sweep-818']).toMatchObject({
      run: '',
      extra: { pending: 'label' },
    });

    const recovered = runBridge(
      {
        KV_SEED: edited.kv,
        GH_STUB_STATE_LABELS: 'open bug ready',
        GH_STUB_ISSUE_LABELS: 'bug+priority:high',
        GH_STUB_BODY: body,
        CURL_STUB_RUNS: '{"runs":[]}',
      },
      ['--recover-ready']
    );
    expect(recovered.calls).toContain('DISPATCH');
    expect(recovered.kv['triage-sweep-818']).toMatchObject({ run: 'run-1' });
  });

  it('keeps a deferred label pending when the summary edit arrives', () => {
    const body = '<!-- sdlc:triase -->\n\n## Triase\nnew';
    const event = JSON.stringify({
      action: 'edited',
      sender: { login: 'cipansor-bot' },
      issue: { number: 818, body },
      changes: { body: { from: 'before' } },
    });
    const edited = runBridge(
      {
        KV_SEED: {
          'triage-sweep-818': {
            signal: signal('before'),
            run: 'pending',
            at: 1796000000,
            extra: { pending: 'label' },
          },
        },
        GH_STUB_BODY: body,
        GH_STUB_RAW_COMMENTS_JSON: '[]',
      },
      ['--edited'],
      event
    );
    expect(edited.kv['triage-sweep-818']).toMatchObject({
      signal: signal(body),
      run: 'pending',
      at: 1796000000,
      extra: { pending: 'label' },
    });

    const recovered = runBridge(
      {
        KV_SEED: edited.kv,
        GH_STUB_STATE_LABELS: 'open bug ready',
        GH_STUB_ISSUE_LABELS: 'bug+priority:high',
        GH_STUB_BODY: body,
        CURL_STUB_RUNS: '{"runs":[]}',
      },
      ['--recover-ready']
    );
    expect(recovered.status).toBe(0);
    expect(recovered.calls).toContain('DISPATCH');
  });

  it('accepts a reply published after the comment but before the workflow ran', () => {
    // The maintainer commented at 10:00:05; the bot replied at 10:00:20; the
    // runner only processed the comment at 10:00:35. The reply answers the
    // comment, so the queued retry must be finalised, not dispatched again.
    const replyAt = 1796032820;
    const replyIso = new Date(replyAt * 1000).toISOString().replace('.000Z', 'Z');
    const { calls, kv, status } = runBridge(
      {
        KV_SEED: {
          'triage-sweep-818': {
            signal: signal('before'),
            run: 'r1',
            run_at: 1796032800,
          },
          'triage-retry-818': {
            signal: signal('after'),
            at: 1796032835,
            activity_at: 1796032805,
            mention: true,
            kind: 'activity',
          },
        },
        GH_STUB_SEARCH: '2026-11-30T10:00:05Z 818',
        GH_STUB_STATE_LABELS: 'open bug question',
        GH_STUB_BODY: 'after',
        GH_STUB_RAW_COMMENTS_JSON: JSON.stringify([
          {
            id: 1,
            user: { login: 'cipansor-bot' },
            body: '<!-- sdlc:triase -->',
            created_at: replyIso,
            updated_at: replyIso,
          },
        ]),
        CURL_STUB_RUNS: '{"runs":[{"id":"r1","status":"COMPLETED"}]}',
      },
      ['--sweep']
    );
    expect(status).toBe(0);
    expect(calls).not.toContain('DISPATCH');
    expect(kv['triage-retry-818']).toBeUndefined();
    expect(kv['triage-sweep-818']).toMatchObject({
      signal: signal('after'),
      run: '',
    });
  });

  it('queues a comment with its GitHub creation time, not the runner time', () => {
    const event = JSON.stringify({
      action: 'created',
      sender: { login: 'adminypc' },
      issue: { number: 818 },
      comment: {
        body: '@cipansor-bot koreksi',
        author_association: 'MEMBER',
        created_at: '2026-11-30T10:00:05Z',
      },
    });
    const { kv, status } = runBridge(
      {
        KV_SEED: {
          'triage-sweep-818': {
            signal: signal('before'),
            run: 'r1',
            run_at: 1796000000,
          },
        },
        GH_STUB_BODY: 'after',
        CURL_STUB_RUNS: '{"runs":[{"id":"r1","status":"RUNNING"}]}',
      },
      ['--comment'],
      event
    );
    expect(status).toBe(0);
    expect(kv['triage-retry-818']).toMatchObject({
      activity_at: 1796032805,
      mention: true,
    });
  });

  it('uses the edited version of the comment that the signal hashes', () => {
    // The reporter commented at 10:00:05, the bot replied at 10:00:20, and the
    // reporter edited the comment at 10:00:25 before the runner read it at
    // 10:00:35. The reply predates the version the signal hashes, so the sweep
    // must dispatch instead of consuming the queue as answered.
    const event = JSON.stringify({
      action: 'created',
      sender: { login: 'reporter' },
      issue: { number: 818 },
      comment: {
        id: 77,
        body: 'repro',
        author_association: 'NONE',
        created_at: '2026-11-30T10:00:05Z',
      },
    });
    const live = JSON.stringify([
      {
        id: 77,
        user: { login: 'reporter' },
        body: 'repro + details',
        created_at: '2026-11-30T10:00:05Z',
        updated_at: '2026-11-30T10:00:25Z',
      },
      {
        id: 78,
        user: { login: 'cipansor-bot' },
        body: '<!-- sdlc:triase -->',
        created_at: '2026-11-30T10:00:20Z',
        updated_at: '2026-11-30T10:00:20Z',
      },
    ]);
    const first = runBridge(
      {
        KV_SEED: {
          'triage-sweep-818': {
            signal: signal('before'),
            run: 'r1',
            run_at: 1796032800,
          },
        },
        GH_STUB_BODY: 'body',
        GH_STUB_RAW_COMMENTS_JSON: live,
        CURL_STUB_RUNS: '{"runs":[{"id":"r1","status":"RUNNING"}]}',
      },
      ['--comment'],
      event
    );
    expect(first.status).toBe(0);
    expect(first.kv['triage-retry-818']).toMatchObject({ activity_at: 1796032825 });

    const second = runBridge(
      {
        KV_SEED: first.kv,
        GH_STUB_BODY: 'body',
        GH_STUB_RAW_COMMENTS_JSON: live,
        GH_STUB_SEARCH: '2026-11-30T10:00:05Z 818',
        GH_STUB_STATE_LABELS: 'open bug question',
        CURL_STUB_RUNS: '{"runs":[{"id":"r1","status":"COMPLETED"}]}',
      },
      ['--sweep']
    );
    expect(second.status).toBe(0);
    expect(second.calls).toContain('DISPATCH');
    expect(second.kv['triage-retry-818']).toBeUndefined();
  });

  it('uses the latest body edit time for a body-edit event', () => {
    // The event payload says 10:00:05, the reporter edited the body again at
    // 10:00:25, and the bot replied at 10:00:20. The reply predates the body the
    // signal hashes, so the sweep must dispatch, not consume the queue.
    const event = JSON.stringify({
      action: 'edited',
      sender: { login: 'reporter' },
      issue: { number: 818, body: 'body', updated_at: '2026-11-30T10:00:05Z' },
      changes: { body: { from: 'old' } },
    });
    const bodyEdit = JSON.stringify({
      data: {
        repository: {
          issue: {
            createdAt: '2026-11-30T10:00:00Z',
            userContentEdits: {
              nodes: [{ editedAt: '2026-11-30T10:00:25Z', editor: { login: 'reporter' } }],
            },
          },
        },
      },
    });
    const reply = JSON.stringify([
      {
        id: 78,
        user: { login: 'cipansor-bot' },
        body: '<!-- sdlc:triase -->',
        created_at: '2026-11-30T10:00:20Z',
        updated_at: '2026-11-30T10:00:20Z',
      },
    ]);
    const first = runBridge(
      {
        KV_SEED: {
          'triage-sweep-818': {
            signal: signal('before'),
            run: 'r1',
            run_at: 1796032800,
          },
        },
        GH_STUB_BODY: 'body',
        GH_STUB_BODY_EDIT_JSON: bodyEdit,
        GH_STUB_RAW_COMMENTS_JSON: reply,
        CURL_STUB_RUNS: '{"runs":[{"id":"r1","status":"RUNNING"}]}',
      },
      ['--edited'],
      event
    );
    expect(first.status).toBe(0);
    expect(first.kv['triage-retry-818']).toMatchObject({ activity_at: 1796032825 });

    const second = runBridge(
      {
        KV_SEED: first.kv,
        GH_STUB_BODY: 'body',
        GH_STUB_BODY_EDIT_JSON: bodyEdit,
        GH_STUB_RAW_COMMENTS_JSON: reply,
        GH_STUB_SEARCH: '2026-11-30T10:00:05Z 818',
        GH_STUB_STATE_LABELS: 'open bug question',
        CURL_STUB_RUNS: '{"runs":[{"id":"r1","status":"COMPLETED"}]}',
      },
      ['--sweep']
    );
    expect(second.status).toBe(0);
    expect(second.calls).toContain('DISPATCH');
    expect(second.kv['triage-retry-818']).toBeUndefined();
  });

  it('ignores a bot basmalah edit when dating a reporter body edit', () => {
    // The reporter edited at 10:00:05; the bot replied at 10:00:20; the basmalah
    // workflow edited the body at 10:00:25. The reply answers the reporter's
    // edit, so the bot edit must not move the cutoff past the reply.
    const event = JSON.stringify({
      action: 'edited',
      sender: { login: 'reporter' },
      issue: { number: 818, body: 'body', updated_at: '2026-11-30T10:00:05Z' },
      changes: { body: { from: 'old' } },
    });
    const bodyEdit = JSON.stringify({
      data: {
        repository: {
          issue: {
            createdAt: '2026-11-30T10:00:00Z',
            userContentEdits: {
              nodes: [
                { editedAt: '2026-11-30T10:00:05Z', editor: { login: 'reporter' } },
                { editedAt: '2026-11-30T10:00:25Z', editor: { login: 'cipansor-bot' } },
              ],
            },
          },
        },
      },
    });
    const reply = JSON.stringify([
      {
        id: 78,
        user: { login: 'cipansor-bot' },
        body: '<!-- sdlc:triase -->',
        created_at: '2026-11-30T10:00:20Z',
        updated_at: '2026-11-30T10:00:20Z',
      },
    ]);
    const first = runBridge(
      {
        KV_SEED: {
          'triage-sweep-818': {
            signal: signal('before'),
            run: 'r1',
            run_at: 1796032800,
          },
        },
        GH_STUB_BODY: 'body',
        GH_STUB_BODY_EDIT_JSON: bodyEdit,
        GH_STUB_RAW_COMMENTS_JSON: reply,
        CURL_STUB_RUNS: '{"runs":[{"id":"r1","status":"RUNNING"}]}',
      },
      ['--edited'],
      event
    );
    expect(first.status).toBe(0);
    expect(first.kv['triage-retry-818']).toMatchObject({ activity_at: 1796032805 });

    const second = runBridge(
      {
        KV_SEED: first.kv,
        GH_STUB_BODY: 'body',
        GH_STUB_BODY_EDIT_JSON: bodyEdit,
        GH_STUB_RAW_COMMENTS_JSON: reply,
        GH_STUB_SEARCH: '2026-11-30T10:00:05Z 818',
        GH_STUB_STATE_LABELS: 'open bug question',
        CURL_STUB_RUNS: '{"runs":[{"id":"r1","status":"COMPLETED"}]}',
      },
      ['--sweep']
    );
    expect(second.status).toBe(0);
    expect(second.calls).not.toContain('DISPATCH');
    expect(second.kv['triage-retry-818']).toBeUndefined();
  });

  it('uses the latest non-fleet edit when a maintainer edits after a reporter', () => {
    // Reporter edit 10:00:05, bot reply 10:00:20, maintainer edit 10:00:25,
    // basmalah bot edit 10:00:30. The queued hash is the maintainer version, so
    // the reply must not be accepted as its answer.
    const event = JSON.stringify({
      action: 'edited',
      sender: { login: 'reporter' },
      issue: { number: 818, body: 'body', updated_at: '2026-11-30T10:00:05Z' },
      changes: { body: { from: 'old' } },
    });
    const bodyEdit = JSON.stringify({
      data: {
        repository: {
          issue: {
            createdAt: '2026-11-30T10:00:00Z',
            userContentEdits: {
              nodes: [
                { editedAt: '2026-11-30T10:00:05Z', editor: { login: 'reporter' } },
                { editedAt: '2026-11-30T10:00:25Z', editor: { login: 'maintainer' } },
                { editedAt: '2026-11-30T10:00:30Z', editor: { login: 'cipansor-bot' } },
              ],
            },
          },
        },
      },
    });
    const reply = JSON.stringify([
      {
        id: 78,
        user: { login: 'cipansor-bot' },
        body: '<!-- sdlc:triase -->',
        created_at: '2026-11-30T10:00:20Z',
        updated_at: '2026-11-30T10:00:20Z',
      },
    ]);
    const first = runBridge(
      {
        KV_SEED: {
          'triage-sweep-818': {
            signal: signal('before'),
            run: 'r1',
            run_at: 1796032800,
          },
        },
        GH_STUB_BODY: 'body',
        GH_STUB_BODY_EDIT_JSON: bodyEdit,
        GH_STUB_RAW_COMMENTS_JSON: reply,
        CURL_STUB_RUNS: '{"runs":[{"id":"r1","status":"RUNNING"}]}',
      },
      ['--edited'],
      event
    );
    expect(first.status).toBe(0);
    expect(first.kv['triage-retry-818']).toMatchObject({ activity_at: 1796032825 });

    const second = runBridge(
      {
        KV_SEED: first.kv,
        GH_STUB_BODY: 'body',
        GH_STUB_BODY_EDIT_JSON: bodyEdit,
        GH_STUB_RAW_COMMENTS_JSON: reply,
        GH_STUB_SEARCH: '2026-11-30T10:00:05Z 818',
        GH_STUB_STATE_LABELS: 'open bug question',
        CURL_STUB_RUNS: '{"runs":[{"id":"r1","status":"COMPLETED"}]}',
      },
      ['--sweep']
    );
    expect(second.status).toBe(0);
    expect(second.calls).toContain('DISPATCH');
    expect(second.kv['triage-retry-818']).toBeUndefined();
  });

  it('keeps the webhook time when the edit history lags behind it', () => {
    // The API history still says 10:00:05 while the event payload says 10:00:25;
    // the bot replied at 10:00:20. The event time is the lower bound, so the
    // reply must not be accepted as an answer to the newer edit.
    const event = JSON.stringify({
      action: 'edited',
      sender: { login: 'reporter' },
      issue: { number: 818, body: 'body', updated_at: '2026-11-30T10:00:25Z' },
      changes: { body: { from: 'old' } },
    });
    const bodyEdit = JSON.stringify({
      data: {
        repository: {
          issue: {
            createdAt: '2026-11-30T10:00:00Z',
            userContentEdits: {
              nodes: [{ editedAt: '2026-11-30T10:00:05Z', editor: { login: 'reporter' } }],
            },
          },
        },
      },
    });
    const reply = JSON.stringify([
      {
        id: 78,
        user: { login: 'cipansor-bot' },
        body: '<!-- sdlc:triase -->',
        created_at: '2026-11-30T10:00:20Z',
        updated_at: '2026-11-30T10:00:20Z',
      },
    ]);
    const first = runBridge(
      {
        KV_SEED: {
          'triage-sweep-818': {
            signal: signal('before'),
            run: 'r1',
            run_at: 1796032800,
          },
        },
        GH_STUB_BODY: 'body',
        GH_STUB_BODY_EDIT_JSON: bodyEdit,
        GH_STUB_RAW_COMMENTS_JSON: reply,
        CURL_STUB_RUNS: '{"runs":[{"id":"r1","status":"RUNNING"}]}',
      },
      ['--edited'],
      event
    );
    expect(first.status).toBe(0);
    expect(first.kv['triage-retry-818']).toMatchObject({ activity_at: 1796032825 });

    const second = runBridge(
      {
        KV_SEED: first.kv,
        GH_STUB_BODY: 'body',
        GH_STUB_BODY_EDIT_JSON: bodyEdit,
        GH_STUB_RAW_COMMENTS_JSON: reply,
        GH_STUB_SEARCH: '2026-11-30T10:00:25Z 818',
        GH_STUB_STATE_LABELS: 'open bug question',
        CURL_STUB_RUNS: '{"runs":[{"id":"r1","status":"COMPLETED"}]}',
      },
      ['--sweep']
    );
    expect(second.status).toBe(0);
    expect(second.calls).toContain('DISPATCH');
    expect(second.kv['triage-retry-818']).toBeUndefined();
  });

  it('records a finished checkpoint when the triage body edit arrives', () => {
    const body = '<!-- sdlc:triase -->\n\n## Triase\nok';
    const event = JSON.stringify({
      action: 'edited',
      sender: { login: 'cipansor-bot' },
      issue: { number: 818, body },
      changes: { body: { from: 'old' } },
    });
    const { calls, kv } = runBridge(
      { GH_STUB_BODY: body, GH_STUB_RAW_COMMENTS_JSON: '[]' },
      ['--edited'],
      event
    );
    expect(calls).not.toContain('DISPATCH');
    expect(kv['triage-sweep-818']).toEqual({ signal: signal(body), run: '' });
  });

  // ---- #1031 review: legacy-marker migration edge cases --------------------

  const sweepMarkerComment = (n: number, body: string, id = 900) => ({
    id,
    body,
    issue_url: `https://api.github.com/repos/o/r/issues/${n}`,
    user: { login: 'github-actions[bot]' },
    updated_at: '2026-11-11T05:00:00Z',
  });

  it('adopts a legacy sweep marker that sits past the first page of comments', () => {
    // #1031 review: `gh api --paginate` runs the filter per page, so a page with
    // no marker must emit nothing (not `null`) and the *last* line of the whole
    // listing must win. The marker is the 101st comment here.
    const { calls, kv } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'edited',
        GH_STUB_COMMENTS_JSON: JSON.stringify([sweepMarkerComment(818, 'just a comment', 500)]),
        GH_STUB_LEGACY_PAGE2: JSON.stringify([
          sweepMarkerComment(
            818,
            `<!-- triage-bridge-sweep:818:${signal('edited')}:run-x -->`,
            901
          ),
        ]),
        CURL_STUB_RUNS: '{"runs":[{"id":"run-x","status":"COMPLETED"}]}',
      },
      ['--sweep']
    );
    // The marker on page 2 was adopted: the checkpoint names run-x (not a run
    // built from a `null` id), and it is finalised rather than re-dispatched.
    expect(kv['triage-sweep-818']).toEqual({ signal: signal('edited'), run: '' });
    expect(calls).not.toContain('DISPATCH');
    expect(calls).toContain('DELETE_MARKER');
  });

  it('keeps the legacy marker when the store write fails, so the run is not lost', () => {
    // #1031 review: deleting the marker before the checkpoint is stored loses the
    // only copy of the run being waited on, so the next sweep re-dispatches.
    const { calls, kv, out } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'edited',
        GH_STUB_LEGACY_BODY: `<!-- triage-bridge-sweep:818:${signal('edited')}:run-x -->`,
        CURL_STUB_KV_PUT_FAIL: '1',
        CURL_STUB_RUNS: '{"runs":[{"id":"run-x","status":"RUNNING"}]}',
      },
      ['--sweep']
    );
    // The write failed: no checkpoint, the marker is kept, and the sweep leaves
    // the issue alone instead of dispatching a second run.
    expect(kv['triage-sweep-818']).toBeUndefined();
    expect(calls).not.toContain('DELETE_MARKER');
    expect(calls).not.toContain('DISPATCH');
    expect(out).toContain('keeping it for the next sweep');
  });

  it('adopts a legacy pending marker on a ready issue in the recovery pass', () => {
    // #1031 review: the store listing is empty for a pre-KV checkpoint, and the
    // ordinary sweep skips `ready` issues — so the recovery pass must also find
    // the legacy marker, or the deferred dispatch is lost.
    const { calls, kv } = runBridge(
      {
        GH_STUB_STATE_LABELS: 'open bug ready priority:high',
        GH_STUB_BODY: 'edited',
        GH_STUB_LEGACY_BODY: `<!-- triage-bridge-sweep:818:${signal('edited')} -->`,
      },
      ['--recover-ready']
    );
    expect(calls).toContain('DISPATCH');
    expect(kv['triage-sweep-818']).toEqual({
      signal: signal('edited'),
      run: 'run-1',
      run_at: expect.any(Number),
    });
  });

  it('adopts a legacy marker whose comment sits past the comment-page cap', () => {
    // #1031 review (R673): `legacy_ready_issues` used to scan the repository's
    // comment history, so a marker past the page cap (a busy repo) was never
    // found and its deferred dispatch was lost. It now enumerates the open
    // `ready` issues and checks each for a marker, so the marker's depth in the
    // history is irrelevant.
    const { calls, kv } = runBridge(
      {
        GH_STUB_READY_ISSUES: '818',
        GH_STUB_STATE_LABELS: 'open bug ready priority:high',
        GH_STUB_BODY: 'edited',
        GH_STUB_LEGACY_BODY: `<!-- triage-bridge-sweep:818:${signal('edited')} -->`,
        // The repo-wide comment window the old discovery scanned holds no
        // marker: only the `ready`-issue enumeration can find #818.
        GH_STUB_RAW_COMMENTS: JSON.stringify([{ id: 7, body: 'ordinary chatter' }]),
      },
      ['--recover-ready']
    );
    expect(calls).toContain('/issues?state=open&labels=ready');
    expect(calls).toContain('DISPATCH');
    expect(kv['triage-sweep-818']).toEqual({
      signal: signal('edited'),
      run: 'run-1',
      run_at: expect.any(Number),
    });
  });

  it('adopts a legacy marker found on a second page of ready issues', () => {
    // #1031 review (R673): the enumeration must page, not stop at the first 100
    // `ready` issues. #818 sits on page 2 and is still adopted.
    const { calls, kv } = runBridge(
      {
        GH_STUB_READY_PAGE2: '818',
        GH_STUB_STATE_LABELS: 'open bug ready priority:high',
        GH_STUB_BODY: 'edited',
        GH_STUB_LEGACY_BODY: `<!-- triage-bridge-sweep:818:${signal('edited')} -->`,
        GH_STUB_RAW_COMMENTS: JSON.stringify([{ id: 7, body: 'ordinary chatter' }]),
      },
      ['--recover-ready']
    );
    expect(calls).toContain('page=2');
    expect(calls).toContain('DISPATCH');
    expect(kv['triage-sweep-818']).toEqual({
      signal: signal('edited'),
      run: 'run-1',
      run_at: expect.any(Number),
    });
  });

  it('deletes a status-only legacy marker on a ready issue when purging', () => {
    // #1031 review (R732): for a `ready` issue carrying only a status marker the
    // purge looked for a *sweep* marker, found none, skipped the delete — yet
    // still counted the comment as removed. The row's own id and kind are used
    // now, so the status marker is deleted and the count is honest.
    const { calls, out } = runBridge(
      {
        GH_STUB_STATE_LABELS: 'open bug ready',
        GH_STUB_LEGACY_KIND: 'state',
        GH_STUB_LEGACY_STATE: 'bug+priority:medium',
      },
      ['--purge-markers']
    );
    expect(calls).toContain('DELETE_MARKER');
    expect(out).toContain('1 legacy marker comment(s) removed.');
  });

  it('adopts a legacy pending marker on a ready issue before purging it', () => {
    // #1031 review: `--purge-markers` used to delete the marker without moving
    // the checkpoint, dropping a deferred dispatch. It adopts first.
    const { calls, kv } = runBridge(
      {
        GH_STUB_STATE_LABELS: 'open bug ready priority:high',
        GH_STUB_LEGACY_BODY: `<!-- triage-bridge-sweep:818:${signal('edited')} -->`,
      },
      ['--purge-markers']
    );
    expect(kv['triage-sweep-818']).toEqual({ signal: signal('edited'), run: 'pending' });
    expect(calls).toContain('DELETE_MARKER');
  });

  it('records the sweep checkpoint when the label-state read fails, instead of aborting', () => {
    // #1031 review: a failed `issue_state` read left `state` unset, and under
    // `set -u` the unguarded expansion aborted the script *after* the dispatch —
    // so the run was never recorded and the next sweep dispatched again.
    const { calls, status, kv } = runBridge(
      {
        GH_STUB_ISSUE_LABELS_FAIL: '1',
        GH_STUB_BODY: 'triaged',
      },
      ['--stdin'],
      labeledEvent('cipansor-bot', 'bug')
    );
    expect(calls).toContain('DISPATCH');
    expect(status).toBe(0);
    expect(kv['triage-sweep-818']).toEqual({
      signal: signal('triaged'),
      run: 'run-1',
      run_kind: 'label',
      run_at: expect.any(Number),
    });
    expect(kv['triage-state-818']).toBeUndefined();
  });

  it('still records the sweep checkpoint when the state write fails', () => {
    // The state write is best effort: a store hiccup on the state key must not
    // abort (set -e) before the sweep checkpoint of the accepted dispatch is
    // written, or the next sweep would dispatch the same activity again.
    const { calls, status, kv } = runBridge(
      {
        GH_STUB_ISSUE_LABELS: 'bug+priority:high',
        GH_STUB_BODY: 'triaged',
        CURL_STUB_KV_PUT_FAIL: '1',
      },
      ['--stdin'],
      labeledEvent('cipansor-bot', 'bug')
    );
    expect(calls).toContain('DISPATCH');
    expect(status).toBe(0);
    expect(kv['triage-state-818']).toBeUndefined();
    expect(kv['triage-sweep-818']).toBeUndefined();
  });

  it('collapses a label burst that began before the migration, via the legacy state marker', () => {
    // #1031 review: with no state in the store, a second label of a burst that
    // started before the deploy started a second run. The legacy state marker is
    // adopted and the burst collapses.
    const { calls, out, kv } = runBridge(
      {
        GH_STUB_ISSUE_LABELS: 'bug+priority:high',
        GH_STUB_LEGACY_STATE: 'bug+priority:high',
        GH_STUB_LEGACY_STATE_AT: new Date().toUTCString(),
      },
      ['--stdin'],
      labeledEvent('cipansor-bot', 'priority:high')
    );
    expect(calls).not.toContain('DISPATCH');
    expect(out).toContain('burst collapsed');
    expect(kv['triage-state-818']).toMatchObject({ state: 'bug+priority:high' });
  });

  // ---- #877: bounded deterministic retry for a payload-less dispatch -------

  it('raises the attempt counter on each infra-failed run, scoped to the signal', () => {
    // A FAILED run re-dispatches the same issue, and the attempt is counted in
    // the checkpoint itself (not a key of its own), written with the new run id.
    const { calls, kv } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'edited',
        KV_SEED: { 'triage-sweep-818': { signal: signal('edited'), run: 'run-x' } },
        CURL_STUB_RUNS: '{"runs":[{"id":"run-x","status":"FAILED"}]}',
      },
      ['--sweep']
    );
    expect(calls).toContain('DISPATCH');
    expect(kv['triage-sweep-818']).toEqual({
      signal: signal('edited'),
      run: 'run-1',
      run_at: expect.any(Number),
      attempt: 1,
    });
  });

  it('stops retrying an issue once ATTEMPT_MAX is reached, finalising the checkpoint', () => {
    // #877: an issue whose every run dies must not re-dispatch on every sweep
    // forever. At the cap the main slot is finalised (so the sweep stops) and a
    // warning is emitted for a human. With no side slot the checkpoint is a plain
    // finished one and the attempt count goes with it.
    const { calls, out, kv } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'edited',
        KV_SEED: {
          'triage-sweep-818': { signal: signal('edited'), run: 'run-x', attempt: 3 },
        },
        CURL_STUB_RUNS: '{"runs":[{"id":"run-x","status":"FAILED"}]}',
      },
      ['--sweep']
    );
    expect(calls).not.toContain('DISPATCH');
    expect(out).toContain('attempt cap');
    expect(kv['triage-sweep-818']).toEqual({ signal: signal('edited'), run: '' });
  });

  it('keeps a pending side slot when the attempt cap finalises the main slot', () => {
    // #877 review, "batas retry menghilangkan pemulihan label": one issue can
    // carry a main run and a deferred (`pending`) side response in the same
    // checkpoint. Finalising the whole checkpoint at the main cap — dropping
    // `extra` — would lose that deferred relabel/conflict, so the label could
    // stay wrong. The cap must finalise only the main slot and keep the side
    // slot queued for the next pass.
    //
    // The pool is full here, so the cap's fall-through defers instead of
    // dispatching: the checkpoint itself shows what survived. The deferred
    // (`pending`) main slot carries the side slot forward, and the attempt count
    // stays (the episode is not over).
    const { calls, out, kv } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'edited',
        MAX_INFLIGHT: '1',
        KV_SEED: {
          'triage-sweep-818': {
            signal: signal('edited'),
            run: 'run-x',
            attempt: 3,
            extra: { conflict: 'pending' },
          },
          // The pre-fix bridge read the count from its own `triage-attempt-<n>`
          // key; seeding it too makes this a true fail-before: on the old bridge
          // the cap branch finalised the whole checkpoint (dropping `extra`) and
          // returned, so the side slot was lost. The fixed bridge ignores this
          // key (the count rides in the checkpoint now).
          'triage-attempt-818': { signal: signal('edited'), count: 3 },
        },
        CURL_STUB_RUNS: '{"runs":[{"id":"run-x","status":"FAILED"},{"status":"RUNNING"}]}',
      },
      ['--sweep']
    );
    expect(out).toContain('attempt cap');
    // The pool is full, so the side response is not dispatched yet — but it is
    // not lost: it is carried into the deferred checkpoint.
    expect(calls).not.toContain('DISPATCH');
    expect(kv['triage-sweep-818']).toMatchObject({
      run: 'pending',
      attempt: 3,
      extra: { conflict: 'pending' },
    });
  });

  it('keeps a failed side slot when the attempt cap finalises the main slot on --recover-ready', () => {
    // #877 review, "batas retry menghilangkan pemulihan label": the cap branch
    // is shared by the ordinary sweep and the `--recover-ready` pass. On a
    // `ready` issue only the recovery pass reaches it, so the same guarantee
    // must hold there: the main slot is finalised, the failed `extra` side slot
    // survives, and the recovery still queues the side response.
    //
    // A *failed* (not `pending`) side run is used deliberately: the recovery
    // pass skips a `pending` checkpoint while the pool is full, so a `pending`
    // side slot would never reach the cap branch here. The pool is full, so the
    // cap's fall-through defers; the deferred main slot carries the failed side
    // run forward, and the checkpoint itself shows it survived.
    const { calls, out, kv } = runBridge(
      {
        GH_STUB_STATE_LABELS: 'open bug ready',
        GH_STUB_BODY: 'edited',
        MAX_INFLIGHT: '1',
        KV_SEED: {
          'triage-sweep-818': {
            signal: signal('edited'),
            run: 'run-x',
            attempt: 3,
            extra: { relabel: 'relabel-x' },
          },
          'triage-attempt-818': { signal: signal('edited'), count: 3 },
        },
        CURL_STUB_RUNS:
          '{"runs":[{"id":"run-x","status":"FAILED"},{"id":"relabel-x","status":"FAILED"},{"status":"RUNNING"}]}',
      },
      ['--recover-ready']
    );
    expect(out).toContain('attempt cap');
    expect(calls).not.toContain('DISPATCH');
    expect(kv['triage-sweep-818']).toMatchObject({
      run: 'pending',
      extra: { relabel: 'relabel-x' },
    });
  });

  it('clears the attempt counter when the run completes, so a later episode starts fresh', () => {
    const { calls, kv } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'edited',
        KV_SEED: {
          'triage-sweep-818': { signal: signal('edited'), run: 'run-x', attempt: 2 },
        },
        CURL_STUB_RUNS: '{"runs":[{"id":"run-x","status":"COMPLETED"}]}',
      },
      ['--sweep']
    );
    expect(calls).not.toContain('DISPATCH');
    expect(kv['triage-sweep-818']).toEqual({ signal: signal('edited'), run: '' });
  });

  it('counts a fresh signal from zero, not from the previous episode', () => {
    // The counter is scoped to the activity signal: an edited description is a
    // new episode, so the previous episode's count must not shorten it.
    const { kv } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'edited-again',
        KV_SEED: {
          'triage-sweep-818': { signal: signal('edited'), run: 'run-x', attempt: 3 },
        },
      },
      ['--sweep']
    );
    // A fresh signal re-dispatches with the count reset (no attempt field).
    expect(kv['triage-sweep-818']).toEqual({
      signal: signal('edited-again'),
      run: 'run-1',

      run_at: expect.any(Number),
    });
  });

  it('carries the attempt count across a deferral, so a full pool cannot reset the budget', () => {
    // #877 review, "antrean penuh mengulang anggaran retry": a run that failed
    // while the pool was full is deferred (`pending`) with its attempt count, and
    // the next dispatch continues from that count rather than restarting at 0.
    const deferred = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'edited',
        MAX_INFLIGHT: '1',
        KV_SEED: {
          'triage-sweep-818': { signal: signal('edited'), run: 'run-x', attempt: 1 },
        },
        CURL_STUB_RUNS: '{"runs":[{"id":"run-x","status":"FAILED"},{"status":"RUNNING"}]}',
      },
      ['--sweep']
    );
    expect(deferred.kv['triage-sweep-818']).toMatchObject({
      run: 'pending',
      attempt: 2,
    });
  });

  it('loses neither the attempt count nor the run when the checkpoint write fails', () => {
    // #877 review, "kegagalan tulis KV memulihkan retry": the count rides in the
    // same conditional write as the run id, so a write that fails leaves the old
    // checkpoint untouched — the next sweep reads the same count and run, and the
    // budget is not reset by a partial write.
    const { kv } = runBridge(
      {
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'edited',
        CURL_STUB_KV_PUT_FAIL: '1',
        KV_SEED: {
          'triage-sweep-818': { signal: signal('edited'), run: 'run-x', attempt: 1 },
        },
        CURL_STUB_RUNS: '{"runs":[{"id":"run-x","status":"FAILED"}]}',
      },
      ['--sweep']
    );
    // The store kept the prior value: the run and the count survive together.
    expect(kv['triage-sweep-818']).toEqual({
      signal: signal('edited'),
      run: 'run-x',
      attempt: 1,
    });
  });
});

describe('pr-lifecycle.sh review-gate dispatch claim (#1083)', () => {
  const PR = '1085';
  const HEAD = 'aaaaaaaaaaaa';
  const CLAIM = `review-gate-${PR}-${HEAD}`;
  const now = () => Math.floor(Date.now() / 1000);

  // A green, ready, unreviewed head: the exact state that used to double-dispatch.
  const greenReady = (env: Record<string, unknown> = {}) => ({
    GH_STUB_CHECKS: GREEN_CHECKS,
    GH_STUB_REVIEWS: '[]',
    GH_STUB_PR_STATE: 'OPEN',
    GH_STUB_PR_DRAFT: 'false',
    GH_STUB_PR_HEAD: HEAD,
    ...env,
  });

  it('dispatches once and records a claim when no run has claimed the head', () => {
    const { calls, kv } = runLifecycle(greenReady(), [PR, HEAD]);
    expect(calls).toContain('DISPATCH');
    expect(kv[CLAIM]).toMatchObject({ attempt: 1 });
  });

  it('does not dispatch when another run already holds a fresh claim', () => {
    // The second of the two same-second runs that produced PR #1052's three
    // APPROVED reviews: it reads "not reviewed yet" too, but the claim it cannot
    // create is what stops it. Before the claim existed this dispatched.
    const { calls, out } = runLifecycle(
      greenReady({ KV_SEED: { [CLAIM]: { at: now(), attempt: 1 } } }),
      [PR, HEAD]
    );
    expect(calls).not.toContain('DISPATCH');
    expect(out).toContain('already working on it');
  });

  it('re-dispatches a stale claim whose gate never posted a review', () => {
    // The claim is old (past the stale window) and the attempt budget is not
    // spent, so a dispatch that died in infrastructure is retried.
    const { calls, kv } = runLifecycle(
      greenReady({ KV_SEED: { [CLAIM]: { at: now() - 3600, attempt: 1 } } }),
      [PR, HEAD]
    );
    expect(calls).toContain('DISPATCH');
    expect(kv[CLAIM]).toMatchObject({ attempt: 2 });
  });

  it('stops re-dispatching once the attempt budget is spent', () => {
    const { calls, out } = runLifecycle(
      greenReady({ KV_SEED: { [CLAIM]: { at: now() - 3600, attempt: 3 } } }),
      [PR, HEAD]
    );
    expect(calls).not.toContain('DISPATCH');
    expect(out).toContain('leaving it for a human');
  });

  it('releases the claim when the dispatch fails, so a re-request retries at once', () => {
    const { calls, kv } = runLifecycle(greenReady({ CURL_STUB_DISPATCH_CODE: '502' }), [PR, HEAD]);
    expect(calls).toContain('DISPATCH');
    expect(kv[CLAIM]).toBeUndefined();
  });

  it('dispatches when the head was already reviewed, so the claim never blocks a new head', () => {
    // The pre-existing idempotency still short-circuits first: a reviewed head
    // needs no claim at all.
    const { calls, kv } = runLifecycle(
      greenReady({
        GH_STUB_REVIEWS: JSON.stringify([{ user: { login: 'cipansor-bot' }, commit_id: HEAD }]),
      }),
      [PR, HEAD]
    );
    expect(calls).not.toContain('DISPATCH');
    expect(kv[CLAIM]).toBeUndefined();
  });
});

describe('lifecycle-cleanup.sh (#1083)', () => {
  it('releases both lifecycle labels from a closed issue', () => {
    const { calls } = runCleanup({ GH_STUB_CURRENT: 'ready\nin-progress\nbug' }, ['857']);
    expect(calls).toContain('ISSUE_EDIT');
    expect(calls).toContain('--remove-label ready');
    expect(calls).toContain('--remove-label in-progress');
  });

  it('leaves the non-lifecycle labels alone', () => {
    const { calls } = runCleanup({ GH_STUB_CURRENT: 'ready\nbug\npriority:high' }, ['857']);
    expect(calls).toContain('--remove-label ready');
    expect(calls).not.toContain('priority:high');
    expect(calls).not.toContain('--remove-label bug');
  });

  it('does nothing when the issue carries no lifecycle label', () => {
    const { calls, out } = runCleanup({ GH_STUB_CURRENT: 'bug\nquestion' }, ['857']);
    expect(calls).not.toContain('ISSUE_EDIT');
    expect(out).toContain('no lifecycle label');
  });

  it('strips the labels from every closed issue that still carries one (sweep)', () => {
    const { calls } = runCleanup(
      {
        GH_STUB_SEARCH: JSON.stringify({ items: [{ number: 732 }, { number: 749 }] }),
        GH_STUB_CURRENT: 'ready',
      },
      ['--sweep']
    );
    const edits = calls.split('\n').filter((l) => l.includes('ISSUE_EDIT'));
    expect(edits).toHaveLength(2);
  });

  it('fails the sweep when the closed-issue listing cannot be read', () => {
    // A failed listing must not look like "none left": that would report success
    // while closed issues keep their labels.
    const { status, out } = runCleanup({ GH_STUB_SEARCH_FAIL: '1' }, ['--sweep']);
    expect(out).toContain('::error::');
    expect(status).not.toBe(0);
  });

  it('fails when the label read fails, instead of reporting a clean cleanup (#1083)', () => {
    // A failed read must not be mistaken for "no label": the old `|| true` turned
    // an HTTP 503 into an empty list and the job went green while the labels
    // stayed. The exit status (not only the message) proves the failure.
    const { status, out } = runCleanup({ GH_STUB_CURRENT: 'ready', GH_STUB_READ_FAIL: 'state' }, [
      '857',
    ]);
    expect(out).toContain('::error::');
    expect(status).not.toBe(0);
  });

  it('leaves the labels on a reopened issue instead of stripping them (#1083)', () => {
    // `issues.closed` is delivered asynchronously and the issue can be reopened
    // before the job runs. `release_issue` used to read the labels only, so it
    // stripped `ready`/`in-progress` from an issue that is open again — and the
    // daily sweep only looks at closed issues, so nothing repaired it.
    const { calls, out } = runCleanup(
      { GH_STUB_CURRENT: 'ready\nin-progress', GH_STUB_CURRENT_STATE: 'open' },
      ['857']
    );
    expect(calls).not.toContain('ISSUE_EDIT');
    expect(out).toContain('not closed');
  });

  it('fails the run when the label removal itself fails (#1083)', () => {
    // `gh issue edit` failing must fail the run so the release is retried; a
    // green job would leave the closed issue labelled with no trace.
    const { status, out } = runCleanup({ GH_STUB_CURRENT: 'ready', GH_STUB_EDIT_FAIL: '1' }, [
      '857',
    ]);
    expect(out).toContain('::error::');
    expect(status).not.toBe(0);
  });
});

describe('lifecycle cleanup is wired into a workflow', () => {
  const read = (p: string) => readFileSync(p, 'utf8');

  it('runs on issue close and on a daily sweep, as cipansor-bot', () => {
    const wf = read(join(WORKFLOWS, 'lifecycle-cleanup.yml'));
    expect(wf).toContain('lifecycle-cleanup.sh');
    expect(wf).toMatch(/issues:[\s\S]*types:\s*\[closed\]/);
    expect(wf).toMatch(/schedule:/);
    expect(wf).toContain('--sweep');
    expect(wf).toContain('secrets.CIPANSOR_BOT_TOKEN || github.token');
  });
});

describe('issue-triage-bridge.sh native issues.opened marker', () => {
  // The automation's own `issues.opened` trigger starts a run without a bridge
  // checkpoint. The bridge marks the issue so the sweep/label/comment paths do
  // not start a second run for the same episode (#1195).
  const now = () => Math.floor(Date.now() / 1000);
  const openedEvent = (number = 818) =>
    JSON.stringify({ action: 'opened', sender: { login: 'adminypc' }, issue: { number } });
  const commentEvent = (sender: string, body: string) =>
    JSON.stringify({
      action: 'created',
      sender: { login: sender },
      issue: { number: 818, labels: [{ name: 'bug' }, { name: 'priority:high' }] },
      comment: { body },
    });

  it('marks the issue when the native issues.opened trigger starts a run', () => {
    const { kv, out } = runBridge({}, ['--opened'], openedEvent());
    expect(kv['triage-native-818']).toMatchObject({ at: expect.any(Number) });
    expect(out).toContain('native issues.opened run owns');
  });

  it('does not dispatch the sweep while the native marker is fresh', () => {
    const { calls, out } = runBridge(
      {
        KV_SEED: { 'triage-native-818': { at: now() } },
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'new issue',
      },
      ['--sweep']
    );
    expect(calls).not.toContain('DISPATCH');
    expect(out).toContain('native issues.opened run is still in flight');
  });

  it('does not dispatch a label while the native marker is fresh', () => {
    const { calls, out } = runBridge(
      { KV_SEED: { 'triage-native-818': { at: now() } } },
      ['--stdin'],
      JSON.stringify({
        action: 'labeled',
        sender: { login: 'cipansor-bot' },
        label: { name: 'priority:high' },
        issue: { number: 818, labels: [{ name: 'bug' }, { name: 'priority:high' }] },
      })
    );
    expect(calls).not.toContain('DISPATCH');
    expect(out).toContain('native issues.opened run is still in flight');
  });

  it('does not dispatch a comment while the native marker is fresh', () => {
    const { calls, out } = runBridge(
      { KV_SEED: { 'triage-native-818': { at: now() } } },
      ['--comment'],
      commentEvent('reporter', 'any update?')
    );
    expect(calls).not.toContain('DISPATCH');
    expect(out).toContain('native issues.opened run is still in flight');
  });

  it('dispatches once the native marker is stale', () => {
    const { calls } = runBridge(
      {
        KV_SEED: { 'triage-native-818': { at: now() - 1000 } },
        GH_STUB_SEARCH: '2026-10-14T02:14:15Z 818',
        GH_STUB_BODY: 'new issue',
        CURL_STUB_RUNS: '{"runs":[]}',
      },
      ['--sweep']
    );
    expect(calls).toContain('DISPATCH');
  });

  it('clears the native marker when the triage comment arrives', () => {
    const { kv, out } = runBridge(
      { KV_SEED: { 'triage-native-818': { at: now() } } },
      ['--comment'],
      commentEvent('cipansor-bot', '<!-- sdlc:triase -->\n## Triase')
    );
    expect(kv['triage-native-818']).toBeUndefined();
    expect(out).toContain('cleared the native marker');
  });
});
