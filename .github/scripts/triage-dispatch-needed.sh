#!/bin/sh
# Apakah pencabutan label ini masih perlu dispatch triase?
#
# Dipanggil `label-guard.yml` setelah penjaga mencabut label, karena penjaga
# mencatat pencabutan tanpa membaca issue kembali. Aturannya sama dengan dua
# jalur bridge Cloud yang digantikan (`issue-triage-bridge.sh`,
# `relabel_dispatch` dan `type_conflict_dispatch`):
#
#   relabel        -> issue terbuka dan benar-benar kehilangan tipe atau
#                     prioritas (celah yang sudah diisi orang lain tidak
#                     dikirim ke agen);
#   type-conflict  -> issue terbuka, masih memegang setidaknya satu tipe, dan
#                     tipe yang ditolak pemulihannya belum kembali. Konfliknya
#                     adalah tipe yang dicabut versus tipe yang bertahan, bukan
#                     jumlah label: satu tipe pengganti pun konflik.
#
# Usage: triage-dispatch-needed.sh <number> <revoked> <type-conflict> <declined>
# Env:   REPO (owner/name), GH_TOKEN untuk `gh`.
# Prints `go=1` or `go=0` on the last line; exits non-zero when the issue cannot
# be read (the caller must then not dispatch, rather than guess).
set -eu

NUMBER="${1:?number is required}"
REVOKED="${2:-0}"
CONFLICT="${3:-0}"
DECLINED="${4:-}"
REPO="${REPO:?REPO is required}"

state=$(gh api "repos/$REPO/issues/$NUMBER" --jq '.state // empty') \
  || { echo "could not read the state of #$NUMBER" >&2; exit 1; }
labels=$(gh api "repos/$REPO/issues/$NUMBER/labels" --jq '[.[].name] | join(",")') \
  || { echo "could not read the labels of #$NUMBER" >&2; exit 1; }

types=$(printf '%s' "$labels" | tr ',' '\n' \
  | grep -cE '^(bug|enhancement|documentation|refactor|chore|security)$' || true)
prio=$(printf '%s' "$labels" | tr ',' '\n' | grep -c '^priority:' || true)

if [ "$state" != "open" ]; then
  echo "#$NUMBER is '${state:-unknown}'; nothing to dispatch."
  echo "go=0"
  exit 0
fi

if [ "$REVOKED" = "1" ] && { [ "$types" -eq 0 ] || [ "$prio" -eq 0 ]; }; then
  echo "#$NUMBER lost a type or a priority and has not regained it."
  echo "go=1"
  exit 0
fi

if [ "$CONFLICT" = "1" ] && [ "$types" -ge 1 ] && [ -n "$DECLINED" ] \
   && ! printf '%s' "$labels" | tr ',' '\n' | grep -qxF "$DECLINED"; then
  echo "#$NUMBER holds a type other than '$DECLINED'; the triage owner reconciles it."
  echo "go=1"
  exit 0
fi

echo "#$NUMBER no longer needs a relabel or a type reconciliation."
echo "go=0"
