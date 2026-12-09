# term.feed: tmux control mode for PowTerm's native terminal view

Status: notes, not built (2026-12-09, after slice 4 of board task native-terminals-rebuilt-on-powterm-s-code-fit-w).

## Where it stands

- Where xterm.js draws, a session is a tmux control client (`powos terms attach <host> <name> --control`). The page's
  `TmuxSource` (shell/ui/terminal.tsx, parser in shell/ui/tmux-control.ts) reads the `%begin/%end/%output` lines,
  seeds the scrollback from `capture-pane`, sends keys as `send-keys -H`, sets the size with `refresh-client -C`, and
  takes over on the same client (`switch-client -r`).
- On the phone, PowTerm's view draws (`ShellTermViews.kt`: Termux's TerminalView through `RemoteSessionBridge`). It
  gets the pty's raw bytes in Kotlin (`terminals.onOutput -> Slot.append`, plus `terminals.history(id)` when a view
  opens) and writes what the view sends straight to the pty (`Slot.drain`). A control client's pty carries
  `%output` lines, so session.tsx keeps the older commands there (`control = xtermDraws`). Until term.feed exists, the
  phone never gets the control client or the picker's take-over-on-the-same-client.

## What term.feed needs

1. **Bytes in, from the page.** Add `term.feed(id, base64)` (types.ts `Bridge.term.feed?`, bridge.ts, ShellBridge.kt ->
   `ShellTermViews.feed`). `TmuxSource` already decodes `%output` to the pane's bytes; where a native view draws, it
   sends those bytes through `feed` and skips xterm. Batch them once per animation frame, not once per line.
2. **The pty's bytes kept away from a fed slot.** A slot that has been fed never appends `onOutput` or
   `terminals.history(id)`: those are raw control lines. The slot is marked fed when `view` is called, not on the
   first feed, so nothing gets through before then.
3. **Seed and re-show.** The view's transcript is lost when it's removed (`unview`, page hidden). The page keeps the
   decoded pane bytes (the capture-pane seed plus every `%output` after it, capped like `SCROLLBACK`) and feeds them
   all again on each `view`. Kotlin keeps no copy.
4. **Keys out, to the page.** In a fed slot, `drain` does not write to the pty. It emits `term.input {id, data}`
   (base64), and `TmuxSource` turns that into `send-keys -H` (or drops it while read-only, as it does now). The page
   stays the only place that writes tmux commands. Keep it to one emit per drain batch for latency.
5. **Size.** In a fed slot, `syncSize` does not resize the pty. It emits `term.size {id, cols, rows}`, and the page
   sends `refresh-client -C cols,rows`, but only once taken over (a read-only client never sizes the window).
6. **Restart / a new run.** On a new run of the control command (`term.open` restart), the page resets the emulator
   (`term.feed` with a reset flag, or a separate `term.reset`) before it seeds again.
7. **Switch-over.** Change session.tsx `control` to `xtermDraws() || !!powos.term.feed`. Phones whose launcher lacks
   `feed` keep the old commands.
8. **Checks.** Gate: the mock bridge records feeds. A scene asserts that `%output` never reaches a fed view, that
   keys become `send-keys -H`, and that take-over sends `switch-client -r` with no second `term.open`. Phone (later,
   through the verify queue): open an agent session view-only, scroll it, take over, type, and confirm that the
   Mac's tmux shows the keys and the view shows no `%output` text.

## Open questions

- Termux's emulator answers terminal queries (DA, cursor position) through the input queue. Through `send-keys -H`
  those answers would reach the program as typed input. Probably drop emulator replies in a fed slot, since tmux
  already answers its programs.
- OSC 52 and mouse reports: control mode carries no mouse. The view's own transcript scroll must stay local, as it
  does now for view-only sessions.
