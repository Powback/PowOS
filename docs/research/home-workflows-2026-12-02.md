# Home set up for the user's workflows (2026-12-02)

Ask (via manager, ask-1a23069b563): "Can you go through my widgets and set up a home screen and all of that stuff in a
way that's optimized for my own workflows and everything?" Board task `home-screen-set-up-for-my-workflows`.

## Inventory (OnePlus Open, read-only CDP, 2026-12-02 04:50)

- Host layout: 6 columns, pages [1, 3] (one wide page unfolded: host page 1 left half, 3 right half).
  - page 1: today (3x3, 0,0), performance (3x3, 3,0), Lights panel (6x3, 0,3); bottom row (y 13): WireGuard, Discord,
    Gmail, Photos (OnePlus gallery), Settings.
  - page 3: agents panel (6x3, 0,0), games (6x3, 0,3).
  - home.flow pins (hand-placed): wide = performance, games, lights, agents; folded = games, today + the 5 apps.
  - home.stacks empty. home.wide keeps stale cells for items no longer on home (steam, Besiege, fetch, search).
- Dock (pinned, right side folded and unfolded): Drive, Chrome, Dolphin, Camera, Steam, PowTerm.
- Apps: 140 (59 Android, 46 Linux, 35 web/PowOS). Android widget providers: 65 from 27 apps (X 9, Clock 7, Google 5,
  Chrome 4, Contacts 4, YouTube Music 3, Calendar 2, Hue 1, Claude 1, ChatGPT 1, Termux 1, ...); none are on home.
- OWL widgets shipped: today, fetch, terminal, games, performance (+ 25 examples: clock, system, battery, weather,
  agents, now-playing, notifications, ai-usage, ...).
- Most used (usage.frequent, top 20): Chrome, Calculator, Dolphin, PowTerm, Kate, Discord, Plasma, Settings, Steam,
  Termux, WireGuard, Konsole, YouTube, Camera, Broforce, Calendar, Play Store, X, PowApps, Notes. Drive is 21st,
  Gmail 24th, Photos 29th.
- Recent: YouTube, Chrome, Calculator, Dolphin, Clock, Contacts, Camera, Discord, Calendar, PowTerm, Kate, Drive,
  Venice Unleashed, PowApps, powmap, ... plus many web pages of the owner's services (agent gateway/forum, LiteLLM).

## Layout chosen

Kept: every widget and panel the user placed (today, performance, games, agents, Lights), the dock's side and the
bottom-row app strip (thumb reach). Nothing removed. Page 1 = daily use (manager's brief: agents + board, PowTerm,
Discord, games/VU, perf meter), page 3 = the rest.

| where | what | why |
|---|---|---|
| dock | Calculator, Chrome, Dolphin, Camera, Steam, PowTerm | the most used; Calculator (2nd) replaces Drive (21st) |
| page 1, rows 0-2 | agents panel 6x3 | the agent/board workflow, first thing seen |
| page 1, rows 3-5 | performance 3x3, today 3x3 | perf meter + next event |
| page 1, rows 6-8 | games 6x3 | games / VU |
| page 1, row 13 | Discord, Kate, Plasma, Termux, WireGuard, Settings | 5th-11th most used not in the dock |
| page 3, rows 0-2 | Lights panel 6x3 | home control |
| page 3, row 13 | Gmail, Photos, YouTube, Calendar, Drive, Venice Unleashed | the rest of the regulars |

Unfolded: the same cells side by side (page 1 left half, page 3 right half, x + 7), so both screens show one layout.

## Apply and revert

- `tools/phone/verify/home-workflows-apply.sh` (queue, free window, no touch): saves the layout to the Mac
  (OUT/before.json) and the phone's store `home.layout.previous`, applies through the host bridge, shoots both screens.
- Revert: Settings > style > home > "previous layout" > restore (tap twice) - `shell/hosts/layoutsave.ts`; it saves the
  layout it replaces, so a restore can be undone the same way. Mac copy of the original:
  `~/.cache/powos-home-workflows/backup-20261202-0450.json` (taken read-only before any change).
