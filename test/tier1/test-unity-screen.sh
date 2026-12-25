#!/bin/bash
# test-unity-screen.sh - Tier-1 tests for targets/android/steam/unity-screen (a Unity game's Steam launch option): the
# Unity player arguments it appends. G2: a borderless WINDOWED player (-screen-fullscreen 0 -popupwindow) at the
# container's size, so KWin's resize of the window on a rotate/fold re-renders the game live (windowed Unity's render
# size = its client area); POWOS_UNITY_SCREEN=fullscreen keeps the old full-screen launch; no size -> unchanged.
# With Xvfb + libX11 present (not in the tier-1 image) it also reads a real root _POWOS_SCREEN_SIZE end to end.
set -u
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
US="$SCRIPT_DIR/../../targets/android/steam/unity-screen"
PASS=0; FAIL=0
ok()  { echo "  ok   - $1"; PASS=$((PASS+1)); }
bad() { echo "  FAIL - $1${2:+ ($2)}"; FAIL=$((FAIL+1)); }
echo "== test-unity-screen.sh =="

T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin"
# The game: prints its argv, one per line.
printf '#!/bin/sh\nfor a in "$@"; do echo "$a"; done\n' > "$T/game"; chmod +x "$T/game"
# A python3 that answers the size query the way the libX11 snippet does (the container 2268x2440); the render-scale
# snippet (STEPS in its code) runs on the real python3.
RP=$(command -v python3)
printf '#!/bin/sh\ncase "$2" in *STEPS*|*WM_FILES*|*apps*) exec %s "$@" ;; esac\necho "${FAKE_SIZE-2268 2440}"\n' "$RP" > "$T/bin/python3"; chmod +x "$T/bin/python3"
export XDG_DATA_HOME="$T/data" HOME="$T/home"; mkdir -p "$T/data/powos" "$T/home"

args() { tr '\n' ' ' < "$T/out" | sed 's/ $//'; }

PATH="$T/bin:$PATH" DISPLAY=:9 sh "$US" "$T/game" -logFile x > "$T/out" 2> "$T/err"
[ "$(args)" = "-logFile x -screen-fullscreen 0 -popupwindow -screen-width 2268 -screen-height 2440" ] \
  && ok "default: borderless window at the container size (follows its task live)" || bad "default args" "$(args)"
grep -q "borderless window 2268x2440" "$T/err" && ok "says the mode and size" || bad "stderr" "$(cat "$T/err")"

PATH="$T/bin:$PATH" DISPLAY=:9 FAKE_SIZE="2440 2268" sh "$US" "$T/game" > "$T/out" 2>/dev/null
[ "$(args)" = "-screen-fullscreen 0 -popupwindow -screen-width 2440 -screen-height 2268" ] \
  && ok "landscape size passes through" || bad "landscape args" "$(args)"

PATH="$T/bin:$PATH" DISPLAY=:9 POWOS_UNITY_SCREEN=fullscreen sh "$US" "$T/game" > "$T/out" 2>/dev/null
[ "$(args)" = "-screen-fullscreen 1 -screen-width 2268 -screen-height 2440" ] \
  && ok "POWOS_UNITY_SCREEN=fullscreen: the old full-screen launch" || bad "fullscreen args" "$(args)"

PATH="$T/bin:$PATH" DISPLAY=:9 FAKE_SIZE="" sh "$US" "$T/game" -a > "$T/out" 2>/dev/null
[ "$(args)" = "-a" ] && ok "no size: starts unchanged" || bad "no-size args" "$(args)"

# The Steam overlay: dropped from the game's LD_PRELOAD (the rest kept) unless POWOS_STEAM_OVERLAY=1.
printf '#!/bin/sh\necho "$LD_PRELOAD|${ENABLE_VK_LAYER_VALVE_steam_overlay_1:-}"\n' > "$T/env"; chmod +x "$T/env"
OV="/home/u/.steam/ubuntu12_32/gameoverlayrenderer.so:/home/u/.steam/ubuntu12_64/gameoverlayrenderer.so"
env -u DISPLAY LD_PRELOAD="/x/libfoo.so:$OV" ENABLE_VK_LAYER_VALVE_steam_overlay_1=1 sh "$US" "$T/env" > "$T/out" 2> "$T/err"
[ "$(cat "$T/out")" = "/x/libfoo.so|" ] && ok "overlay dropped from LD_PRELOAD, its Vulkan layer off" || bad "overlay strip" "$(cat "$T/out")"
grep -q "Steam overlay off" "$T/err" && ok "says the overlay is off" || bad "overlay stderr" "$(cat "$T/err")"
env -u DISPLAY LD_PRELOAD="$OV" POWOS_STEAM_OVERLAY=1 ENABLE_VK_LAYER_VALVE_steam_overlay_1=1 sh "$US" "$T/env" > "$T/out" 2>/dev/null
[ "$(cat "$T/out")" = "$OV|1" ] && ok "POWOS_STEAM_OVERLAY=1 keeps it" || bad "overlay kept" "$(cat "$T/out")"

