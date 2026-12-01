#!/bin/bash
# lanes: phone
# screen: inner
# needs: kwin home
# ww-kb-button.sh [OUT]: a Linux window's title-bar keyboard button raises Android's keyboard and the keyboard's typing
# (commitText -> WINDOW_SINK.text -> nativeSendWindowTextInput, via webwindows.imeText) reaches an X11 text field; a
# second tap puts it down, judged with the host's log around that tap. Board task keyboard-doesn-t-open-for-text-fields-
# in-wine-li. Its own X11 app (ww-kb-probe.py), never Steam or a game; the keyboard is put down at exit.
# The body is ww-kb-button.py on lib/powcheck.py (12-01); this shim only takes the free window and the verify lock.
# Exit 0 PASS, 1 FAIL, 3 not now / not judged, 5 ENV (an APK without webwindows.imeText).
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
L=$HOME/.cache/powos-verify.lock
. "$here/window-lock.sh"; window_lock ww-kb-button 120 "${MAX_WAIT:-10800}"
trap '[ "${LOCK_HELD:-0}" = 1 ] || rm -rf "$L"' EXIT
python3 "$here/ww-kb-button.py" "$@"
