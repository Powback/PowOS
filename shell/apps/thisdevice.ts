/**
 * This phone itself, for the Devices app: whether its other devices may lock it without root (devices/LockAccess.kt -
 * Android's lock-only device admin, which the person turns on from the app and off there or in Settings). Every call
 * rejects on an APK without it (feature-detect: catch it and show nothing); onLock follows every change.
 */
import { powos } from "../bridge.ts";
import { importLayout, type LayoutExport } from "../homeimport.ts";
import { apps, dock, setDock } from "../state.ts";
import type { KnownApps } from "../ui/shared/devicesview.ts";
import type { FindMyAsk } from "../ui/shared/findmy.ts";
import { PREFIX } from "./pages.ts";
import type { LockAccess } from "../types.ts";

export interface ThisDevice {
  lock(): Promise<LockAccess>;
  /** Android's own consent screen; the answer arrives through onLock (and lock() once the page is back). */
  allowLock(): Promise<LockAccess>;
  stopLock(): Promise<LockAccess>;
  onLock(on: (s: LockAccess) => void): () => void;
  /**
   * Another device's home and dock (its agent's "layout" answer) onto this one: apps by package, the ones not
   * installed here skipped (homeimport.ts). Resolves with the counts for the Devices app's line.
   */
  importHome(layout: LayoutExport): Promise<{ dock: number; home: number; skipped: string[] }>;
  /**
   * This phone's own enrollment as an approver (PowStation.kt): the Devices app's "New device wants to join" card and
   * Revoke on a phone, with no server command. Rejects on an APK without it (the card then stays hidden).
   */
  /** This device's PowOS apps by app id (name, icon URL): the missing-apps lists name and draw the ones it has. */
  known(): KnownApps;
  realm(op: "state" | "pending" | "devices" | "approve" | "revoke" | "rename", body?: object): Promise<any>;
  /** Ring / Stop ringing / Locate another device of the account through the realm (devices/FindMyRemote.kt). */
  findMy: FindMyAsk;
}

const none = () => Promise.reject(new Error("this PowOS app can't do that yet"));

export const thisDevice: ThisDevice = {
  lock: () => powos.devices?.lock() ?? none(),
  allowLock: () => powos.devices?.allowLock() ?? none(),
  stopLock: () => powos.devices?.stopLock() ?? none(),
  realm: (op, body) => powos.devices?.realm(op, body) ?? none(),
  findMy: (to, op) => powos.devices?.findMy?.(to, op) ?? none(),
  known: () =>
    Object.fromEntries(apps.value.filter((a) => a.key.startsWith(PREFIX)).map((a) => [a.key.slice(PREFIX.length), { name: a.label, icon: a.icon }])),
  onLock: (on) => powos.on("devices.lock", (s) => on(s as LockAccess)),
  importHome: (layout) =>
    importLayout(layout, {
      apps: () => powos.apps.list(),
      dock: async () => dock.value,
      home: () => powos.home.get(),
      setDock: async (keys) => setDock(keys),
      add: (app, page, cell) => powos.home.add(app, page, cell),
      group: (key, target) => powos.home.group(key, target),
      addPanel: (name, page, cell) => powos.home.addPanel(name, page, cell),
    }),
};
