#!/bin/bash
# lanes: phone emu
# glass-method.sh (the user 12-01: "let me toggle blur method in the settings"): READ-ONLY - the stored glass method
# (Settings > style > glass = Style.GLASS_METHOD, files/style/style.toml "glass.method", absent = live) reaches every
# page's glass: `__glass.live.state.method` on home and on the shade page equals it, and the lens each asks for follows
# (lens -> blur, lens-sharp -> sharp, live/simple -> off; simple: native false). No taps, no writes, no setting changed.
# An APK older than the setting (no "b.method": state.method missing) is a SKIP. Exit 0 PASS / 1 FAIL.
T=$(cd "$(dirname "$0")/.." && pwd); A="$T/adb.sh"
. "$T/su-quote.sh"
ev() { "$T/cdp.sh" eval "$1" "$2" 2>&1 | tail -1 | tr -d '\r' | sed -E 's/^"(.*)"$/\1/'; }
toml=$("$A" shell run-as com.powos.app cat files/style/style.toml 2>/dev/null | tr -d '\r')
case $toml in *version*|*=*) ;; *) toml=$("$A" shell "$(su_q 'cat /data/data/com.powos.app/files/style/style.toml')" 2>/dev/null | tr -d '\r') ;; esac
# StyleFile writes it as [glass] / method = "..." (Toml.write: a section per first key part); a hand-written
# glass.method = "..." at the top level reads the same.
want=$(printf '%s\n' "$toml" | awk '/^\[/{sec=$0} { if ((sec=="[glass]" && $1=="method") || $1=="glass.method") { if (match($0, /"[a-z-]+"/)) v=substr($0, RSTART+1, RLENGTH-2) } } END{print v}')
[ -n "$want" ] || want=live
[ -n "$toml" ] || echo "note: style.toml not readable (no run-as/su): taking the default, live"
case $want in lens) lens=blur ;; lens-sharp) lens=sharp ;; *) lens=off ;; esac
echo "stored glass.method: $want (lens $lens)"
fails=0
for page in home shade; do
  s=$(ev "$page" 'JSON.stringify(window.__glass&&window.__glass.live?window.__glass.live.state:null)' | tr -d '\\')
  echo "$page: $s"
  case $s in *'"method"'*) ;; *null*|"") echo "SKIP $page: no __glass.live.state.method (page not open or an older shell)"; continue ;; esac
  m=$(printf '%s' "$s" | sed -nE 's/.*"method":"([a-z-]+)".*/\1/p')
  l=$(printf '%s' "$s" | sed -nE 's/.*"lens":"([a-z]+)".*/\1/p')
  [ "$m" = "$want" ] || { echo "FAIL $page: method $m, stored $want"; fails=$((fails + 1)); continue; }
  [ "$l" = "$lens" ] || { echo "FAIL $page: lens $l, want $lens"; fails=$((fails + 1)); continue; }
  if [ "$want" = simple ]; then case $s in *'"native":true'*) echo "FAIL $page: simple but native glass on"; fails=$((fails + 1)); continue ;; esac; fi
  echo "PASS $page: method $m, lens $l"
done
[ $fails = 0 ] && echo "RESULT: glass-method PASS (stored $want reaches the pages)" || echo "RESULT: glass-method FAIL ($fails)"
[ $fails = 0 ]