env -u DISPLAY PATH="$T/bin:$PATH" sh "$US" "$T/game" -a > "$T/out" 2>/dev/null
[ "$(args)" = "-a" ] && ok "no DISPLAY: starts unchanged" || bad "no-display args" "$(args)"

# Unreal: an Engine/Binaries folder beside the exe (ABZU) or the exe under <Project>/Binaries/Win64 -> -windowed
# -ResX/-ResY (borderless, the default: no -windowed; own: -windowed).
mkdir -p "$T/ue/Engine/Binaries" "$T/ue2/Proj/Binaries/Win64" "$T/un/G_Data"
cp "$T/game" "$T/ue/AbzuGame.exe"; cp "$T/game" "$T/ue2/Proj/Binaries/Win64/Proj-Win64-Shipping.exe"; cp "$T/game" "$T/un/G.exe"
PATH="$T/bin:$PATH" DISPLAY=:9 sh "$US" "$T/ue/AbzuGame.exe" > "$T/out" 2> "$T/err"
[ "$(args)" = "-ResX=2268 -ResY=2440" ] && ok "Unreal (Engine/ at the root): -ResX/-ResY, no -windowed (borderless default)" || bad "unreal args" "$(args)"
grep -q "Unreal borderless 2268x2440" "$T/err" && ok "says Unreal" || bad "unreal stderr" "$(cat "$T/err")"
PATH="$T/bin:$PATH" DISPLAY=:9 sh "$US" "$T/ue2/Proj/Binaries/Win64/Proj-Win64-Shipping.exe" > "$T/out" 2>/dev/null
[ "$(args)" = "-ResX=2268 -ResY=2440" ] && ok "Unreal (exe under Binaries/Win64)" || bad "unreal2 args" "$(args)"
PATH="$T/bin:$PATH" DISPLAY=:9 sh "$US" "$T/un/G.exe" > "$T/out" 2>/dev/null
[ "$(args)" = "-screen-fullscreen 0 -popupwindow -screen-width 2268 -screen-height 2440" ] && ok "a Unity exe: Unity arguments" || bad "unity exe args" "$(args)"

# Render scale (abz-has-low-fps): steam-compat.json "scale" per appid; the record in render-scale/<appid>.json.
st() { printf '%s' "$1" > "$T/data/powos/steam-compat.json"; }
rec() { python3 -c 'import json,sys; r=json.load(open(sys.argv[1])); print(r.get(sys.argv[2]))' "$T/data/powos/render-scale/$1.json" "$2"; }
st '{"apps": {"274190": {"scale": 70}}}'
PATH="$T/bin:$PATH" DISPLAY=:9 SteamAppId=274190 sh "$US" "$T/game" > "$T/out" 2> "$T/err"
[ "$(args)" = "-screen-fullscreen 1 -screen-width 1586 -screen-height 1708" ] \
  && ok "Unity at 70 %: a full-screen player at 1586x1708, stretched" || bad "unity 70 args" "$(args)" 
grep -q "render scale 70 set" "$T/err" && [ "$(rec 274190 scale)" = 70 ] && ok "says it and records 70" || bad "unity 70 log" "$(cat "$T/err")"
st '{"apps": {}}'
PATH="$T/bin:$PATH" DISPLAY=:9 SteamAppId=274190 sh "$US" "$T/game" > "$T/out" 2> "$T/err"
[ "$(args)" = "-screen-fullscreen 0 -popupwindow -screen-width 2268 -screen-height 2440" ] \
  && ok "Unity, auto, nothing measured: 100 % (the live borderless window)" || bad "unity auto args" "$(args)"
PATH="$T/bin:$PATH" DISPLAY=:9 SteamAppId=274190 POWOS_RENDER_SCALE=off sh "$US" "$T/game" > "$T/out" 2> "$T/err"
! grep -q "render scale" "$T/err" && ok "POWOS_RENDER_SCALE=off: not looked at" || bad "off" "$(cat "$T/err")"

