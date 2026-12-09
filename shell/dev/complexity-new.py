#!/usr/bin/env python3
"""complexity-new.py: name only the NEW offenders of a failed complexity lint (shell/dev/lint-complexity.sh).

The baseline (ESLint bulk suppressions) is a count per file and rule, so one new over-limit function makes ESLint
report every old violation of that rule in that file too: agents were handed a list of 10 functions, 9 of them
someone else's debt (12-09). This only changes what is PRINTED - the pass/fail verdict stays ESLint's, as strict.

  complexity-new.py <eslint.json> <shell-dir> <repo-root> <base-rev> <eslint> <config>
    eslint.json  `eslint -f json` of the failed run (with the baseline applied)
    base-rev     what the file is compared with (the pushed range's base, else the merge-base with origin/main)

For each reported complexity message: the same rule's messages in the file's base version (linted from stdin, no
baseline) are matched by the reported line's text, so a function that was over the limit before - wherever it moved -
is old; the rest are new. A file with no new match (a renamed function, a new file) prints all of its messages.
Prints stylish-like lines on stdout; exit 0 when it printed, 1 when it couldn't (the caller prints ESLint's own).
"""
import json
import os
import subprocess
import sys
from collections import Counter

RULES = {"complexity", "sonarjs/cognitive-complexity", "max-depth", "max-lines-per-function", "max-params"}


def repo_rel(path, shell_dir, root):
    path, shell_dir, root = (os.path.realpath(p) for p in (path, shell_dir, root))   # macOS /var -> /private/var
    if path.startswith(shell_dir + os.sep):
        return "shell/" + os.path.relpath(path, shell_dir)
    return os.path.relpath(path, root)


def line_key(text, line):
    lines = text.splitlines()
    return " ".join(lines[line - 1].split()) if 0 < line <= len(lines) else ""


def base_messages(path, rel, root, base, eslint, cfg):
    """The base version's complexity messages as {rule: Counter(line text)}, or None when it has no base version."""
    try:
        old = subprocess.run(["git", "-C", root, "show", f"{base}:{rel}"], capture_output=True, check=True).stdout.decode()
    except (subprocess.CalledProcessError, OSError):
        return None
    empty = os.path.join(os.path.dirname(cfg), "complexity-none.json")
    with open(empty, "w") as f:
        f.write("{}")
    r = subprocess.run([eslint, "--config", cfg, "--suppressions-location", empty, "--no-warn-ignored", "-f", "json",
                        "--stdin", "--stdin-filename", path], input=old.encode(), capture_output=True,
                       cwd=os.path.dirname(path))
    try:
        res = json.loads(r.stdout or b"[]")
    except ValueError:
        return None
    seen = {}
    for m in (res[0]["messages"] if res else []):
        if m.get("ruleId") in RULES:
            seen.setdefault(m["ruleId"], Counter())[line_key(old, m.get("line", 0))] += 1
    return seen


def main():
    js, shell_dir, root, base, eslint, cfg = sys.argv[1:7]
    try:
        results = json.load(open(js))
    except (OSError, ValueError):
        return 1
    printed = 0
    for res in results:
        msgs = [m for m in res.get("messages", []) if m.get("severity", 0) >= 2]
        if not msgs:
            continue
        path = res["filePath"]
        rel = repo_rel(path, shell_dir, root)
        try:
            text = open(path).read()
        except OSError:
            text = ""
        old = base_messages(path, rel, root, base, eslint, cfg) if any(m.get("ruleId") in RULES for m in msgs) else {}
        keep, hidden = [], 0
        left = {r: Counter(c) for r, c in (old or {}).items()}
        for m in msgs:
            rule = m.get("ruleId")
            k = line_key(text, m.get("line", 0))
            if old is not None and rule in RULES and left.get(rule, Counter())[k] > 0:
                left[rule][k] -= 1
                hidden += 1
                continue
            keep.append(m)
        if not keep:          # nothing matched as new (renamed/moved beyond recognition): show them all
            keep, hidden = msgs, 0
        print(rel)
        for m in keep:
            print(f"  {m.get('line', 0)}:{m.get('column', 0)}  error  {m.get('message', '')}  {m.get('ruleId') or ''}")
            printed += 1
        if hidden:
            print(f"  ({hidden} older violation(s) of the same rule(s) in this file were already over the limit at"
                  f" {base[:12]} - the baseline's, not yours)")
    return 0 if printed else 1


if __name__ == "__main__":
    sys.exit(main())
