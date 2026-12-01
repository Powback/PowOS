#!/usr/bin/env python3
"""system_spec_sync.py - generates the App API "system" spec's actions (examples/system.appcap.json) from the PowOS
app's one SystemActions registry: system/actions/*.kt (comms, media, apps, nav) and systemtools/SystemToolActions.kt
(time, calendar, reminders, device), each SystemAction("name", "summary", Safety.X, \"\"\"{props}\"\"\",
listOf(required)) (tool(...) in SystemToolActions). The spec and the app never drift.

  python3 tools/app-api/system_spec_sync.py           # rewrite the generated entries
  python3 tools/app-api/system_spec_sync.py --check   # exit 1 when the spec differs (test-system-tools.py)
"""
import glob
import json
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
SPEC = os.path.join(ROOT, "tools/app-api/examples/system.appcap.json")
KT_DIRS = [os.path.join(ROOT, "targets/android/app/app/src/main/kotlin/dev/omalauncher", d) for d in ("system/actions", "systemtools")]
SAFETY = {"READ": "read", "WRITE": "reversible-write", "CONFIRM": "spend"}
DECL = re.compile(
    r'(?:SystemAction|tool)\(\s*"([a-z_.]+)",\s*"((?:[^"\\]|\\.)*)",\s*Safety\.(READ|WRITE|CONFIRM)'
    r'(?:,\s*"""(.*?)""")?(?:,\s*listOf\(([^)]*)\))?', re.S)


def kotlin_actions() -> dict:
    out = {}
    for path in sorted(p for d in KT_DIRS for p in glob.glob(os.path.join(d, "*.kt"))):
        for name, summary, safety, props, req in DECL.findall(open(path, encoding="utf-8").read()):
            inputs = {"type": "object", "properties": json.loads(props) if props else {}}
            required = re.findall(r'"([^"]+)"', req or "")
            if required:
                inputs["required"] = required
            a = {"summary": summary.replace('\\"', '"'), "safety": SAFETY[safety], "origin": "official", "inputs": inputs,
                 "endpoint": {"method": "POST", "path": "/system/" + name}}
            if safety == "CONFIRM":
                inputs["properties"]["confirm"] = {"type": "boolean", "description": "true only after the user said yes"}
                a["confirm"] = True
                a["confirm_template"] = summary.replace('\\"', '"') + " Ask first; the yes is for the resolved args."
            out[name] = a
    return out


def merged(spec: dict) -> dict:
    return {**spec, "actions": kotlin_actions()}


def main() -> int:
    spec = json.load(open(SPEC, encoding="utf-8"))
    new = merged(spec)
    if "--check" in sys.argv:
        if new != spec:
            print("system.appcap.json is out of step with system/actions/*.kt: run tools/app-api/system_spec_sync.py", file=sys.stderr)
            return 1
        return 0
    with open(SPEC, "w", encoding="utf-8") as f:
        f.write(json.dumps(new, indent=2) + "\n")
    print(f"{len(new['actions'])} actions ({len(kotlin_actions())} from system/actions)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