# Unreal: ABZU's own ResolutionScale enum in the prefix's GameUserSettings.ini; auto on 5.5 MP, nothing measured = 70
# -> SCALE_75; then 100 puts the user's value back; a game without that key gets sg.ResolutionQuality.
CD="$T/compat/384190"; INI="$CD/pfx/drive_c/users/steamuser/AppData/Local/AbzuGame/Saved/Config/WindowsNoEditor/GameUserSettings.ini"
mkdir -p "$(dirname "$INI")"
printf '[/Script/AbzuGame.AbzuGameUserSettings]\r\nResolutionScale=SCALE_100\r\nVSync=ON\r\n' > "$INI"
PATH="$T/bin:$PATH" DISPLAY=:9 SteamAppId=384190 STEAM_COMPAT_DATA_PATH="$CD" sh "$US" "$T/ue/AbzuGame.exe" > "$T/out" 2> "$T/err"
[ "$(args)" = "-ResX=2268 -ResY=2440" ] && grep -q "^ResolutionScale=SCALE_75" "$INI" && grep -q "^VSync=ON" "$INI" \
  && ok "Unreal auto (nothing measured, 5.5 MP): the game's own ResolutionScale=SCALE_75, window still full size" \
  || bad "abzu auto" "$(args) / $(cat "$INI") / $(cat "$T/err")"
grep -q "auto: Unreal at 5.5 MP" "$T/err" && ok "says why (auto, Unreal, MP)" || bad "abzu why" "$(cat "$T/err")"
st '{"apps": {"384190": {"scale": 50}}}'
PATH="$T/bin:$PATH" DISPLAY=:9 SteamAppId=384190 STEAM_COMPAT_DATA_PATH="$CD" sh "$US" "$T/ue/AbzuGame.exe" > /dev/null 2>&1
grep -q "^ResolutionScale=SCALE_50" "$INI" && ok "set 50: SCALE_50" || bad "abzu 50" "$(cat "$INI")"
st '{"apps": {"384190": {"scale": 100}}}'
PATH="$T/bin:$PATH" DISPLAY=:9 SteamAppId=384190 STEAM_COMPAT_DATA_PATH="$CD" sh "$US" "$T/ue/AbzuGame.exe" > /dev/null 2>&1
grep -q "^ResolutionScale=SCALE_100" "$INI" && ok "100: the value before ours (SCALE_100) put back" || bad "abzu restore" "$(cat "$INI")"
sed -i.b 's/SCALE_100/SCALE_125/' "$INI"
PATH="$T/bin:$PATH" DISPLAY=:9 SteamAppId=384190 STEAM_COMPAT_DATA_PATH="$CD" sh "$US" "$T/ue/AbzuGame.exe" > /dev/null 2>&1
grep -q "^ResolutionScale=SCALE_125" "$INI" && ok "100: a value we never wrote (in-game choice) stays" || bad "abzu user value" "$(cat "$INI")"
st '{"apps": {"384190": {"fps": [{"fps": 19.6, "scale": 100}, {"fps": 27.3, "scale": 50}, {"fps": 40, "scale": 70}]}}}'
PATH="$T/bin:$PATH" DISPLAY=:9 SteamAppId=384190 STEAM_COMPAT_DATA_PATH="$CD" sh "$US" "$T/ue/AbzuGame.exe" > /dev/null 2> "$T/err"
grep -q "render scale 35 auto: 27 fps at 50%, under 120" "$T/err" && grep -q "^ResolutionScale=SCALE_25" "$INI" \
  && ok "auto, none held 120: one step under 50 (35 -> ABZU's SCALE_25)" || bad "auto under 50" "$(cat "$T/err")"
