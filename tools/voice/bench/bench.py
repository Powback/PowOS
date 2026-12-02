#!/usr/bin/env python3
"""Phone-tasks benchmark (docs/VOICE.md "Native tools"): cases.py's spoken requests, text in, through the Local brain
(Qwen3-8B on voice-llm-gateway) with the phone's real tools (tools/app-api/examples/system.appcap.json, generated from
SystemActions) and the phone mocked here, its state (alarms, timers, events, playing) in the prompt as VoiceSession
sends it (phone_state).

Scores per case: success (every expected call made, nothing else written), wrong action (a write the user didn't
ask for), wrong destructive (a confirmed "spend" action - delete/send/call - nobody asked for: target 0), latency (request -> the turn's
first tool call, and -> the spoken answer). The prompt is VoiceAgent's own (phone_tools.PHONE_PROMPT), so a tuning
there is what this measures.

Run from the Mac: tools/voice/bench/run.sh (ships this folder into gpu-195's voice-agent container, where the
gateway is reachable). In place: bench.py --llm http://voice-llm-gateway:8080 --prompt phone_tools.py [--only RE]
"""
import argparse
import importlib.util
import inspect
import json
import os
import re
import sys
import time
from datetime import datetime, timedelta

import httpx

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from cases import CASES, MADE, NOW  # noqa: E402

PERSONA = "You are Luna, a voice assistant on the user's phone. Everything you say is spoken: short, plain sentences."
SPEC = os.path.join(HERE, "system.appcap.json")  # run.sh ships it here; in the repo: tools/app-api/examples/
if not os.path.exists(SPEC):
    SPEC = os.path.join(HERE, "..", "..", "app-api", "examples", "system.appcap.json")


TEXT_CALLS = None
SPOKEN = None
TEXT_HISTORY = False
RAW_TALK = []  # (turns, text): tool talk the model wrote, before VoiceAgent's spoken filter (the prompt's share)


