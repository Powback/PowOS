#!/usr/bin/env bash
# shellcheck disable=SC2016  # check() evals its single-quoted conditions
# test-panel-taskfilter.sh - powos-panel-multimon / powos-panel-responsive: who owns "show only tasks from the
# current screen" on a taskbar.
#
# PowOS used to force showOnlyCurrentScreen=true onto EVERY icon task manager in the shell at every login, and
# powos-panel-responsive restored a flat true after a narrow spell. So a taskbar whose filter the user had turned
# off came back on at the next login, or after one portrait/phone stream, for good - and on a primary screen where
# the filter matches nothing, that is a taskbar showing only its pinned launchers (.58, DP-3, 08-05).
#
# The rule now: the filter is ours only on a taskbar WE created (marker powosMultimon). Anywhere else we read it,
# never write it. responsive still turns it off while the screen is narrow, but puts back what it found
# (powosResponsivePrev), not true.
#
# The two embedded plasmashell scripts are run here in node against a stub of the scripting API (panels(),
# widgets(), readConfig/writeConfig), which is where the whole decision lives.
set -u
REPO=$(cd "$(dirname "$0")/../.." && pwd)
pass=0 fail=0
ok() { echo "  PASS $1"; pass=$((pass + 1)); }
no() { echo "  FAIL $1"; fail=$((fail + 1)); }
check() { if eval "$2"; then ok "$1"; else no "$1"; return 1; fi; }

command -v node >/dev/null || { echo "skip: no node"; exit 0; }
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT

# The JS between `script_body='` and its closing quote, exactly what the script hands plasmashell.
extract() { sed -n "/^script_body='\$/,/^'\$/p" "$1" | sed '1d;$d'; }
extract "$REPO/bin/powos-panel-multimon"  > "$T/multimon.js"
extract "$REPO/bin/powos-panel-responsive" > "$T/responsive.js"
check "multimon JS extracted"   '[ -s "$T/multimon.js" ]' || { echo "$pass/$fail"; exit 1; }
check "responsive JS extracted" '[ -s "$T/responsive.js" ]' || { echo "$pass/$fail"; exit 1; }

cat > "$T/harness.js" <<'NODE'
const fs = require("fs"), vm = require("vm");
const MULTIMON = fs.readFileSync(process.argv[2], "utf8");
const RESPONSIVE = fs.readFileSync(process.argv[3], "utf8");

// Plasma stores config as text: readConfig gives "true"/"false" back, which is why both scripts have isTrue().
let nextId = 100;
function widget(type, cfg) {
  return {
    type, id: nextId++, _cfg: Object.assign({}, cfg), currentConfigGroup: null,
    readConfig(k, d) { return (k in this._cfg) ? this._cfg[k] : (d === undefined ? "" : d); },
    writeConfig(k, v) { this._cfg[k] = (typeof v === "boolean") ? String(v) : String(v); },
    reloadConfig() {},
  };
}
function panel(screen, widgets) {
  const p = {
    id: nextId++, screen, location: "bottom", height: 44, _w: widgets || [], _cfg: {}, currentConfigGroup: null,
    addWidget(type) { const w = widget(type, {}); p._w.push(w); p._cfg.AppletOrder = p._w.map(x => x.id).join(";"); return w; },
    widgets() { return p._w.slice(); },
    readConfig(k, d) { return (k in p._cfg) ? p._cfg[k] : (d === undefined ? "" : d); },
    writeConfig(k, v) { p._cfg[k] = String(v); }, reloadConfig() {},
  };
  p._cfg.AppletOrder = p._w.map(x => x.id).join(";");
  return p;
}
function tasks(cfg) { return widget("org.kde.plasma.icontasks", cfg); }
function spacer() { return widget("org.kde.plasma.panelspacer", { expanding: "true" }); }

function run(body, prelude, panelList, geom) {
  const ctx = {
    panels: () => panelList, screenCount: Object.keys(geom).length,
    screenGeometry: (s) => geom[s], print: () => {},
    Panel: function () { const p = panel(-1, []); panelList.push(p); return p; },
  };
  vm.runInNewContext(prelude + "\n" + body, ctx);
  return panelList;
}
const multimon = (handled, panelList, geom) => run(MULTIMON, "var HANDLED = [" + handled.join(",") + "];", panelList, geom);
const responsive = (threshold, panelList, geom) => run(RESPONSIVE, "var THRESHOLD = " + threshold + ";", panelList, geom);

const out = [];
function report(tag, w) {
  ["showOnlyCurrentScreen", "powosMultimon", "powosResponsive", "powosResponsivePrev"].forEach(k =>
    out.push(tag + "." + k + "=" + (k in w._cfg ? w._cfg[k] : "<unset>")));
}
const WIDE = { 0: { width: 5120, height: 1440 } };
const TWO = { 0: { width: 5120, height: 1440 }, 1: { width: 1440, height: 2560 } };