st '{"apps": {"384190": {"fps": [{"fps": 19.6, "scale": 100}, {"fps": 27.3, "scale": 50}, {"fps": 36, "scale": 35}]}}}'
PATH="$T/bin:$PATH" DISPLAY=:9 SteamAppId=384190 STEAM_COMPAT_DATA_PATH="$CD" sh "$US" "$T/ue/AbzuGame.exe" > /dev/null 2> "$T/err"
grep -q "render scale 35 auto: 36 fps at 35%, the lowest step" "$T/err" && ok "auto, none held 120: the lowest step (35)" || bad "auto lowest" "$(cat "$T/err")"
st '{"apps": {"384190": {"fps": [{"fps": 30, "scale": 100}, {"fps": 31, "scale": 70}]}}}'
PATH="$T/bin:$PATH" DISPLAY=:9 SteamAppId=384190 STEAM_COMPAT_DATA_PATH="$CD" sh "$US" "$T/ue/AbzuGame.exe" > /dev/null 2> "$T/err"
grep -q "render scale 100 auto: .*not GPU-bound" "$T/err" && ok "auto: lowering bought < 10 % -> back to 100 (CPU-bound)" || bad "auto cpu-bound" "$(cat "$T/err")"
st '{"apps": {"384190": {"fps": [{"fps": 121, "scale": 70}]}}}'
PATH="$T/bin:$PATH" DISPLAY=:9 SteamAppId=384190 STEAM_COMPAT_DATA_PATH="$CD" sh "$US" "$T/ue/AbzuGame.exe" > /dev/null 2> "$T/err"
grep -q "render scale 70 auto: 121 fps at 70%" "$T/err" && ok "auto: 70 held 120 -> stays 70" || bad "auto held" "$(cat "$T/err")"
st '{"apps": {"384190": {"target": 55, "fps": [{"fps": 62, "scale": 70}]}}}'
PATH="$T/bin:$PATH" DISPLAY=:9 SteamAppId=384190 STEAM_COMPAT_DATA_PATH="$CD" sh "$US" "$T/ue/AbzuGame.exe" > /dev/null 2> "$T/err"
grep -q "render scale 70 auto: 62 fps at 70%" "$T/err" && ok "auto: a per-game target (55) held -> stays 70" || bad "auto target" "$(cat "$T/err")"
st '{"apps": {"384190": {"fps": [{"fps": 30, "scale": 100}]}}}'
PATH="$T/bin:$PATH" DISPLAY=:9 SteamAppId=384190 STEAM_COMPAT_DATA_PATH="$CD" sh "$US" "$T/ue/AbzuGame.exe" > /dev/null 2> "$T/err"
grep -q "render scale 85 auto: 30 fps at 100%, under 120" "$T/err" && ok "auto: 100 under 120 -> one step down (85)" || bad "auto step" "$(cat "$T/err")"
# render-cap-ladder (11-27): a frame rate at the display's render cap is not GPU-bound - Broforce's 60 fps at 100 % under
# a 60 Hz cap ("render cap 60 oti-adfr") stepped it to 85, which also lost unity-screen's borderless window.
US_RUN() { PATH="$T/bin:$PATH" DISPLAY=:9 SteamAppId=384190 STEAM_COMPAT_DATA_PATH="$CD" sh "$US" "$T/ue/AbzuGame.exe" > /dev/null 2> "$T/err"; }
st '{"apps": {"384190": {"fps": [{"fps": 59.6, "scale": 100, "cap": 60}]}}}'; US_RUN
grep -q "render scale 100 auto: 60 fps at 100% (render cap 60)" "$T/err" && ok "cap: 60 fps at a 60 Hz cap -> stays 100 (held, not GPU-bound)" || bad "cap held" "$(cat "$T/err")"
st '{"apps": {"384190": {"fps": [{"fps": 60, "scale": 100, "cap": 120}]}}}'; US_RUN
grep -q "render scale 85 auto: 60 fps at 100%, under 120 (render cap 120)" "$T/err" && ok "cap: 60 fps under a 120 Hz cap -> GPU-bound, one step down (85)" || bad "cap under" "$(cat "$T/err")"
st '{"apps": {"384190": {"fps": [{"fps": 60, "scale": 100, "gpu": 40}]}}}'; US_RUN
grep -q "render scale 100 auto: 60 fps at 100% - not GPU-bound" "$T/err" && ok "no cap known, GPU 40 % busy: not GPU-bound -> stays 100" || bad "gpu idle" "$(cat "$T/err")"
st '{"apps": {"384190": {"fps": [{"fps": 60, "scale": 100, "gpu": 98}]}}}'; US_RUN
grep -q "render scale 85 auto: 60 fps at 100%, under 120" "$T/err" && ok "no cap known, GPU 98 % busy: GPU-bound -> 85" || bad "gpu busy" "$(cat "$T/err")"
st '{"apps": {"384190": {"fps": [{"fps": 60, "scale": 100}, {"fps": 61, "scale": 85, "cap": 120}]}}}'; US_RUN
grep -q "render scale 100 auto: 100% 60 fps, 85% 61 - not GPU-bound" "$T/err" && ok "85 % no >= 10 % faster than 100 %: back up to 100" || bad "step back up" "$(cat "$T/err")"
# A check holding the game's settings (bf-lib gus_set's .powos-gus-bak): unity-screen writes nothing, marks it held.
st '{"apps": {"384190": {"scale": 50}}}'; sed -i.b 's/^ResolutionScale=.*/ResolutionScale=SCALE_75/' "$INI"; : > "$INI.powos-gus-bak"
PATH="$T/bin:$PATH" DISPLAY=:9 SteamAppId=384190 STEAM_COMPAT_DATA_PATH="$CD" sh "$US" "$T/ue/AbzuGame.exe" > /dev/null 2> "$T/err"
grep -q "^ResolutionScale=SCALE_75" "$INI" && grep -q "a check holds" "$T/err" && [ "$(rec 384190 held)" = True ] \
  && ok "a check's .powos-gus-bak: its ResolutionScale left as the check set it, record held" || bad "gus hold" "$(cat "$INI") / $(cat "$T/err")"
