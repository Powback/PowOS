#!/usr/bin/env python3
"""delta-filter.py: a lint blocks a push only for what the push adds or changes (12-02 lint-delta).

12-01/02: at least six agents (lanes2, home-workflows, mig-*, s25-icon, voice-*) lost one or two push rounds each because
tools/lint/changed-lints.sh refused a push for shell-pitfalls / verify-scripts findings on lines that were ALREADY in a
file the push merely touched. This filter splits a line-based lint's findings into the push's own (block) and
pre-existing ones (a warning with a count, never a refusal).

  <lint> | delta-filter.py --base REV --lint NAME

stdin: one finding per line, "file:LINE: why" (file repo-relative, as changed-lints.sh passes them). A finding blocks when
  - its file is new since REV (absent there), or
  - LINE is one the working tree adds or changes against REV (`git diff -U0 REV -- file`, uncommitted edits included -
    the lints read the working tree), or a "(lines A-B)" range in its text overlaps one (a python heredoc), or
  - it is a whole-file parse failure ("bash -n", "doesn't compile:"): the file as pushed is broken.
  A whole-file rule (verify-scripts' "no `set -u`") blocks only when the file is new.
Lines that are not a finding pass through. Prints blocking findings as "FAIL <lint>: ..." and pre-existing ones as
"warn <lint> (pre-existing): ..." plus a count line. Exit 1 when one blocks, else 0.
No usable REV (no git, unknown commit): every finding blocks - the old behaviour, never a silent pass.
"""
import os
import re
import subprocess
import sys

FINDING = re.compile(r"^(?P<file>[^:\s][^:]*):(?P<line>\d+): (?P<why>.*)$")
RANGE = re.compile(r"\(lines (\d+)-(\d+)\)")
HUNK = re.compile(r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@")
WHOLE_FILE_PARSE = ("bash -n", "doesn't compile:")
NEW_FILE_ONLY = ("no `set -u`",)


def git(*a):
    return subprocess.run(["git", *a], capture_output=True, text=True)


def changed_lines(base, f, cache):
    """None = the file is new since base (every line is the push's); else the set of added/changed line numbers."""
    if f in cache:
        return cache[f]
    if git("cat-file", "-e", f"{base}:{f}").returncode != 0:
        cache[f] = None
        return None
    got = set()
    for ln in git("diff", "-U0", "--no-color", "--no-ext-diff", base, "--", f).stdout.splitlines():
        m = HUNK.match(ln)
        if m:
            start, n = int(m.group(1)), int(m.group(2) or 1)
            got.update(range(start, start + n))
    cache[f] = got
    return got


def blocks(m, base, cache):
    f, line, why = m.group("file"), int(m.group("line")), m.group("why")
    if base is None or any(k in why for k in WHOLE_FILE_PARSE):
        return True
    lines = changed_lines(base, f, cache)
    if lines is None:
        return True
    if any(k in why for k in NEW_FILE_ONLY):
        return False
    r = RANGE.search(why)
    lo, hi = (int(r.group(1)), int(r.group(2))) if r else (line, line)
    return any(lo <= n <= hi for n in lines)


def main(argv):
    base, lint = None, "lint"
    it = iter(argv)
    for a in it:
        if a == "--base":
            base = next(it, None)
        elif a == "--lint":
            lint = next(it, lint)
    if base and git("rev-parse", "--verify", "-q", f"{base}^{{commit}}").returncode != 0:
        base = None
    cache, bad, old = {}, 0, 0
    for raw in sys.stdin.read().splitlines():
        m = FINDING.match(raw)
        if not m:
            if raw.strip():
                print(raw)
            continue
        if blocks(m, base, cache):
            print(f"FAIL {lint}: {raw}")
            bad += 1
        else:
            print(f"warn {lint} (pre-existing): {raw}")
            old += 1
    if old:
        print(f"warn {lint}: {old} pre-existing finding(s) on lines this push doesn't change - not blocking; fix them when "
              f"you're there")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
