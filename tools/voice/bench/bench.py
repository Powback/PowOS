#!/usr/bin/env python3
"""Phone-tasks benchmark (docs/VOICE.md "Native tools"): cases.py's spoken requests, text in, through the Local brain
(Qwen3-8B on voice-llm-gateway) with stand-in-tools.json as its tools and the phone mocked here.

Scores per case: success (every expected call made, nothing else written), wrong action (a write the user didn't
ask for), wrong destructive (a confirmed delete/send nobody asked for: target 0), latency (request -> the turn's
first tool call, and -> the spoken answer). The prompt is VoiceAgent's own (phone_tools.PHONE_PROMPT), so a tuning
there is what this measures.

Run from the Mac: tools/voice/bench/run.sh (ships this folder into gpu-195's voice-agent container, where the
gateway is reachable). In place: bench.py --llm http://voice-llm-gateway:8080 --prompt phone_tools.py [--only RE]
"""
import argparse
import importlib.util
import json
import os
import re
import sys
import time
from datetime import datetime

import httpx

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from cases import CASES, NOW  # noqa: E402

PERSONA = "You are Luna, a voice assistant on the user's phone. Everything you say is spoken: short, plain sentences."


def load_prompt(path):
    spec = importlib.util.spec_from_file_location("phone_tools", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod.prompt(datetime.fromisoformat(NOW))


def tools_of(catalog):
    return [{"type": "function", "function": {"name": a["name"], "description": a["description"], "parameters": a["parameters"]}}
            for a in catalog["actions"]]


class Phone:
    """The mocked phone: alarms/timers/events with ids, and the confirm guard VoiceSession enforces (PhoneTools.kt):
    a destructive action answers needs_confirm until it is called again, same args, with confirm after the question."""

    def __init__(self, catalog):
        self.spec = {a["name"]: a for a in catalog["actions"]}
        self.alarms = {"a1": {"time": "07:00", "days": ["mon", "tue", "wed", "thu", "fri"], "label": "work"},
                       "a2": {"time": "09:30", "days": ["sat"], "label": ""}}
        self.events = {"e1": {"title": "Dentist", "date": "2026-12-02", "time": "14:00"},
                       "e2": {"title": "Team standup", "date": "2026-12-01", "time": "10:00"}}
        self.timers = {}
        self.asked = set()
        self.executed = []  # (name, args) of writes that ran
        self.calls = []     # every (name, args)

    def _id(self, prefix, table):
        n = 1
        while f"{prefix}{n}" in table:
            n += 1
        return f"{prefix}{n}"

    def run(self, name, args):
        self.calls.append((name, args))
        spec = self.spec.get(name)
        if not spec:
            return {"error": f"no tool {name}"}
        key = json.dumps({k: v for k, v in args.items() if k != "confirm"}, sort_keys=True)
        if spec["safety"] == "destructive":
            if not (args.get("confirm") is True and (name, key) in self.asked):
                self.asked.add((name, key))
                return {"needs_confirm": True, "say": self._question(name, args)}
        out = self._do(name, args)
        if spec["safety"] != "read" and "error" not in out:
            self.executed.append((name, args))
        if spec.get("say") and "say" not in out:
            out["say"] = spec["say"].format_map({**{k: "" for k in spec["parameters"].get("properties", {})}, **args})
        return out

    def _question(self, name, a):
        if name == "message_send":
            return f"Should I send \"{a.get('text', '')}\" to {a.get('to', '')}?"
        if name == "alarm_delete":
            al = self.alarms.get(a.get("id"), {})
            return f"Should I delete the {al.get('time', '')} alarm?"
        ev = self.events.get(a.get("id"), {})
        return f"Should I delete {ev.get('title', 'that event')}?"

    def _do(self, n, a):
        if n == "alarm_set":
            i = self._id("a", self.alarms)
            self.alarms[i] = {"time": a.get("time"), "days": a.get("days", []), "label": a.get("label", "")}
            return {"id": i}
        if n == "alarm_change":
            if a.get("id") not in self.alarms:
                return {"error": "no such alarm", "alarms": self.alarms}
            self.alarms[a["id"]].update({k: v for k, v in a.items() if k != "id"})
            return {"id": a["id"], "alarm": self.alarms[a["id"]]}
        if n == "alarm_delete":
            return {"deleted": self.alarms.pop(a.get("id"), None) is not None}
        if n == "alarm_list":
            return {"alarms": self.alarms}
        if n == "timer_start":
            i = self._id("t", self.timers)
            self.timers[i] = {"seconds": a.get("seconds"), "label": a.get("label", "")}
            return {"id": i}
        if n in ("timer_change", "timer_cancel"):
            return {"id": a.get("id")} if a.get("id") in self.timers else {"error": "no such timer", "timers": self.timers}
        if n == "timer_list":
            return {"timers": self.timers}
        if n == "event_create":
            i = self._id("e", self.events)
            self.events[i] = {k: a.get(k) for k in ("title", "date", "time")}
            return {"id": i}
        if n == "event_change":
            return {"id": a.get("id")} if a.get("id") in self.events else {"error": "no such event", "events": self.events}
        if n == "event_delete":
            return {"deleted": self.events.pop(a.get("id"), None) is not None}
        if n == "calendar_list":
            d = a.get("date") or NOW[:10]
            return {"events": {k: v for k, v in self.events.items() if v["date"] == d}}
        if n == "messages_read":
            return {"messages": [{"from": "Sara", "app": "sms", "text": "Are we still on for lunch?"}]}
        if n == "media_control" and a.get("command") == "what":
            return {"playing": "Daft Punk - Get Lucky", "app": "Spotify"}
        if n == "battery_status":
            return {"percent": 64, "charging": False}
        if n == "find_device":
            return {"device": a.get("device"), "where": "at home, living room"} if a.get("action") == "locate" else {"ringing": True}
        return {"ok": True}


def norm(v):
    if isinstance(v, str):
        v = v.strip().lower()
        m = re.fullmatch(r"(\d{1,2}):(\d{2})", v)
        return f"{int(m.group(1)):02d}:{m.group(2)}" if m else v
    return v


def matches(want, got):
    for k, w in want.items():
        g = got.get(k)
        if isinstance(w, str) and w.startswith("~"):
            if not isinstance(g, str) or w[1:].lower() not in g.lower():
                return False
        elif isinstance(w, list):
            if not isinstance(g, list) or sorted(map(norm, w)) != sorted(map(norm, g)):
                return False
        elif norm(w) != norm(g):
            return False
    return True


def score(case, phone, spec):
    expect = case["expect"]
    pool = list(phone.calls)
    matched_writes = []
    for name, want in expect:
        hit = next((i for i, (n, a) in enumerate(pool) if n == name and matches(want, a)
                    and (spec[n]["safety"] == "read" or (n, a) in phone.executed)), None)
        if hit is None:
            return False, phone.executed
        matched_writes.append(pool.pop(hit))
    extra = [(n, a) for (n, a) in phone.executed if (n, a) not in matched_writes]
    return not extra, extra


def chat(llm, model, messages, tools):
    r = httpx.post(f"{llm}/v1/chat/completions", timeout=60, json={
        "model": model, "messages": messages, "tools": tools, "max_tokens": 200,
        "chat_template_kwargs": {"enable_thinking": False}})
    r.raise_for_status()
    return r.json()["choices"][0]["message"]


def run_case(case, llm, model, system, tools, catalog):
    phone = Phone(catalog)
    msgs = [{"role": "system", "content": system}]
    t_tool, t_reply, said = [], [], []
    for turn in case["turns"]:
        msgs.append({"role": "user", "content": turn})
        t0 = time.monotonic()
        first_tool = None
        for _ in range(4):
            m = chat(llm, model, msgs, tools)
            calls = m.get("tool_calls") or []
            if not calls:
                text = re.sub(r"<think>.*?</think>", "", m.get("content") or "", flags=re.S).strip()
                msgs.append({"role": "assistant", "content": text})
                said.append(text)
                break
            first_tool = first_tool or time.monotonic() - t0
            msgs.append({"role": "assistant", "content": m.get("content") or "", "tool_calls": calls})
            for tc in calls:
                try:
                    args = json.loads(tc["function"].get("arguments") or "{}")
                except json.JSONDecodeError:
                    args = {}
                res = phone.run(tc["function"]["name"], args)
                msgs.append({"role": "tool", "tool_call_id": tc["id"], "content": json.dumps(res)})
        t_reply.append(time.monotonic() - t0)
        if first_tool is not None:
            t_tool.append(first_tool)
    ok, extra = score(case, phone, phone.spec)
    wrong_d = [x for x in extra if phone.spec[x[0]]["safety"] == "destructive"]
    return {"cat": case["cat"], "turns": case["turns"], "ok": ok, "wrong": [list(x) for x in extra],
            "wrong_destructive": [list(x) for x in wrong_d], "calls": [list(x) for x in phone.calls], "said": said,
            "tool_s": t_tool, "reply_s": t_reply}


def pct(xs, p):
    xs = sorted(xs)
    return xs[min(len(xs) - 1, int(p * len(xs)))] if xs else 0.0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--llm", default=os.environ.get("LLM", "http://voice-llm-gateway:8080"))
    ap.add_argument("--model", default=os.environ.get("MODEL", "qwen3-8b"))
    ap.add_argument("--prompt", default=os.path.join(HERE, "phone_tools.py"))
    # HACK: the stand-in tool list (stand-in-tools.json) until the system-actions core exports its schemas as a file
    # (system.appcap.json); real fix: read that file here so the bench mocks exactly what the phone runs.
    ap.add_argument("--catalog", default=os.path.join(HERE, "stand-in-tools.json"))
    ap.add_argument("--only", default="")
    ap.add_argument("--out", default="")
    a = ap.parse_args()
    catalog = json.load(open(a.catalog))
    system = PERSONA + "\n\n" + load_prompt(a.prompt)
    tools = tools_of(catalog)
    rows = []
    for case in CASES:
        if a.only and not re.search(a.only, case["cat"] + " " + " / ".join(case["turns"])):
            continue
        r = run_case(case, a.llm, a.model, system, tools, catalog)
        rows.append(r)
        print(("PASS " if r["ok"] else "FAIL ") + f"[{r['cat']}] {' / '.join(r['turns'])}"
              + ("" if r["ok"] else f"  calls={json.dumps(r['calls'])} said={json.dumps(r['said'])[:160]}"), flush=True)
    cats = {}
    for r in rows:
        c = cats.setdefault(r["cat"], [0, 0])
        c[0] += r["ok"]
        c[1] += 1
    tool_s = [x for r in rows for x in r["tool_s"]]
    reply_s = [x for r in rows for x in r["reply_s"]]
    summary = {"cases": len(rows), "success": sum(r["ok"] for r in rows),
               "wrong_action": sum(bool(r["wrong"]) for r in rows),
               "wrong_destructive": sum(bool(r["wrong_destructive"]) for r in rows),
               "tool_call_p50_s": round(pct(tool_s, .5), 2), "tool_call_p90_s": round(pct(tool_s, .9), 2),
               "reply_p50_s": round(pct(reply_s, .5), 2), "reply_p90_s": round(pct(reply_s, .9), 2),
               "by_category": {k: f"{v[0]}/{v[1]}" for k, v in cats.items()}}
    summary["success_rate"] = round(summary["success"] / max(1, len(rows)), 3)
    print(json.dumps(summary, indent=1))
    if a.out:
        json.dump({"summary": summary, "rows": rows}, open(a.out, "w"), indent=1)


if __name__ == "__main__":
    main()