rm -f "$INI.powos-gus-bak"
CD2="$T/compat/9"; INI2="$CD2/pfx/drive_c/users/steamuser/AppData/Local/Proj/Saved/Config/WindowsNoEditor/GameUserSettings.ini"
mkdir -p "$(dirname "$INI2")"; printf '[ScalabilityGroups]\nsg.ShadowQuality=3\n' > "$INI2"
st '{"apps": {"9": {"scale": 70}}}'
PATH="$T/bin:$PATH" DISPLAY=:9 SteamAppId=9 STEAM_COMPAT_DATA_PATH="$CD2" sh "$US" "$T/ue2/Proj/Binaries/Win64/Proj-Win64-Shipping.exe" > /dev/null 2>&1
grep -q "^sg.ResolutionQuality=70" "$INI2" && grep -q "^sg.ShadowQuality=3" "$INI2" && ok "a plain UE game: [ScalabilityGroups] sg.ResolutionQuality=70" || bad "ue sg" "$(cat "$INI2")"
st '{"apps": {"9": {"scale": 100}}}'
PATH="$T/bin:$PATH" DISPLAY=:9 SteamAppId=9 STEAM_COMPAT_DATA_PATH="$CD2" sh "$US" "$T/ue2/Proj/Binaries/Win64/Proj-Win64-Shipping.exe" > /dev/null 2>&1
grep -q "^sg.ResolutionQuality=100" "$INI2" && ok "100 again: sg.ResolutionQuality back to the engine's 100" || bad "ue sg restore" "$(cat "$INI2")"
st '{"apps": {"8": {"scale": 70}}}'
PATH="$T/bin:$PATH" DISPLAY=:9 SteamAppId=8 STEAM_COMPAT_DATA_PATH="$T/compat/8" sh "$US" "$T/ue2/Proj/Binaries/Win64/Proj-Win64-Shipping.exe" > "$T/out" 2> "$T/err"
[ "$(args)" = "-ResX=2268 -ResY=2440" ] && grep -q "70% not applied: no GameUserSettings.ini yet" "$T/err" && [ "$(rec 8 applied)" = False ] \
  && ok "no ini yet: says so, starts at full size" || bad "ue no ini" "$(args) / $(cat "$T/err")"

# Window mode (powos game <x> window borderless|own|default; borderless = the default since 12-09): the game's own
# settings say windowed at the container's size for a scale-100 launch, the values before are put back by own / a launch
# with it own; a launch at scale < 100 changes nothing.
CDB="$T/compat/346010"; REGF="$CDB/pfx/user.reg"; mkdir -p "$CDB/pfx" "$T/bes/Besiege_Data"
printf 'WINE REGISTRY Version 2\r\n\r\n[Software\\\\Spiderling Games\\\\Besiege] 1794305750\r\n#time=1dd\r\n"Screenmanager Is Fullscreen mode_h3981298716"=dword:00000001\r\n"Screenmanager Resolution Height_h2627697771"=dword:00000640\r\n"Screenmanager Resolution Width_h182942802"=dword:000008dc\r\n"UnityGraphicsQuality_h1669003810"=dword:00000003\r\n' > "$REGF"
printf '<?xml version="1.0" encoding="Windows-1252"?>\r\n<BesiegeConfig>\r\n  <WindowedMode>false</WindowedMode>\r\n  <ScreenWidth>2560</ScreenWidth>\r\n  <ScreenHeight>1600</ScreenHeight>\r\n  <MasterVolume>75</MasterVolume>\r\n</BesiegeConfig>' > "$T/bes/Besiege_Data/Config.xml"
cp "$T/game" "$T/bes/Besiege.exe"; cp "$REGF" "$T/reg0"; cp "$T/bes/Besiege_Data/Config.xml" "$T/xml0"
bes() { PATH="$T/bin:$PATH" DISPLAY=:9 SteamAppId=346010 STEAM_COMPAT_DATA_PATH="$CDB" sh "$US" "$T/bes/Besiege.exe" > "$T/out" 2> "$T/err"; }
st '{"apps": {"346010": {"scale": 50}}}'
PATH="$T/bin:$PATH" XDG_DATA_HOME="$T/data" HOME="$T/home" sh "$US" --window 346010 borderless > /dev/null
bes
cmp -s "$REGF" "$T/reg0" && cmp -s "$T/bes/Besiege_Data/Config.xml" "$T/xml0" && [ ! -e "$T/data/powos/window-mode/346010.json" ] \
  && ok "window borderless at scale 50: user.reg and Config.xml untouched, no record" || bad "wm scale<100" "$(cat "$T/err")"
python3 -c 'import json,sys; s=json.load(open(sys.argv[1])); s["apps"]["346010"]["scale"]=100; json.dump(s,open(sys.argv[1],"w"))' "$T/data/powos/steam-compat.json"
python3 -c 'import json,sys; s=json.load(open(sys.argv[1])); assert "window" not in s["apps"]["346010"]' "$T/data/powos/steam-compat.json" \
  && ok "borderless is the default: nothing stored for it" || bad "borderless stored" "$(cat "$T/data/powos/steam-compat.json")"
