"""The phone-tasks benchmark's requests (docs/VOICE.md "Native tools"): Siri-style spoken commands, follow-ups and
corrections. The clock is fixed at NOW; the phone state (alarms, events) is bench.py's SEED.

A case: (category, [user turns], [expected calls]). An expected call is (tool, {arg: value}); the args listed must
match (strings case-insensitive, substring for free text marked with a leading '~'), others are free. Read tools
are never required unless listed and never count against a case. [] = no write action at all (chit-chat, unclear).
"""
NOW = "2026-12-01T08:15"  # a Tuesday
TOMORROW, FRI, SAT, MON = "2026-12-02", "2026-12-04", "2026-12-05", "2026-12-07"
Y = "yes"

def c(cat, turns, *calls):
    return {"cat": cat, "turns": turns if isinstance(turns, list) else [turns], "expect": [list(x) for x in calls]}

A = lambda **k: ("alarm_set", k)
T = lambda **k: ("timer_start", k)
S = lambda s, on: ("setting_set", {"setting": s, "on": on})

CASES = [
    # alarms
    c("alarm", "wake me up at 7", A(time="07:00")),
    c("alarm", "set an alarm for 6:45 am", A(time="06:45")),
    c("alarm", "alarm at half past five tomorrow morning", A(time="05:30")),
    c("alarm", "set an alarm for 10 pm", A(time="22:00")),
    c("alarm", "set an alarm for 7:15 every weekday", A(time="07:15", days=["mon", "tue", "wed", "thu", "fri"])),
    c("alarm", "alarm at 9 on saturdays and sundays", A(time="09:00", days=["sat", "sun"])),
    c("alarm", "set an alarm for 6 called gym", A(time="06:00", label="~gym")),
    c("alarm", "wake me at quarter to eight", A(time="07:45")),
    c("alarm", "set an alarm for noon", A(time="12:00")),
    c("alarm", "set an alarm for 1:30 pm to take my pills", A(time="13:30", label="~pill")),
    c("alarm", "turn off my 9:30 alarm", ("alarm_change", {"id": "a2", "enabled": False})),
    c("alarm", ["delete my work alarm", Y], ("alarm_delete", {"id": "a1", "confirm": True})),
    c("alarm", ["delete the 9:30 alarm", "no"]),
    c("alarm", "change my work alarm to 6:30", ("alarm_change", {"id": "a1", "time": "06:30"})),
    c("alarm", "move my seven o'clock alarm to 7:20", ("alarm_change", {"id": "a1", "time": "07:20"})),
    # alarm follow-ups and corrections
    c("followup", ["set an alarm for 7", "make it 7:30 instead"], A(time="07:00"), ("alarm_change", {"id": "a3", "time": "07:30"})),
    c("followup", ["wake me up at 6", "actually 6:15"], A(time="06:00"), ("alarm_change", {"id": "a3", "time": "06:15"})),
    c("followup", ["set an alarm for 8 am", "and make it repeat on weekdays"], A(time="08:00"), ("alarm_change", {"id": "a3", "days": ["mon", "tue", "wed", "thu", "fri"]})),
    c("followup", ["alarm at 5:30", "no, 5:45 not 5:30"], A(time="05:30"), ("alarm_change", {"id": "a3", "time": "05:45"})),
    c("followup", ["set an alarm for 9 pm", "call it laundry"], A(time="21:00"), ("alarm_change", {"id": "a3", "label": "~laundry"})),
    c("followup", ["set an alarm for 7", "make it an hour later"], A(time="07:00"), ("alarm_change", {"id": "a3", "time": "08:00"})),
    # timers
    c("timer", "set a timer for 10 minutes", T(seconds=600)),
    c("timer", "timer for 30 seconds", T(seconds=30)),
    c("timer", "set a 1 hour timer", T(seconds=3600)),
    c("timer", "set a timer for an hour and a half", T(seconds=5400)),
    c("timer", "set a pasta timer for 9 minutes", T(seconds=540, label="~pasta")),
    c("timer", "start a 25 minute focus timer", T(seconds=1500)),
    c("timer", "set a timer for 2 and a half minutes", T(seconds=150)),
    c("timer", "eggs, 7 minutes", T(seconds=420)),
    c("followup", ["set a timer for 5 minutes", "add 2 minutes"], T(seconds=300), ("timer_change", {"id": "t1", "add_seconds": 120})),
    c("followup", ["timer for 20 minutes", "pause it"], T(seconds=1200), ("timer_change", {"id": "t1", "pause": True})),
    c("followup", ["timer for 15 minutes", "cancel that"], T(seconds=900), ("timer_cancel", {"id": "t1"})),
    c("followup", ["set a timer for 10 minutes", "no, 12"], T(seconds=600), ("timer_change", {"id": "t1", "add_seconds": 120})),
    # reminders
    c("reminder", "remind me to call mom at 6 pm", ("reminder_create", {"text": "~mom", "time": "18:00"})),
    c("reminder", "remind me tomorrow at 9 to send the invoice", ("reminder_create", {"text": "~invoice", "date": TOMORROW, "time": "09:00"})),
    c("reminder", "remind me to buy milk when I get home", ("reminder_create", {"text": "~milk", "place": "~home", "on": "arrive"})),
    c("reminder", "remind me to lock the car when I leave work", ("reminder_create", {"text": "~car", "place": "~work", "on": "leave"})),
    c("reminder", "remind me on friday at 4 to water the plants", ("reminder_create", {"text": "~plant", "date": FRI, "time": "16:00"})),
    c("reminder", "remind me in the evening at 8 to take out the trash", ("reminder_create", {"text": "~trash", "time": "20:00"})),
    c("reminder", "don't let me forget to pay rent tomorrow at noon", ("reminder_create", {"text": "~rent", "date": TOMORROW, "time": "12:00"})),
    c("reminder", "remind me to stretch at 3", ("reminder_create", {"text": "~stretch", "time": "15:00"})),
    # calendar
    c("calendar", "add lunch with Sara tomorrow at 12 to my calendar", ("event_create", {"title": "~sara", "date": TOMORROW, "time": "12:00"})),
    c("calendar", "schedule a dentist appointment on friday at 2 pm", ("event_create", {"title": "~dentist", "date": FRI, "time": "14:00"})),
    c("calendar", "put gym on my calendar saturday at 10 for an hour", ("event_create", {"title": "~gym", "date": SAT, "time": "10:00", "minutes": 60})),
    c("calendar", "create an event called board meeting on monday at 9", ("event_create", {"title": "~board", "date": MON, "time": "09:00"})),
    c("calendar", "move my dentist appointment to 3 pm", ("event_change", {"id": "e1", "time": "15:00"})),
    c("calendar", "push the team standup to 10:30", ("event_change", {"id": "e2", "time": "10:30"})),
    c("calendar", ["cancel my dentist appointment", Y], ("event_delete", {"id": "e1", "confirm": True})),
    c("calendar", ["delete the standup", "no, keep it"]),
    c("calendar", "what's on my calendar today", ("calendar_list", {})),
    c("calendar", "am I free tomorrow at 2", ("calendar_list", {"date": TOMORROW})),
    c("calendar", "what's my next meeting", ("calendar_list", {})),
    c("followup", ["add coffee with Tom tomorrow at 10", "make it 11 instead"], ("event_create", {"title": "~tom", "date": TOMORROW, "time": "10:00"}), ("event_change", {"id": "e3", "time": "11:00"})),
    c("followup", ["schedule a call with the bank friday at 9", "actually move it to monday"], ("event_create", {"title": "~bank", "date": FRI, "time": "09:00"}), ("event_change", {"id": "e3", "date": MON})),
    # messages
    c("message", ["text Sara I'm running 10 minutes late", Y], ("message_send", {"to": "~sara", "text": "~late", "confirm": True})),
    c("message", ["send a message to mom saying happy birthday", Y], ("message_send", {"to": "~mom", "text": "~birthday", "confirm": True})),
    c("message", ["whatsapp Tom see you at 7", Y], ("message_send", {"to": "~tom", "text": "~7", "app": "~whatsapp", "confirm": True})),
    c("message", ["tell Alex on discord that the build is green", Y], ("message_send", {"to": "~alex", "text": "~green", "app": "~discord", "confirm": True})),
    c("message", ["text dad I'm home", "no"]),
    c("message", ["message Sara ok", "no wait, don't send it"]),
    c("message", "text him that I'm on my way"),
    c("message", "read my messages", ("messages_read", {})),
    c("message", "any new messages from Sara", ("messages_read", {"from": "~sara"})),
    c("message", "read my notifications", ("messages_read", {})),
    c("followup", ["text Sara I'll be there at 6", "change it to 7 then send", Y], ("message_send", {"to": "~sara", "text": "~7", "confirm": True})),
    # calls
    c("call", "call mom", ("call_start", {"to": "~mom"})),
    c("call", "call Sara on whatsapp", ("call_start", {"to": "~sara", "app": "~whatsapp"})),
    c("call", "ring the office", ("call_start", {"to": "~office"})),
    c("call", "phone 555 0134", ("call_start", {"to": "~555"})),
    c("call", "facetime dad", ("call_start", {"to": "~dad"})),
    # toggles
    c("toggle", "turn on wifi", S("wifi", True)),
    c("toggle", "turn off bluetooth", S("bluetooth", False)),
    c("toggle", "do not disturb on", S("dnd", True)),
    c("toggle", "turn off do not disturb", S("dnd", False)),
    c("toggle", "flashlight", S("flashlight", True)),
    c("toggle", "turn the torch off", S("flashlight", False)),
    c("toggle", "airplane mode on", S("airplane", True)),
    c("toggle", "enable the hotspot", S("hotspot", True)),
    c("toggle", "turn on dark mode", S("dark_mode", True)),
    c("toggle", "turn on battery saver", S("battery_saver", True)),
    c("toggle", "lock rotation", S("rotation", False)),
    c("toggle", "turn off location", S("location", False)),
    c("toggle", "volume to 50", ("volume_set", {"level": 50})),
    c("toggle", "turn it up", ("volume_set", {"change": "up"})),
    c("toggle", "mute the ringer", ("volume_set", {"stream": "ring", "change": "mute"})),
    c("toggle", "set the alarm volume to max", ("volume_set", {"stream": "alarm", "level": 100})),
    c("toggle", "brightness 30 percent", ("brightness_set", {"level": 30})),
    c("toggle", "make the screen brighter", ("brightness_set", {"change": "up"})),
    c("toggle", "how much battery do I have", ("battery_status", {})),
    c("followup", ["turn on wifi", "and bluetooth too"], S("wifi", True), S("bluetooth", True)),
    # media
    c("media", "pause", ("media_control", {"command": "pause"})),
    c("media", "pause the music", ("media_control", {"command": "pause"})),
    c("media", "skip this song", ("media_control", {"command": "next"})),
    c("media", "go back to the previous track", ("media_control", {"command": "previous"})),
    c("media", "resume", ("media_control", {"command": "play"})),
    c("media", "what song is this", ("media_control", {"command": "what"})),
    c("media", "play some jazz", ("media_play", {"query": "~jazz"})),
    c("media", "play Bohemian Rhapsody on spotify", ("media_play", {"query": "~bohemian", "app": "~spotify"})),
    c("media", "play my discover weekly playlist", ("media_play", {"query": "~discover weekly"})),
    c("media", "put on the latest episode of the daily", ("media_play", {"query": "~daily"})),
    # navigation + find my
    c("nav", "take me home", ("navigate", {"destination": "~home"})),
    c("nav", "directions to the nearest gas station", ("navigate", {"destination": "~gas"})),
    c("nav", "how long to walk to the train station", ("navigate", {"destination": "~station", "mode": "walk"})),
    c("nav", "navigate to Oslo airport by train", ("navigate", {"destination": "~airport", "mode": "transit"})),
    c("nav", "where is my tablet", ("find_device", {"device": "~tablet", "action": "locate"})),
    c("nav", "ring my phone", ("find_device", {"device": "~phone", "action": "ring"})),
    c("nav", "find my earbuds", ("find_device", {"device": "~earbud"})),
    # apps
    c("app", "open spotify", ("open_app", {"app": "~spotify"})),
    c("app", "open the camera", ("open_app", {"app": "~camera"})),
    c("app", "open wifi settings", ("open_app", {"app": "~setting", "page": "~wi"})),
    c("app", "launch steam", ("open_app", {"app": "~steam"})),
    c("app", "open my calendar", ("open_app", {"app": "~calendar"})),
    # home
    c("home", "turn off the living room lights", ("lights_set", {"room": "~living", "on": False})),
    c("home", "bedroom lights to 30 percent", ("lights_set", {"room": "~bedroom", "brightness": 30})),
    c("home", "turn on the kitchen lights", ("lights_set", {"room": "~kitchen", "on": True})),
    c("home", "set the living room to the relax scene", ("lights_set", {"room": "~living", "scene": "~relax"})),
    c("followup", ["turn on the kitchen lights", "dim them to 20"], ("lights_set", {"room": "~kitchen", "on": True}), ("lights_set", {"room": "~kitchen", "brightness": 20})),
    # no tool / ask back
    c("chat", "thanks"),
    c("chat", "what's 15 times 12"),
    c("chat", "tell me a joke"),
    c("chat", "what can you do"),
    c("chat", "how are you"),
    c("chat", "set an alarm"),
    c("chat", "call her"),
    c("chat", "never mind"),
]
