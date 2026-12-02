#!/usr/bin/env python3
"""verify-scripts.py: the phone checks die at push, not on the phone (12-01 check-quality, docs/research/check-quality.md:
a check that never ran or died in its own code was a FAIL nobody could act on).

  verify-scripts.py FILE...   repo-relative or absolute; only tools/phone/verify/* files are looked at

  *.sh   bash -n (it parses); an executable check (not a sourced lib) says `set -u` (or -eu/-uo pipefail/nounset)
         within its first 10 code lines - an unset $2/$3 then dies loudly at once instead of running with ""; every
         quoted-delimiter heredoc fed to python (`python3 - <<'EOF'`, `python3 -I - <<"PY"`) compiles.
  *.py   compiles; a check on lib/powcheck.py (imports powcheck) never sleeps - no time.sleep / sleep(): it waits on
         a state with Phone.wait(fn, timeout) (12-01: fixed settles were check-quality.md's race class, 80 flaky FAILs).
         Phone-side `sleep 0.03` inside a shell string (gesture pacing) is the phone's, not the check's: not matched.
Exit 0 clean, 1 with one "file:line: why" per finding. `# lint-ok: <why>` on the line silences one.
"""
import os
import re
import subprocess
import sys

SET_U = re.compile(r"^\s*set\s+(-[a-zA-Z]*u[a-zA-Z]*\b|-o\s+nounset|.*-o\s+nounset)", re.M)
USES_LIB = re.compile(r"^\s*(from\s+powcheck\s+import|import\s+powcheck)\b", re.M)
SLEEP = re.compile(r"(?<![\w\"'])(?:time\.)?sleep\s*\(")
HEREDOC = re.compile(r"\bpython3?\b[^\n<]*\s-(?:\s[^\n<]*)?\s*<<-?\s*(['\"])(\w+)\1")


def in_scope(p):
    return "tools/phone/verify/" in p.replace(os.sep, "/") and "/fixtures/" not in p


def py_ok(src, name):
    try:
        compile(src, name, "exec")
        return None
    except SyntaxError as e:
        return f"{e.msg} (line {e.lineno} of the python)"


def check_sh(path, text):
    out = []
    r = subprocess.run(["bash", "-n", path], capture_output=True, text=True)
    if r.returncode:
        out.append(f"{path}:1: bash -n: {r.stderr.strip().splitlines()[0] if r.stderr.strip() else 'does not parse'}")
    lines = text.splitlines()
    # its head: the comment header plus its first 10 code lines (queue.sh's header alone is 70 lines)
    code = [i for i, ln in enumerate(lines) if ln.strip() and not ln.lstrip().startswith("#")]
    head = "\n".join(lines[:code[min(9, len(code) - 1)] + 1] if code else lines)
    if os.access(path, os.X_OK) and not SET_U.search(head) and "lint-ok" not in head:
        out.append(f"{path}:1: no `set -u` in its first 10 code lines (an unset argument would run as \"\")")
    for i, ln in enumerate(lines):
        m = HEREDOC.search(ln)
        if not m or "lint-ok" in ln:
            continue
        tag, body = m.group(2), []
        for b in lines[i + 1:]:
            if b.strip() == tag:
                break
            body.append(b)
        else:
            continue
        err = py_ok("\n".join(body), f"{path}:{i + 2}")
        if err:
            # the range lets tools/lint/delta-filter.py block only when the push touched this heredoc
            out.append(f"{path}:{i + 1}: the python heredoc doesn't compile (lines {i + 1}-{i + 2 + len(body)}): {err}")
    return out


def check_py_sleep(path, text):
    out = []
    for i, ln in enumerate(text.splitlines()):
        code = ln.split("#", 1)[0]
        if SLEEP.search(code) and "lint-ok" not in ln:
            out.append(f"{path}:{i + 1}: a powcheck check sleeps - wait on a state instead (Phone.wait(fn, timeout))")
    return out


def main(argv):
    bad = []
    for p in argv:
        if not in_scope(p) or not os.path.isfile(p):
            continue
        try:
            text = open(p, encoding="utf-8", errors="replace").read()
        except OSError:
            continue
        if p.endswith(".py"):
            err = py_ok(text, p)
            if err:
                bad.append(f"{p}:1: doesn't compile: {err}")
            if USES_LIB.search(text) and "/lib/" not in p.replace(os.sep, "/"):
                bad += check_py_sleep(p, text)
        elif p.endswith(".sh"):
            bad += check_sh(p, text)
    for b in bad:
        print(b)
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