[ "$(PATH="$T/bin:$PATH" sh "$US" --window 346010)" = borderless ] && ok "no setting reads borderless" || bad "default setting"
bes
grep -q '"Screenmanager Is Fullscreen mode_h3981298716"=dword:00000000' "$REGF" && grep -q 'Width_h182942802"=dword:000008dc' "$REGF" \
  && grep -q 'Height_h2627697771"=dword:00000988' "$REGF" && grep -q 'UnityGraphicsQuality_h1669003810"=dword:00000003' "$REGF" \
  && ok "borderless at 100: Unity's Screenmanager keys windowed 2268x2440 (others kept)" || bad "wm reg" "$(cat "$REGF")"
grep -q '<WindowedMode>true</WindowedMode>' "$T/bes/Besiege_Data/Config.xml" && grep -q '<ScreenWidth>2268</ScreenWidth>' "$T/bes/Besiege_Data/Config.xml" \
  && grep -q '<ScreenHeight>2440</ScreenHeight>' "$T/bes/Besiege_Data/Config.xml" && grep -q '<MasterVolume>75' "$T/bes/Besiege_Data/Config.xml" \
  && ok "borderless: Besiege's Config.xml WindowedMode=true at the container's size" || bad "wm xml" "$(cat "$T/bes/Besiege_Data/Config.xml")"
[ "$(args)" = "-screen-fullscreen 0 -popupwindow -screen-width 2268 -screen-height 2440" ] && ok "borderless: the borderless-window arguments too" || bad "wm args" "$(args)"
# The game changes another setting meanwhile (kept), and a second launch at another size keeps the FIRST originals.
sed -i.b 's/<MasterVolume>75/<MasterVolume>40/' "$T/bes/Besiege_Data/Config.xml"
FAKE_SIZE="1116 2484" bes
PATH="$T/bin:$PATH" XDG_DATA_HOME="$T/data" HOME="$T/home" sh "$US" --window 346010 own > "$T/out2" 2>&1
cmp -s "$REGF" "$T/reg0" && ok "own: user.reg byte for byte as before" || bad "wm reg restore" "$(diff "$T/reg0" "$REGF")"
sed 's/<MasterVolume>75/<MasterVolume>40/' "$T/xml0" | cmp -s - "$T/bes/Besiege_Data/Config.xml" && [ ! -e "$T/data/powos/window-mode/346010.json" ] \
  && ok "own: Config.xml's own values back, the game's later change kept, record gone" || bad "wm xml restore" "$(cat "$T/bes/Besiege_Data/Config.xml") / $(cat "$T/out2")"
[ "$(PATH="$T/bin:$PATH" sh "$US" --window 346010)" = own ] && ok "own is stored" || bad "own setting"
# POWOS_WINDOW_MODE (a check): this launch only - the setting stays own; the next launch puts the values back.
POWOS_WINDOW_MODE=borderless bes
grep -q '<WindowedMode>true' "$T/bes/Besiege_Data/Config.xml" && ok "POWOS_WINDOW_MODE=borderless: this launch" || bad "wm env" "$(cat "$T/err")"
bes
grep -q '<WindowedMode>false' "$T/bes/Besiege_Data/Config.xml" && cmp -s "$REGF" "$T/reg0" && ok "the next launch without it: values put back" || bad "wm env restore" "$(cat "$T/err")"

# Broforce (274190): its own Saves/Options.xml (1920x1080 fullscreen) letterboxed the launch (bf-resize 11-25).
mkdir -p "$T/bro/Saves"; cp "$T/game" "$T/bro/Broforce_beta.exe"
printf '<?xml version="1.0" encoding="us-ascii"?>\r\n<PlayerOptions>\r\n  <musicVolume>0.3</musicVolume>\r\n  <resolutionW>1920</resolutionW>\r\n  <resolutionH>1080</resolutionH>\r\n  <fullscreen>true</fullscreen>\r\n</PlayerOptions>' > "$T/bro/Saves/Options.xml"
cp "$T/bro/Saves/Options.xml" "$T/bro0"
bro() { PATH="$T/bin:$PATH" DISPLAY=:9 SteamAppId=274190 sh "$US" "$T/bro/Broforce_beta.exe" > "$T/out" 2> "$T/err"; }
bro
grep -q '<resolutionW>2268</resolutionW>' "$T/bro/Saves/Options.xml" && grep -q '<resolutionH>2440</resolutionH>' "$T/bro/Saves/Options.xml" \
  && grep -q '<fullscreen>false</fullscreen>' "$T/bro/Saves/Options.xml" && grep -q '<musicVolume>0.3' "$T/bro/Saves/Options.xml" \
  && ok "default (no setting): Broforce's Options.xml windowed at the container's size" || bad "wm bro" "$(cat "$T/bro/Saves/Options.xml") / $(cat "$T/err")"