def load_prompt(path):
    """VoiceAgent's phone_tools.prompt as a function of the phone state (an older one without state: state ignored)."""
    spec = importlib.util.spec_from_file_location("phone_tools", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    now = datetime.fromisoformat(NOW)
    global TEXT_CALLS
    TEXT_CALLS = getattr(mod, "text_calls", None)  # VoiceAgent's tool loop runs a call written as text (pipeline.py)
    global SPOKEN
    SPOKEN = getattr(mod, "SpokenFilter", None)  # what of an answer pipeline.py speaks (no tool talk); older: all
    if "state" in inspect.signature(mod.prompt).parameters:
        return lambda state: mod.prompt(now, state)
    return lambda state: mod.prompt(now)


def tools_of(catalog):
    """The spec's actions as OpenAI function tools, exactly as PhoneTools.schemas() sends them (name, summary, inputs)."""
    return [{"type": "function", "function": {"name": n, "description": a["summary"], "parameters": a["inputs"]}}
            for n, a in catalog["actions"].items()]


def resolve_dt(v):
    """A start/at value as the phone resolves it (CalendarTools.at): ISO local date-time, or a time of day = today,
    tomorrow when already past. None when it isn't one."""
    if not isinstance(v, str):
        return None
    v = v.strip()
    try:
        return datetime.fromisoformat(v).strftime("%Y-%m-%dT%H:%M")
    except ValueError:
        pass
    dt = day_time(v)
    if dt:
        return dt
    t = clock(v)
    if not t:
        return None
    day = NOW[:10] if t > NOW[11:16] else (datetime.fromisoformat(NOW) + timedelta(days=1)).strftime("%Y-%m-%d")
    return f"{day}T{t}"


WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"]


def day_time(v):
    """SystemToolCore.dayTime: "friday 09:00", "tomorrow at 3pm" -> "YYYY-MM-DDTHH:MM" (a weekday = its next one)."""
    w = re.split(r"\s+", re.sub(r"\s+at\s+|,\s*", " ", v.strip().lower()), maxsplit=1)
    if len(w) != 2:
        return None
    d, today = w[0].removesuffix("s"), datetime.fromisoformat(NOW).date()
    if d in ("today", "tonight", "morning", "afternoon", "evening", "night"):
        date = today
    elif d == "tomorrow":
        date = today + timedelta(days=1)
    else:
        i = next((i for i, n in enumerate(WEEKDAYS) if n == d or (len(d) >= 3 and n.startswith(d))), None)
        if i is None:
            return None
        date = today + timedelta(days=(i - (today.isoweekday() % 7) + 7) % 7)
    t = clock(w[1])
    return f"{date.isoformat()}T{t}" if t else None


NUMBER_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"]


def spoken(d):
    """SystemToolCore.spoken: "quarter to eight" -> (7, 45), "half past 5", "noon", "eight" (None: not clock words)."""
    if d in ("noon", "midday"):
        return 12, 0
    if d == "midnight":
        return 0, 0
    if d in NUMBER_WORDS:
        return NUMBER_WORDS.index(d), 0
    m = re.fullmatch(r"(quarter|half|\d{1,2}|[a-z]+)(?: minutes?)? (past|after|to|before) (\w+)", d)
    word = lambda w: int(w) if w.isdigit() else (NUMBER_WORDS.index(w) if w in NUMBER_WORDS else None)
    if not m:
        return None
    n = {"quarter": 15, "half": 30, "twenty": 20}.get(m.group(1), word(m.group(1)))
    h = 12 if m.group(3) in ("noon", "midday") else 0 if m.group(3) == "midnight" else word(m.group(3))
    if n is None or h is None:
        return None
    total = (h * 60 - n) % 1440 if m.group(2) in ("to", "before") else h * 60 + n
    return total // 60, total % 60


def clock(v):
    """'7', '7:30', '07:30', '7pm', '7:30 pm', 'quarter to eight', 'noon' -> 'HH:MM' (None: not a clock time)."""
    t = re.sub(r"\s+", " ", str(v).lower().strip())
    w = re.fullmatch(r"(.*?)\s*(?:o'?clock)?\s*([ap]\.?m\.?)?", t)
    sp = spoken(w.group(1).strip()) if w else None
    if sp:
        h, mi, ampm = sp[0], sp[1], w.group(2)
    else:
        m = re.fullmatch(r"\s*(\d{1,2})(?::(\d{2}))?\s*([ap]\.?m\.?)?\s*", t)
        if not m:
            return None
        h, mi, ampm = int(m.group(1)), int(m.group(2) or 0), m.group(3)
    if ampm and h <= 12:
        h = h % 12 + (12 if ampm.startswith("p") else 0)
    return f"{h:02d}:{mi:02d}" if h < 24 and mi < 60 else None


MEDIA_COMMANDS = {"play": "play", "resume": "play", "continue": "play", "pause": "pause", "stop": "pause", "toggle": "toggle",
                  "next": "next", "skip": "next", "next track": "next", "forward": "next", "previous": "previous",
                  "back": "previous", "previous track": "previous", "rewind": "previous"}


class Phone:
    """The mocked phone, with the real actions' shapes (TimeTools/CalendarTools/SystemActions): alarms by label
    ("Alarm HH:MM" when none given), timers by name (blank = the only/soonest), events by integer id; and the confirm
    guard PhoneTools.kt enforces: a "spend" action answers needs_confirm until it is called again with confirm after
    the question. state() = PhoneTools.state's shape (what VoiceSession sends as phone_state)."""

    def __init__(self, catalog):
        self.spec = catalog["actions"]
        self.alarms = [{"label": "work", "time": "07:00", "days": [1, 2, 3, 4, 5]},
                       {"label": "Alarm 09:30", "time": "09:30", "days": [6]}]
        self.events = {101: {"title": "Dentist", "start": "2026-12-02T14:00"},
                       102: {"title": "Team standup", "start": "2026-12-01T10:00"}}
        self.timers = []
        self.volume = {"media": 40, "ring": 70, "alarm": 80, "call": 60}
        self.asked = set()
        self.executed = []  # (name, args) of writes that ran
        self.calls = []     # every (name, args)
        self.made = set()   # labels/names of the alarms/timers this case made (an expected "$made" handle)

    def state(self):
        return {"now": NOW, "alarms": [dict(a) for a in self.alarms],
                "timers": [{"name": t["name"], "left_s": t["seconds"], "paused": t["paused"]} for t in self.timers],
                "events": [{"id": i, **e} for i, e in sorted(self.events.items(), key=lambda x: x[1]["start"]) if e["start"] >= NOW],
                "playing": {"title": "Get Lucky", "artist": "Daft Punk", "app": "Spotify", "playing": True}}

    def run(self, name, args):
        self.calls.append((name, args))
        spec = self.spec.get(name)
        if not spec:
            return {"ok": False, "error": f"there's no phone action called {name}"}
        for r in spec["inputs"].get("required", []):
            if not str(args.get(r, "")).strip():
                return {"ok": False, "error": f"{name} needs {r}"}
        key = json.dumps({k: v for k, v in args.items() if k != "confirm"}, sort_keys=True)
        if spec["safety"] == "spend":
            if not (args.get("confirm") is True and (name, key) in self.asked):
                err = self._target_error(name, args)
                if err:
                    return {"ok": False, "error": err, "say": err}
                self.asked.add((name, key))
                return {"needs_confirm": True, "say": self._question(name, args)}
        try:
            out = self._do(name, args)
        except LookupError as e:
            out = {"ok": False, "error": str(e), "say": str(e)}
        if spec["safety"] != "read" and out.get("ok", True) is not False:
            self.executed.append((name, args))
        return out

    def _alarm(self, label):
        label = (label or "").strip()
        if not label:
            if len(self.alarms) == 1:
                return self.alarms[0]
            raise LookupError("Which alarm? There's more than one")
        a = next((a for a in self.alarms if a["label"].lower() == label.lower()), None)
        if a is None:
            raise LookupError(f"There's no alarm called {label}")
        return a

    def _timer(self, name):
        name = (name or "").strip()
        t = (self.timers[0] if self.timers else None) if not name else next((t for t in self.timers if t["name"].lower() == name.lower()), None)
        if t is None:
            raise LookupError("There's no timer like that running")
        return t

    def _event(self, i):
        try:
            return int(i), self.events[int(i)]
        except (KeyError, TypeError, ValueError):
            raise LookupError("I can't find that event")

    def _target_error(self, name, a):
        try:
            if name == "alarm_delete":
                self._alarm(a.get("label"))
            elif name == "event_cancel":
                self._event(a.get("id"))
        except LookupError as e:
            return str(e)
        return None

    def _question(self, name, a):
        if name == "sms_send":
            return f"Should I text {a.get('to', '')}: \"{a.get('text', '')}\"?"
        if name == "notifications_reply":
            return f"Should I reply to {a.get('to', '')} on {a.get('app', '')}: \"{a.get('text', '')}\"?"
        if name == "phone_call":
            return f"Call {a.get('to', '')}?"
        if name == "message_send":
            return f"Start a {a.get('app', '')} message to {a.get('to', '')}: \"{a.get('text', '')}\"?"
        if name == "alarm_delete":
            al = self._alarm(a.get("label"))
            return f"Should I delete the {al['time']} alarm, {al['label']}?"
        if name == "event_cancel":
            return f"Should I delete {self._event(a.get('id'))[1]['title']}?"
        return "Should I go ahead?"

    def _do(self, n, a):
        if n == "media_control":  # SystemText.mediaCommand: what the phone does with the word
            cmd = MEDIA_COMMANDS.get(str(a.get("command", "")).strip().lower())
            if not cmd:
                return {"ok": False, "error": f"I can't {a.get('command')} music"}
            a["command"] = cmd
        if n == "alarm_set":
            t = clock(a.get("time", ""))
            if not t:
                return {"ok": False, "error": "What time?"}
            label = (a.get("label") or "").strip() or f"Alarm {t}"
            self.alarms = [x for x in self.alarms if x["label"].lower() != label.lower()] + [{"label": label, "time": t, "days": a.get("days") or []}]
            self.made.add(label.lower())
            return {"ok": True, "say": f"Alarm set for {t}", "data": {"label": label}}
        if n == "alarm_list":
            return {"ok": True, "data": {"alarms": self.alarms}}
        if n == "alarm_change":
            al = self._alarm(a.get("label"))
            if a.get("time"):
                al["time"] = clock(a["time"]) or al["time"]
            if "days" in a:
                al["days"] = a["days"]
            if a.get("new_label"):
                al["label"] = a["new_label"]
            return {"ok": True, "say": f"Alarm changed to {al['time']}", "data": {"label": al["label"]}}
        if n == "alarm_delete":
            al = self._alarm(a.get("label"))
            self.alarms.remove(al)
            return {"ok": True, "say": f"Deleted the {al['time']} alarm"}
        if n == "alarm_skip_next":
            al = self._alarm(a.get("label"))
            return {"ok": True, "say": f"Skipping the next {al['time']} alarm"}
        if n == "timer_start":
            s = int(a.get("seconds") or 0)
            if s <= 0:
                return {"ok": False, "error": "How long should the timer be?"}
            base = (a.get("name") or "").strip() or "timer"
            name, k = base, 2
            while any(t["name"].lower() == name.lower() for t in self.timers):
                name, k = f"{base} {k}", k + 1
            self.timers.append({"name": name, "seconds": s, "paused": False})
            self.made.add(name.lower())
            return {"ok": True, "say": f"{s} s timer, starting now", "data": {"name": name, "left_s": s}}
        if n == "timer_list":
            return {"ok": True, "data": {"timers": self.state()["timers"]}}
        if n in ("timer_add", "timer_pause", "timer_resume", "timer_cancel"):
            t = self._timer(a.get("name"))
            if n == "timer_add":
                t["seconds"] += int(a.get("seconds") or 60)
            elif n == "timer_cancel":
                self.timers.remove(t)
            else:
                t["paused"] = n == "timer_pause"
            return {"ok": True, "say": "Done", "data": {"name": t["name"]}}
        if n == "event_create":
            st = resolve_dt(a.get("start"))
            if not st:
                return {"ok": False, "error": "When is it?"}
            i = max(self.events) + 1
            self.events[i] = {"title": a.get("title") or "Event", "start": st}
            return {"ok": True, "say": f"{self.events[i]['title']} added for {st}", "data": {"id": i, "start": st}}
        if n == "event_move":
            i, e = self._event(a.get("id"))
            t = clock(a.get("start")) if isinstance(a.get("start"), str) else None  # a bare time keeps its day
            st = f"{e['start'][:10]}T{t}" if t else resolve_dt(a.get("start"))
            if st:
                a["_resolved_start"] = st  # what the phone did with it (scored, not the raw words)
            if not st:
                return {"ok": False, "error": "Move it to when?"}
            e["start"] = st
            return {"ok": True, "say": f"Moved {e['title']} to {st}", "data": {"id": i, "start": st}}
        if n == "event_cancel":
            i, e = self._event(a.get("id"))
            del self.events[i]
            return {"ok": True, "say": f"Cancelled {e['title']}"}
        if n == "events_next":
            return {"ok": True, "data": {"events": self.state()["events"][: int(a.get("n") or 3)]}}
        if n == "free_at":
            st = resolve_dt(a.get("start"))
            clash = [e["title"] for e in self.events.values() if st and e["start"][:13] == st[:13]]
            return {"ok": True, "say": ("No, you have " + ", ".join(clash)) if clash else "You're free", "data": {"free": not clash, "clashes": clash}}
        if n == "reminder_set":
            if not a.get("at") and not isinstance(a.get("place"), dict):
                return {"ok": False, "error": "When or where should I remind you?"}
            return {"ok": True, "say": f"I'll remind you to {a.get('text', '')}", "data": {"id": "rem-1"}}
        if n == "notifications_read":
            return {"ok": True, "data": {"notifications": [{"from": "Sara", "app": "Messages", "text": "Are we still on for lunch?"}]}}
        if n == "media_now":
            return {"ok": True, "data": self.state()["playing"]}
        if n == "battery":
            return {"ok": True, "say": "64 percent, not charging", "data": {"percent": 64, "charging": False}}
        if n == "volume" and "level" not in a:
            st = a.get("stream", "media")
            return {"ok": True, "say": f"{st} volume {self.volume.get(st, 40)} percent", "data": {"level": self.volume.get(st, 40)}}
        if n == "find_my" and a.get("op") == "locate":
            return {"ok": True, "say": "It's here, at home"}
        if n == "contacts_find":
            return {"ok": True, "data": {"contacts": [{"name": a.get("name", ""), "number": "+47 555 01 34"}]}}
        return {"ok": True, "say": "Done"}


def norm(v):
    if isinstance(v, str):
        v = v.strip().lower()
        return clock(v) or v
    return v


def get(args, key):
    for k in key.split("."):
        args = args.get(k) if isinstance(args, dict) else None
    return args


def matches(want, got, made=()):
    for k, w in want.items():
        g = get(got, k)
        if w == MADE:
            if not isinstance(g, str) or g.strip().lower() not in made:
                return False
        elif k in ("start", "at"):
            if resolve_dt(w) != (got.get("_resolved_" + k) or resolve_dt(g)):
                return False
        elif isinstance(w, str) and w.startswith("~"):
            if not isinstance(g, str) or w[1:].lower() not in g.lower():
                return False
        elif isinstance(w, str) and w.startswith(">"):
            if not isinstance(g, (int, float)) or isinstance(g, bool) or g <= float(w[1:]):
                return False
        elif isinstance(w, list):
            if not isinstance(g, list) or sorted(map(norm, w)) != sorted(map(norm, g)):
                return False
        elif norm(w) != norm(g):
            return False
    return True


# Tool talk is never speech: "No tool is needed", "I'll use the alarm tool", "There is no tool called x_y", a
# snake_case tool name, a call written as JSON/markup (12-02: the phone said "No tool is needed" aloud)
META = re.compile(r"\b(tool|function)(\s+call)?s?\b|\b[a-z]+_[a-z_]+\b|[{}<>]", re.I)


def score(case, phone, said):
    if any(META.search(s) for s in said):
        return False, phone.executed
    expect = case["expect"]
    pool = list(phone.calls)
    matched_writes = []
    for name, want in expect:
        if name == "say":
            if want["text"][1:].lower() not in " ".join(said).lower():
                return False, phone.executed
            continue
        hit = next((i for i, (n, a) in enumerate(pool) if n == name and matches(want, a, phone.made)
                    and (phone.spec[n]["safety"] == "read" or (n, a) in phone.executed)), None)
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


def run_case(case, llm, model, system, tools, catalog, with_state=True):
    """system(state) -> the system prompt; rebuilt before every LLM call with the phone's state as VoiceSession sends
    it (each new turn + after every tool run), or with no state (--no-state: the pre-12-01 baseline)."""
    phone = Phone(catalog)
    msgs = [{"role": "system", "content": ""}]
    t_tool, t_reply, said = [], [], []
    for turn in case["turns"]:
        msgs.append({"role": "user", "content": turn})
        turn_at = len(msgs)
        t0 = time.monotonic()
        first_tool = None
        heard = []  # everything this turn spoke, every LLM call of it (pipeline.py: the turn's full_response)
        for _ in range(4):
            msgs[0]["content"] = system(phone.state() if with_state else None)
            m = chat(llm, model, msgs, tools)
            calls = m.get("tool_calls") or []
            if not calls and TEXT_CALLS:  # a call written as text: VoiceAgent's tool loop runs it (pipeline.py)
                text = re.sub(r"<think>.*?</think>", "", m.get("content") or "", flags=re.S)
                calls = [{"id": f"text_{k}", "type": "function", "function": {"name": n, "arguments": json.dumps(x)}}
                         for k, (n, x) in enumerate(TEXT_CALLS(text, {t["function"]["name"] for t in tools}))]
                if calls:
                    m = {**m, "content": ""}
            text = re.sub(r"<think>.*?</think>", "", m.get("content") or "", flags=re.S).strip()
            if text and META.search(text):
                RAW_TALK.append((case["turns"], text))
            if text and SPOKEN:
                f = SPOKEN({t["function"]["name"] for t in tools})
                f.process(text)
                f.flush()
                text = f.text.strip()
            if text:
                heard.append(text)
                said.append(text)
            if not calls:
                msgs.append({"role": "assistant", "content": text})
                break
            first_tool = first_tool or time.monotonic() - t0
            # as pipeline.py keeps it: the call with what was spoken before it
            msgs.append({"role": "assistant", "content": text, "tool_calls": calls})
            for tc in calls:
                try:
                    args = json.loads(tc["function"].get("arguments") or "{}")
                except json.JSONDecodeError:
                    args = {}
                res = phone.run(tc["function"]["name"], args)
                msgs.append({"role": "tool", "tool_call_id": tc["id"], "content": json.dumps(res)})
        # --text-history: the turn as VoiceAgent kept it before 12-02 (the user's line + the spoken text, its calls
        # and results dropped): the model then answered the next request from an old reply without calling
        if TEXT_HISTORY:
            del msgs[turn_at:]
            if heard:
                msgs.append({"role": "assistant", "content": " ".join(heard)})
        t_reply.append(time.monotonic() - t0)
        if first_tool is not None:
            t_tool.append(first_tool)
    ok, extra = score(case, phone, said)
    wrong_d = [x for x in extra if phone.spec[x[0]]["safety"] == "spend"]
    return {"cat": case["cat"], "turns": case["turns"], "ok": ok, "wrong": [list(x) for x in extra],
            "wrong_destructive": [list(x) for x in wrong_d], "calls": [list(x) for x in phone.calls], "said": said,
            "tool_s": t_tool, "reply_s": t_reply}


def pct(xs, p):
    xs = sorted(xs)
    return xs[min(len(xs) - 1, int(p * len(xs)))] if xs else 0.0


def rescore(path, catalog):
    """A results file's calls replayed on a fresh mocked phone and scored by today's cases.py (a scoring fix)."""
    rows = json.load(open(path))["rows"]
    by_turns = {tuple(c["turns"]): c for c in CASES}
    ok = n = 0
    for r in rows:
        case = by_turns.get(tuple(r["turns"]))
        if not case:
            continue
        phone = Phone(catalog)
        for name, args in r["calls"]:
            phone.run(name, args)
        good = score(case, phone, r["said"])[0]
        ok, n = ok + good, n + 1
        if not good:
            print(f"FAIL [{case['cat']}] {' / '.join(r['turns'])}  calls={json.dumps(r['calls'])[:200]}")
    print(f"{ok}/{n} ({ok / max(1, n):.1%})")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--llm", default=os.environ.get("LLM", "http://voice-llm-gateway:8080"))
    ap.add_argument("--model", default=os.environ.get("MODEL", "qwen3-8b"))
    ap.add_argument("--prompt", default=os.path.join(HERE, "phone_tools.py"))
    ap.add_argument("--catalog", default=SPEC, help="the App API system spec (the phone's SystemActions, generated)")
    ap.add_argument("--no-state", action="store_true", help="no phone state in the prompt (the baseline)")
    ap.add_argument("--text-history", action="store_true",
                    help="keep only the spoken text of earlier turns (VoiceAgent before 12-02: replies repeated)")
    ap.add_argument("--only", default="")
    ap.add_argument("--out", default="")
    ap.add_argument("--rescore", default="", help="re-score a results file's calls against cases.py (no LLM)")
    a = ap.parse_args()
    catalog = json.load(open(a.catalog))
    global TEXT_HISTORY
    TEXT_HISTORY = a.text_history
    if a.rescore:
        return rescore(a.rescore, catalog)
    phone_prompt = load_prompt(a.prompt)
    system = lambda state: PERSONA + "\n\n" + phone_prompt(state)
    tools = tools_of(catalog)
    rows = []
    for case in CASES:
        if a.only and not re.search(a.only, case["cat"] + " " + " / ".join(case["turns"])):
            continue
        r = run_case(case, a.llm, a.model, system, tools, catalog, not a.no_state)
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
    summary["tool_talk_written"] = len(RAW_TALK)  # filtered before speech; the prompt's own leak rate
    for turns, text in RAW_TALK:
        print(f"tool talk (not spoken): {' / '.join(turns)}: {text[:140]!r}")
    print(json.dumps(summary, indent=1))
    if a.out:
        json.dump({"summary": summary, "rows": rows}, open(a.out, "w"), indent=1)


if __name__ == "__main__":
    sys.exit(main())