// A: a second screen appears. Its new taskbar is ours; the one already on screen 0 is not touched.
{
  const mine = tasks({});                       // the user's own taskbar, filter never set
  const list = [panel(0, [spacer(), mine, spacer()])];
  multimon([0], list, TWO);
  report("A.user", mine);
  const made = list[1].widgets().filter(w => w.type === "org.kde.plasma.icontasks")[0];
  report("A.new", made);
  out.push("A.panels=" + list.length);
}
// B: the every-login re-assert pass, with nothing to create.
{
  const ours = tasks({ powosMultimon: "true", showOnlyCurrentScreen: "false" });   // flipped by a config rewrite
  const theirs = tasks({ showOnlyCurrentScreen: "false" });                        // the user turned it off
  const narrow = tasks({ powosMultimon: "true", powosResponsive: "true", showOnlyCurrentScreen: "false" });
  multimon([0, 1], [panel(0, [ours]), panel(0, [theirs]), panel(0, [narrow])], WIDE);
  report("B.ours", ours); report("B.theirs", theirs); report("B.narrow", narrow);
}
// C: responsive on one of our taskbars - off while narrow, back on when wide.
{
  const w = tasks({ powosMultimon: "true", showOnlyCurrentScreen: "true" });
  const list = [panel(0, [spacer(), w, spacer()])];
  responsive(1920, list, { 0: { width: 1440, height: 2560 } }); report("C.narrow", w);
  responsive(1920, list, WIDE); report("C.wide", w);
}
// D: responsive on a taskbar whose filter the user had OFF - a narrow spell must not turn it on.
{
  const w = tasks({ showOnlyCurrentScreen: "false" });
  const list = [panel(0, [spacer(), w, spacer()])];
  responsive(1920, list, { 0: { width: 1080, height: 1920 } }); report("D.narrow", w);
  responsive(1920, list, WIDE); report("D.wide", w);
}
// E: claimed by an older build, so no remembered value: ours iff multimon made the taskbar.
{
  const ours = tasks({ powosMultimon: "true", powosResponsive: "true", showOnlyCurrentScreen: "false" });
  const theirs = tasks({ powosResponsive: "true", showOnlyCurrentScreen: "false" });
  responsive(1920, [panel(0, [spacer(), ours, spacer()]), panel(0, [spacer(), theirs, spacer()])], WIDE);
  report("E.ours", ours); report("E.theirs", theirs);
}
console.log(out.join("\n"));
NODE

out=$(node "$T/harness.js" "$T/multimon.js" "$T/responsive.js" 2>&1) || { echo "FAIL | harness: $out"; exit 1; }
has() { echo "$out" | grep -qx "$1"; }

echo "multimon: the filter is set on the taskbar it creates, nowhere else"
check "a new screen gets a panel"                      'has "A.panels=2"'
check "its task manager filters to that screen"        'has "A.new.showOnlyCurrentScreen=true"'
check "and is marked ours"                             'has "A.new.powosMultimon=true"'
check "the taskbar already there is left alone"        'has "A.user.showOnlyCurrentScreen=<unset>"'
check "and is not claimed"                             'has "A.user.powosMultimon=<unset>"'

echo "multimon: every login re-asserts the filter on our taskbars only"
check "ours, flipped by a config rewrite, is healed"   'has "B.ours.showOnlyCurrentScreen=true"'
check "a taskbar the user turned off stays off"        'has "B.theirs.showOnlyCurrentScreen=false"'
check "and stays unclaimed"                            'has "B.theirs.powosMultimon=<unset>"'
check "one responsive holds narrow is left to it"      'has "B.narrow.showOnlyCurrentScreen=false"'

echo "responsive: narrow turns the filter off, wide puts back what it found"
check "narrow: our taskbar shows every window"         'has "C.narrow.showOnlyCurrentScreen=false"'
check "narrow: it remembers the filter was on"         'has "C.narrow.powosResponsivePrev=true"'
check "wide: the per-screen filter comes back"         'has "C.wide.showOnlyCurrentScreen=true"'
check "wide: the claim is released"                    'has "C.wide.powosResponsive=false"'
check "narrow: a user-off filter is remembered off"    'has "D.narrow.powosResponsivePrev=false"'
check "wide: it is still off (was a one-way door)"     'has "D.wide.showOnlyCurrentScreen=false"'
check "wide: claimed by an old build, ours -> on"      'has "E.ours.showOnlyCurrentScreen=true"'
check "wide: claimed by an old build, theirs -> off"   'has "E.theirs.showOnlyCurrentScreen=false"'

echo "test-panel-taskfilter: $pass passed, $fail failed"
[ "$fail" = 0 ]