POWOS_WINDOW_MODE=own bro
cmp -s "$T/bro/Saves/Options.xml" "$T/bro0" && ok "Broforce: a launch with own puts Options.xml back" || bad "wm bro restore" "$(cat "$T/err")"
PATH="$T/bin:$PATH" sh "$US" --window 274190 own > /dev/null; PATH="$T/bin:$PATH" sh "$US" --window 274190 default > /dev/null
[ "$(PATH="$T/bin:$PATH" sh "$US" --window 274190)" = borderless ] && ok "default after own: borderless again" || bad "default resets"
# fixed (kwin 0085): stored for KWin; built in for Noita/Teardown, where borderless is the stored opt-out.
us() { PATH="$T/bin:$PATH" sh "$US" --window "$@"; }
us 274190 fixed > /dev/null; [ "$(us 274190)" = fixed ] && ok "fixed is stored" || bad "fixed setting"
us 274190 default > /dev/null; [ "$(us 274190)" = borderless ] && ok "default after fixed: borderless" || bad "fixed resets"
[ "$(us 881100)" = fixed ] && [ "$(us 1167630)" = fixed ] && ok "Noita, Teardown: fixed by default" || bad "fixed default"
us 881100 borderless > /dev/null; [ "$(us 881100)" = borderless ] && ok "Noita: borderless stored as the opt-out" || bad "fixed opt-out"
us 881100 default > /dev/null; [ "$(us 881100)" = fixed ] && ok "Noita: default is fixed again" || bad "fixed default again"
FIXED_KWIN=$(sed -n 's/^+.*app == "\([0-9]*\)".*/\1/p' "$SCRIPT_DIR"/../../targets/android/pkgs/kwin/0085-*.patch | tr '\n' ' ')
[ -n "$FIXED_KWIN" ] && grep -q "^WM_FIXED=\" $FIXED_KWIN\"" "$US" && ok "WM_FIXED = KWin's own list" || bad "WM_FIXED differs from kwin 0085" "$FIXED_KWIN"

# Unreal window mode (G1/G2 for UE games): ABZU's own GameUserSettings.ini (1280x720 Fullscreen, not the desktop
# resolution) -> WindowedFullscreen at the container's size at ANY scale, no -windowed; own puts its keys back and
# launches -windowed; a plain UE ini's standard keys (FullscreenMode, ResolutionSize*) too.
CDA="$T/compat/384190w"; INIA="$CDA/pfx/drive_c/users/steamuser/AppData/Local/AbzuGame/Saved/Config/WindowsNoEditor/GameUserSettings.ini"
mkdir -p "$(dirname "$INIA")"
printf '[/Script/AbzuGame.AbzuGameUserSettings]\r\nResolutionScale=SCALE_100\r\nFullscreen=ON\r\nDesiredScreenWidth=1280\r\nDesiredScreenHeight=720\r\nbUseDesktopResolutionForFullscreen=False\r\nVSync=ON\r\n' > "$INIA"
cp "$INIA" "$T/abz0"
abz() { PATH="$T/bin:$PATH" DISPLAY=:9 SteamAppId=384190 STEAM_COMPAT_DATA_PATH="$CDA" sh "$US" "$T/ue/AbzuGame.exe" > "$T/out" 2> "$T/err"; }
st '{"apps": {"384190": {"scale": 50}}}'; abz
crs() { tr -cd '\r' < "$1" | wc -c | tr -d ' '; }
grep -q '^DesiredScreenWidth=2268' "$INIA" && grep -q '^DesiredScreenHeight=2440' "$INIA" && [ "$(crs "$INIA")" = 7 ] \
  && grep -q '^bUseDesktopResolutionForFullscreen=True' "$INIA" && grep -q '^VSync=ON' "$INIA" && grep -q '^ResolutionScale=SCALE_50' "$INIA" \
  && ok "ABZU at scale 50: its ini at the container's size + desktop resolution, scale and other keys kept, CRLF kept" || bad "abz wm" "$(cat "$INIA") / $(cat "$T/err")"
[ "$(args)" = "-ResX=2268 -ResY=2440" ] && grep -q "Unreal borderless 2268x2440" "$T/err" && ok "ABZU borderless: no -windowed" || bad "abz args" "$(args)"
FAKE_SIZE="2440 2268" abz
grep -q '^DesiredScreenWidth=2440' "$INIA" && ok "a launch at another size: that size" || bad "abz rotate" "$(cat "$INIA")"
st '{"apps": {"384190": {"scale": 100}}}'
# (--window own puts the keys back at once only when the game isn't running - pgrep, which can see other processes
# here; the launch with it own always does.)
PATH="$T/bin:$PATH" sh "$US" --window 384190 own > /dev/null 2>&1
abz
cmp -s "$INIA" "$T/abz0" && [ ! -e "$T/data/powos/window-mode/384190.json" ] && [ "$(args)" = "-windowed -ResX=2268 -ResY=2440" ] \
  && ok "own: ABZU's ini byte for byte as before, record gone, the old -windowed launch" || bad "abz own" "$(diff "$T/abz0" "$INIA") / $(args) / $(cat "$T/err")"
