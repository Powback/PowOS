/**
 * What THIS host actually answers, asked once and remembered: the "+ widget" picker offers a card only for a widget
 * that can draw something here, so no card in it is a dead click (the desktop baseline, 2026-12-30: the picker's
 * terminal, widget store and AUR cards did nothing at all on powos-shell, and its Android row said "no widgets").
 *
 * A probe is a REAL call - one harmless read per area - not a guess from `powos.host`. That matters on this host more
 * than on the phone: powos-shell's bridge grows a service at a time (`unsupported: media.state` today, answered next
 * week), and hosts/desktop.ts passes the native calls straight through, so a method being *present* on the bridge
 * object says nothing about whether the host behind it answers. The one exception is an area the Bridge itself leaves
 * out on this host (powos.power on an older desktop host) - there, presence is checked first and the call never made.
 *
 * Probed once per page: the answers do not change while the shell runs (a new powos-shell is a new page).
 */
import { useEffect, useState } from "preact/hooks";
import { powos } from "../bridge.ts";
import { screens } from "../screens.ts";

/** An area a widget needs the host for. */
export type Cap = "agents" | "appwidgets" | "battery" | "media" | "power" | "screens" | "status";

const no = () => Promise.reject(new Error("unsupported"));

/**
 * The widget store, the AUR store and the built-in terminal widget all go through screens.* (screens.ts act/useScreen):
 * watching one is the read. A screen already open is its own proof - and must not be unwatched under it.
 */
async function probeScreens() {
  if (screens.peek().length) return;
  await powos.screens.watch("store");
  await powos.screens.unwatch("store").catch(() => {});
}

/** One harmless read per area: every host either answers it or rejects ("unsupported: ..."). */
const PROBE: Record<Cap, () => Promise<unknown>> = {
  agents: () => powos.agents.default(),
  appwidgets: () => powos.appWidgets.providers(),
  battery: () => powos.system.battery(),
  media: () => powos.media.state(),
  power: () => powos.power?.profile() ?? no(),
  screens: probeScreens,
  status: () => powos.system.status?.() ?? no(),
};

const asked = new Map<Cap, Promise<boolean>>();

/** Whether this host answers [cap] at all. The call is made once; every later ask is the same promise. */
export function hostHas(cap: Cap): Promise<boolean> {
  let p = asked.get(cap);
  if (!p) {
    p = Promise.resolve()
      .then(PROBE[cap])
      .then(() => true, () => false);
    asked.set(cap, p);
  }
  return p;
}

/**
 * [caps] this host answers, as a set. Null until every probe is in, so a picker draws its catalogue once instead of
 * flashing cards that then disappear.
 */
export function useHostCaps(caps: Cap[]): Set<Cap> | null {
  const key = caps.join(" ");
  const [have, setHave] = useState<Set<Cap> | null>(null);
  useEffect(() => {
    let live = true;
    setHave(null);
    Promise.all(caps.map((c) => hostHas(c).then((ok) => [c, ok] as const))).then((pairs) => {
      if (live) setHave(new Set(pairs.filter(([, ok]) => ok).map(([c]) => c)));
    });
    return () => void (live = false);
  }, [key]);
  return have;
}
