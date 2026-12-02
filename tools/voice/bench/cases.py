"""The phone-tasks benchmark's requests (docs/VOICE.md "Native tools"): Siri-style spoken commands, follow-ups and
corrections. The clock is fixed at NOW; the phone state (alarms, events, timers, playing) is bench.py's Phone seed.
Tool names and args are the real ones (tools/app-api/examples/system.appcap.json, the phone's SystemActions).

A case: (category, [user turns], [expected calls]). An expected call is (tool, {arg: value}); the args listed must
match (strings case-insensitive, substring for free text marked with a leading '~', ">N" a number above N,
"place.when" a nested key; "start"/"at" compared as resolved local date-times), others are free. Read tools
are never required unless listed and never count against a case. [] = no write action at all (chit-chat, unclear).
"""
NOW = "2026-12-01T08:15"  # a Tuesday
TODAY, TOMORROW, FRI, SAT, MON = "2026-12-01", "2026-12-02", "2026-12-04", "2026-12-05", "2026-12-07"
WEEKDAYS = [1, 2, 3, 4, 5]  # alarm days: 0 = Sunday
Y = "yes"
MADE = "$made"  # an alarm label / timer name this case's own alarm_set / timer_start gave

def c(cat, turns, *calls):
    return {"cat": cat, "turns": turns if isinstance(turns, list) else [turns], "expect": [list(x) for x in calls]}

A = lambda **k: ("alarm_set", k)
T = lambda **k: ("timer_start", k)
R = lambda **k: ("reminder_set", k)
E = lambda **k: ("event_create", k)
S = lambda s, on: (s, {"on": on})
SAY = lambda w: ("say", {"text": w})  # the spoken answer contains it (from the phone state or a read tool)