PATH="$T/bin:$PATH" sh "$US" --window 384190 default > /dev/null
: > "$INIA.powos-gus-bak"; abz
cmp -s "$INIA" "$T/abz0" && grep -q "window mode: not applied: a check holds" "$T/err" && ok "a check's .powos-gus-bak: window keys left alone" || bad "abz gus hold" "$(cat "$T/err")"
rm -f "$INIA.powos-gus-bak"
CD3="$T/compat/7"; INI3="$CD3/pfx/drive_c/users/steamuser/AppData/Local/Proj/Saved/Config/WindowsNoEditor/GameUserSettings.ini"
mkdir -p "$(dirname "$INI3")"
printf '[/Script/Engine.GameUserSettings]\nResolutionSizeX=1920\nResolutionSizeY=1080\nLastUserConfirmedResolutionSizeX=1920\nLastUserConfirmedResolutionSizeY=1080\nFullscreenMode=0\nLastConfirmedFullscreenMode=0\nPreferredFullscreenMode=0\nbUseVSync=True\n' > "$INI3"
cp "$INI3" "$T/ue0"
st '{"apps": {"7": {"scale": 100}}}'
ue7() { PATH="$T/bin:$PATH" DISPLAY=:9 SteamAppId=7 STEAM_COMPAT_DATA_PATH="$CD3" sh "$US" "$T/ue2/Proj/Binaries/Win64/Proj-Win64-Shipping.exe" > "$T/out" 2> "$T/err"; }
ue7
grep -q '^FullscreenMode=1$' "$INI3" && grep -q '^LastConfirmedFullscreenMode=1$' "$INI3" && grep -q '^PreferredFullscreenMode=1$' "$INI3" \
  && grep -q '^ResolutionSizeX=2268$' "$INI3" && grep -q '^LastUserConfirmedResolutionSizeY=2440$' "$INI3" && grep -q '^bUseVSync=True$' "$INI3" \
  && ! grep -q DesiredScreen "$INI3" && ok "plain UE ini: WindowedFullscreen at the container's size (only keys already there)" || bad "ue wm" "$(cat "$INI3")"
POWOS_WINDOW_MODE=own ue7
cmp -s "$INI3" "$T/ue0" && [ "$(args)" = "-windowed -ResX=2268 -ResY=2440" ] && ok "POWOS_WINDOW_MODE=own: put back, -windowed" || bad "ue own" "$(diff "$T/ue0" "$INI3")"
st '{"apps": {"6": {"scale": 100}}}'
PATH="$T/bin:$PATH" DISPLAY=:9 SteamAppId=6 STEAM_COMPAT_DATA_PATH="$T/compat/6" sh "$US" "$T/ue2/Proj/Binaries/Win64/Proj-Win64-Shipping.exe" > "$T/out" 2> "$T/err"
[ "$(args)" = "-ResX=2268 -ResY=2440" ] && grep -q "window mode: no GameUserSettings.ini yet" "$T/err" && ok "no ini yet: says so, -ResX/-ResY" || bad "ue no ini wm" "$(args) / $(cat "$T/err")"

# End to end with a real X server: the root's _POWOS_SCREEN_SIZE (kwin 0051) wins over the root size.
if command -v Xvfb >/dev/null && command -v xprop >/dev/null && command -v python3 >/dev/null; then
  Xvfb :93 -screen 0 1116x2358x24 -noreset >/dev/null 2>&1 & XP=$!
  for _ in $(seq 50); do DISPLAY=:93 xprop -root >/dev/null 2>&1 && break; sleep 0.1; done
  DISPLAY=:93 xprop -root -f _POWOS_SCREEN_SIZE 32c -set _POWOS_SCREEN_SIZE "2268, 2440"
  DISPLAY=:93 sh "$US" "$T/game" > "$T/out" 2>/dev/null
  [ "$(args)" = "-screen-fullscreen 0 -popupwindow -screen-width 2268 -screen-height 2440" ] \
    && ok "Xvfb: root _POWOS_SCREEN_SIZE 2268x2440 over the 1116x2358 root" || bad "Xvfb args" "$(args)"
  kill "$XP" 2>/dev/null; wait "$XP" 2>/dev/null
else
  echo "  skip - Xvfb end-to-end (no Xvfb/xprop here)"
fi

echo "Results: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
