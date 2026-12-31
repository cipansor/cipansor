"""Uji `triage-dispatch-needed.sh` dengan `gh` palsu.

Skrip ini memutuskan apakah `label-guard.yml` men-dispatch triase setelah
mencabut label. Kesalahannya tidak terlihat di layar — issue hanya diam — jadi
aturan relabel dan type-conflict diuji langsung di sini.
"""

from __future__ import annotations

import os
import pathlib
import subprocess
import tempfile
import textwrap
import unittest

SCRIPT = pathlib.Path(__file__).resolve().parents[1] / "triage-dispatch-needed.sh"


def run(state: str, labels: list[str], revoked="0", conflict="0", declined="", fail=False):
    """Jalankan skrip dengan `gh` palsu; kembalikan (exit, go, stdout)."""
    with tempfile.TemporaryDirectory() as tmp:
        gh = pathlib.Path(tmp, "gh")
        gh.write_text(
            textwrap.dedent(
                f"""\
                #!/bin/sh
                if [ "{'1' if fail else '0'}" = 1 ]; then
                  echo "boom" >&2
                  exit 1
                fi
                case "$*" in
                  *"/labels"*) echo '{','.join(labels)}' ;;
                  *) echo "{state}" ;;
                esac
                """
            )
        )
        gh.chmod(0o755)
        env = {
            "PATH": f"{tmp}:{os.environ['PATH']}",
            "REPO": "cipansor/cipansor",
            "GH_TOKEN": "t",
        }
        proc = subprocess.run(
            ["sh", str(SCRIPT), "7", revoked, conflict, declined],
            capture_output=True,
            text=True,
            env=env,
            check=False,
        )
        go = ""
        for line in proc.stdout.splitlines():
            if line.startswith("go="):
                go = line
        return proc.returncode, go, proc.stdout + proc.stderr


class TriageDispatchNeededTest(unittest.TestCase):
    def test_open_issue_missing_a_type_is_dispatched(self):
        code, go, _ = run("open", ["priority:high"], revoked="1")
        self.assertEqual((code, go), (0, "go=1"))

    def test_open_issue_missing_a_priority_is_dispatched(self):
        code, go, _ = run("open", ["bug"], revoked="1")
        self.assertEqual((code, go), (0, "go=1"))

    def test_gap_already_filled_is_not_dispatched(self):
        code, go, _ = run("open", ["bug", "priority:high"], revoked="1")
        self.assertEqual((code, go), (0, "go=0"))

    def test_closed_issue_is_never_dispatched(self):
        code, go, _ = run("closed", ["enhancement"], conflict="1", declined="bug")
        self.assertEqual((code, go), (0, "go=0"))

    def test_one_replacement_type_is_a_conflict(self):
        # The finding: `bug` removed while `enhancement` stays is one type, but
        # the taxonomy still needs reconciling.
        code, go, _ = run("open", ["enhancement"], conflict="1", declined="bug")
        self.assertEqual((code, go), (0, "go=1"))

    def test_declined_type_back_means_no_conflict(self):
        code, go, _ = run("open", ["bug"], conflict="1", declined="bug")
        self.assertEqual((code, go), (0, "go=0"))

    def test_conflict_without_a_type_is_the_relabel_path(self):
        code, go, _ = run("open", [], conflict="1", declined="bug")
        self.assertEqual((code, go), (0, "go=0"))

    def test_unreadable_issue_fails_instead_of_dispatching(self):
        code, go, out = run("open", [], revoked="1", fail=True)
        self.assertNotEqual(code, 0)
        self.assertEqual(go, "")
        self.assertIn("could not read", out)


if __name__ == "__main__":
    unittest.main()