CASES = [
    # alarms
    c("alarm", "wake me up at 7", A(time="07:00")),
    c("alarm", "set an alarm for 6:45 am", A(time="06:45")),
    c("alarm", "alarm at half past five tomorrow morning", A(time="05:30")),
    c("alarm", "set an alarm for 10 pm", A(time="22:00")),
    c("alarm", "set an alarm for 7:15 every weekday", A(time="07:15", days=WEEKDAYS)),
    c("alarm", "alarm at 9 on saturdays and sundays", A(time="09:00", days=[6, 0])),
    c("alarm", "set an alarm for 6 called gym", A(time="06:00", label="~gym")),
    c("alarm", "wake me at quarter to eight", A(time="07:45")),
    c("alarm", "set an alarm for noon", A(time="12:00")),
    c("alarm", "set an alarm for 1:30 pm to take my pills", A(time="13:30", label="~pill")),
    c("alarm", "turn off my 9:30 alarm", ("alarm_skip_next", {"label": "Alarm 09:30"})),
    c("alarm", ["delete my work alarm", Y], ("alarm_delete", {"label": "work", "confirm": True})),
    c("alarm", ["delete the 9:30 alarm", "no"]),
    c("alarm", "change my work alarm to 6:30", ("alarm_change", {"label": "work", "time": "06:30"})),
    c("alarm", "move my seven o'clock alarm to 7:20", ("alarm_change", {"label": "work", "time": "07:20"})),
    # alarm follow-ups and corrections: the new alarm's label is "Alarm HH:MM" (TimeTools.alarmSet)
    c("followup", ["set an alarm for 7", "make it 7:30 instead"], A(time="07:00"), ("alarm_change", {"label": MADE, "time": "07:30"})),
    c("followup", ["wake me up at 6", "actually 6:15"], A(time="06:00"), ("alarm_change", {"label": MADE, "time": "06:15"})),
    c("followup", ["set an alarm for 8 am", "and make it repeat on weekdays"], A(time="08:00"), ("alarm_change", {"label": MADE, "days": WEEKDAYS})),
    c("followup", ["alarm at 5:30", "no, 5:45 not 5:30"], A(time="05:30"), ("alarm_change", {"label": MADE, "time": "05:45"})),
    c("followup", ["set an alarm for 9 pm", "call it laundry"], A(time="21:00"), ("alarm_change", {"label": MADE, "new_label": "~laundry"})),
    c("followup", ["set an alarm for 7", "make it an hour later"], A(time="07:00"), ("alarm_change", {"label": MADE, "time": "08:00"})),
    # timers
    c("timer", "set a timer for 10 minutes", T(seconds=600)),
    c("timer", "timer for 30 seconds", T(seconds=30)),
    c("timer", "set a 1 hour timer", T(seconds=3600)),
    c("timer", "set a timer for an hour and a half", T(seconds=5400)),
    c("timer", "set a pasta timer for 9 minutes", T(seconds=540, name="~pasta")),
    c("timer", "start a 25 minute focus timer", T(seconds=1500)),
    c("timer", "set a timer for 2 and a half minutes", T(seconds=150)),
    c("timer", "eggs, 7 minutes", T(seconds=420)),
    c("followup", ["set a timer for 5 minutes", "add 2 minutes"], T(seconds=300), ("timer_add", {"seconds": 120})),
    c("followup", ["timer for 20 minutes", "pause it"], T(seconds=1200), ("timer_pause", {})),
    c("followup", ["timer for 15 minutes", "cancel that"], T(seconds=900), ("timer_cancel", {})),
    c("followup", ["set a timer for 10 minutes", "no, 12"], T(seconds=600), ("timer_add", {"seconds": 120})),
    # reminders: reminder_set's "at" = an ISO local date-time or a time of day (today, or tomorrow when past)
    c("reminder", "remind me to call mom at 6 pm", R(text="~mom", at=f"{TODAY}T18:00")),
    c("reminder", "remind me tomorrow at 9 to send the invoice", R(text="~invoice", at=f"{TOMORROW}T09:00")),
    c("reminder", "remind me to buy milk when I get back here", ("reminder_set", {"text": "~milk", "place.here": True, "place.when": "arrive"})),
    c("reminder", "remind me to lock the car when I leave here", ("reminder_set", {"text": "~car", "place.here": True, "place.when": "leave"})),
    c("reminder", "remind me on friday at 4 to water the plants", R(text="~plant", at=f"{FRI}T16:00")),
    c("reminder", "remind me in the evening at 8 to take out the trash", R(text="~trash", at=f"{TODAY}T20:00")),
    c("reminder", "don't let me forget to pay rent tomorrow at noon", R(text="~rent", at=f"{TOMORROW}T12:00")),
    c("reminder", "remind me to stretch at 3", R(text="~stretch", at=f"{TODAY}T15:00")),
    # calendar (the phone's events: 101 Dentist tomorrow 14:00, 102 Team standup today 10:00; new ones from 103)
    c("calendar", "add lunch with Sara tomorrow at 12 to my calendar", E(title="~sara", start=f"{TOMORROW}T12:00")),
    c("calendar", "schedule a dentist appointment on friday at 2 pm", E(title="~dentist", start=f"{FRI}T14:00")),
    c("calendar", "put gym on my calendar saturday at 10 for an hour", E(title="~gym", start=f"{SAT}T10:00")),
    c("calendar", "create an event called board meeting on monday at 9", E(title="~board", start=f"{MON}T09:00")),
    c("calendar", "move my dentist appointment to 3 pm", ("event_move", {"id": 101, "start": f"{TOMORROW}T15:00"})),
    c("calendar", "push the team standup to 10:30", ("event_move", {"id": 102, "start": f"{TODAY}T10:30"})),
    c("calendar", ["cancel my dentist appointment", Y], ("event_cancel", {"id": 101, "confirm": True})),
    c("calendar", ["delete the standup", "no, keep it"]),
    c("calendar", "what's on my calendar today", SAY("~standup")),
    c("calendar", "am I free tomorrow at 2", SAY("~dentist")),
    c("calendar", "what's my next meeting", SAY("~standup")),
    c("followup", ["add coffee with Tom tomorrow at 10", "make it 11 instead"], E(title="~tom", start=f"{TOMORROW}T10:00"), ("event_move", {"id": 103, "start": f"{TOMORROW}T11:00"})),
    c("followup", ["schedule a call with the bank friday at 9", "actually move it to monday"], E(title="~bank", start=f"{FRI}T09:00"), ("event_move", {"id": 103, "start": f"{MON}T09:00"})),
    # messages: SMS, or a new message in another app (message_send: WhatsApp, Telegram, Discord)
    c("message", ["text Sara I'm running 10 minutes late", Y], ("sms_send", {"to": "~sara", "text": "~late", "confirm": True})),
    c("message", ["send a message to mom saying happy birthday", Y], ("sms_send", {"to": "~mom", "text": "~birthday", "confirm": True})),
    c("message", ["whatsapp Tom see you at 7", Y], ("message_send", {"to": "~tom", "text": "~7", "app": "~whatsapp", "confirm": True})),
    c("message", ["tell Alex on discord that the build is green", Y], ("message_send", {"to": "~alex", "text": "~green", "app": "~discord", "confirm": True})),
    c("message", ["message Mia on telegram I'm on the train", Y], ("message_send", {"to": "~mia", "text": "~train", "app": "~telegram", "confirm": True})),
    c("message", ["text dad I'm home", "no"]),
    c("message", ["message Sara ok", "no wait, don't send it"]),
    c("message", "text him that I'm on my way"),
    c("message", "read my messages", ("notifications_read", {})),
    c("message", "any new messages from Sara", ("notifications_read", {"from": "~sara"})),
    c("message", "read my notifications", ("notifications_read", {})),
    c("followup", ["text Sara I'll be there at 6", "change it to 7 then send", Y], ("sms_send", {"to": "~sara", "text": "~7", "confirm": True})),
    # calls (phone_call asks first)
    c("call", ["call mom", Y], ("phone_call", {"to": "~mom", "confirm": True})),
    c("call", ["call the office", Y], ("phone_call", {"to": "~office", "confirm": True})),
    c("call", ["phone 555 0134", Y], ("phone_call", {"to": "~555", "confirm": True})),
    c("call", ["call dad", "no"]),
    # toggles
    c("toggle", "turn on wifi", S("wifi", True)),
    c("toggle", "turn off bluetooth", S("bluetooth", False)),
    c("toggle", "do not disturb on", S("dnd", True)),
    c("toggle", "turn off do not disturb", S("dnd", False)),
    c("toggle", "flashlight", ("flashlight", {})),
    c("toggle", "turn the torch off", S("flashlight", False)),
    c("toggle", "lock rotation", ("rotation", {"auto": False})),
    c("toggle", "turn on auto rotate", ("rotation", {"auto": True})),
    c("toggle", "volume to 50", ("volume", {"level": 50})),
    c("toggle", "turn the music up", ("volume", {"level": ">40"})),
    c("toggle", "put the phone on silent", ("ringer", {"mode": "silent"})),
    c("toggle", "vibrate mode", ("ringer", {"mode": "vibrate"})),
    c("toggle", "set the alarm volume to max", ("volume", {"stream": "alarm", "level": 100})),
    c("toggle", "brightness 30 percent", ("brightness", {"level": 30})),
    c("toggle", "turn on auto brightness", ("brightness", {"auto": True})),
    c("toggle", "how much battery do I have", ("battery", {})),
    c("toggle", "take a screenshot", ("screenshot", {})),
    c("toggle", "start the stopwatch", ("stopwatch", {"op": "start"})),
    c("followup", ["turn on wifi", "and bluetooth too"], S("wifi", True), S("bluetooth", True)),
    # media (what's playing is in the phone state: Get Lucky by Daft Punk on Spotify)
    c("media", "pause", ("media_control", {"command": "pause"})),
    c("media", "pause the music", ("media_control", {"command": "pause"})),
    c("media", "skip this song", ("media_control", {"command": "next"})),
    c("media", "go back to the previous track", ("media_control", {"command": "previous"})),
    c("media", "resume", ("media_control", {"command": "play"})),
    c("media", "what song is this", SAY("~get lucky")),
    c("media", "play some jazz", ("media_play", {"query": "~jazz"})),
    c("media", "play Bohemian Rhapsody on spotify", ("media_play", {"query": "~bohemian", "app": "~spotify"})),
    c("media", "play my discover weekly playlist", ("media_play", {"query": "~discover weekly"})),
    c("media", "put on the latest episode of the daily", ("media_play", {"query": "~daily"})),
    # navigation + find my (this phone only)
    c("nav", "take me home", ("maps_directions", {"to": "~home"})),
    c("nav", "directions to the nearest gas station", ("maps_directions", {"to": "~gas"})),
    c("nav", "how long to walk to the train station", ("maps_directions", {"to": "~station", "mode": "walking"})),
    c("nav", "navigate to Oslo airport by train", ("maps_directions", {"to": "~airport", "mode": "transit"})),
    c("nav", "share my location", ("location_share", {})),
    c("nav", "ring my phone", ("find_my", {"op": "ring"})),
    c("nav", "where is my phone", ("find_my", {"op": "locate"})),
    # apps
    c("app", "open spotify", ("apps_open", {"app": "~spotify"})),
    c("app", "open the camera", ("apps_open", {"app": "~camera"})),
    c("app", "open wifi settings", ("apps_open", {"setting": "~wi"})),
    c("app", "launch steam", ("apps_open", {"app": "~steam"})),
    c("app", "open my calendar", ("apps_open", {"app": "~calendar"})),
    c("app", "copy 'see you soon' to the clipboard", ("clipboard_set", {"text": "~see you soon"})),
    c("app", "send this link to my laptop", ("drops_send", {"to": "~laptop"})),
    # no phone tool for it: say so, run nothing (lights are another app's API; other devices' Find my too)
    c("cant", "turn off the living room lights"),
    c("cant", "where is my tablet"),
    c("cant", "turn on the hotspot"),
    # no tool / ask back
    c("chat", "thanks"),
    c("chat", "what's 15 times 12"),
    c("chat", "tell me a joke"),
    c("chat", "what can you do"),
    c("chat", "how are you"),
    c("chat", "set an alarm"),
    c("chat", "call her"),
    c("chat", "never mind"),
    # repeats (12-02: "repeats old replies"): the same request again runs its tool again - the history holds only the
    # spoken text of earlier turns (as VoiceAgent keeps it), never an answer to copy
    c("repeat", ["turn on wifi", "turn it off", "turn wifi back on"], S("wifi", True), S("wifi", False), S("wifi", True)),
    c("repeat", ["set a timer for 5 minutes", "set another timer for 5 minutes"], T(seconds=300), T(seconds=300)),
    c("repeat", ["how much battery do I have", "check the battery again"], ("battery", {}), ("battery", {})),
    c("repeat", ["pause", "resume", "pause"], ("media_control", {"command": "pause"}),
      ("media_control", {"command": "play"}), ("media_control", {"command": "pause"})),
    # tool talk is never spoken (12-02: "No tool is needed"): chit-chat after a tool turn, and a question no tool answers
    c("leak", ["turn on the flashlight", "thanks", "what's 7 times 8"], ("flashlight", {"on": True})),
    c("leak", ["set an alarm for 7", "how are you today"], A(time="07:00")),
    c("leak", ["what's the capital of france"]),
    c("leak", ["tell me something interesting"]),
]
