#!/bin/sh
# powos: one graphical session per user.
#
# Logging in again from the greeter ("switch user", the lock screen's button, or the
# logout screen) while this user's Plasma session is already running starts a SECOND
# Plasma session on another VT. That session never comes up (startplasma-wayland sits
# forever) and the display is left on its VT - "entered my password and now it's
# stuck". The right outcome is the one the user asked for: be in their session. So
# before anything else starts, switch the display to the existing session and end
# this one. Sourced by startplasma-wayland before KWin, so nothing of this session
# has started yet.
[ -n "$XDG_SESSION_ID" ] || return 0 2>/dev/null || exit 0
# shellcheck disable=SC2154 # S_Type/S_Desktop/S_Seat/S_State are assigned by the loop's eval
for s in $(loginctl list-sessions --no-legend 2>/dev/null | awk -v me="$XDG_SESSION_ID" -v u="$(id -un)" '$3==u && $1!=me {print $1}'); do
    eval "$(loginctl show-session "$s" -p Type -p State -p Desktop -p Seat 2>/dev/null | sed 's/^/S_/')"
    [ "$S_Type" = wayland ] && [ "$S_Desktop" = KDE ] && [ "$S_Seat" = seat0 ] || continue
    case "$S_State" in active|online) ;; *) continue ;; esac
    logger -t powos-one-session "session $XDG_SESSION_ID: $(id -un) already has Plasma session $s; switching to it"
    loginctl activate "$s" 2>/dev/null
    loginctl terminate-session "$XDG_SESSION_ID" 2>/dev/null
    sleep 5
    exit 0
done
