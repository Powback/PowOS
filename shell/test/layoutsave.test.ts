// The previous home layout, restored (shell/hosts/layoutsave.ts): node --test shell/test/layoutsave.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { isSaved, restore, restorePlan, snapshot, PREVIOUS, type SavedLayout } from "../hosts/layoutsave.ts";
import type { Bridge, Cell, Home, HomeItem } from "../types.ts";

const cell = (x: number, y: number, w = 1, h = 1): Cell => ({ x, y, w, h });
const item = (key: string, kind: HomeItem["kind"], page: number, c: Cell | null): HomeItem =>
  ({ key, kind, page, cell: c, resizable: kind !== "app", minSize: [1, 1], size: null }) as HomeItem;

const before: Home = { columns: 6, pages: [1, 3], items: [item("w.owl", "widget", 1, cell(0, 0, 3, 3)), item("app:a", "app", 1, cell(0, 13))] };
const after: Home = {
  columns: 6,
  pages: [1, 3],
  items: [item("w.owl", "widget", 3, cell(0, 6, 6, 3)), item("app:a", "app", 3, cell(1, 13)), item("app:new", "app", 1, cell(2, 13)), item("new.owl", "widget", 1, cell(0, 0, 3, 3))],
};

test("restore plan: added apps go, widgets never; the rest back at its cell and page", () => {
  const saved: SavedLayout = { v: 1, at: 1, why: "x", home: before, stores: {}, dock: null };
  const p = restorePlan(saved, after);
  assert.deepEqual(p.remove, ["app:new"]);
  assert.deepEqual(p.place, [["w.owl", cell(0, 0, 3, 3), 1], ["app:a", cell(0, 13), 1]]);
});

test("restore: stores and dock written back, and the replaced layout saved (a restore undoes the same way)", async () => {
  let home = structuredClone(after);
  const store: Record<string, unknown> = { "home.wide": { "app:new": cell(0, 0) }, dock: ["x"] };
  const n = {
    home: {
      get: async () => structuredClone(home),
      place: async (key: string, c: Cell, page: number) => void (home.items = home.items.map((i) => (i.key === key ? { ...i, cell: c, page } : i))),
      remove: async (key: string) => void (home.items = home.items.filter((i) => i.key !== key)),
    },
    store: { get: async (k: string) => store[k] ?? null, set: async (k: string, v: unknown) => void (store[k] = v) },
  } as unknown as Bridge;
  const saved = await snapshot(n, "ignored");
  saved.home = before;
  saved.stores = { "home.wide": { "w.owl": cell(0, 0, 3, 3) }, "home.flow": null, "home.stacks": null };
  saved.dock = ["y"];
  await restore(n, saved);
  assert.deepEqual(home.items.map((i) => [i.key, i.page, i.cell]), [["w.owl", 1, cell(0, 0, 3, 3)], ["app:a", 1, cell(0, 13)], ["new.owl", 1, cell(0, 0, 3, 3)]]);
  assert.deepEqual(store["home.wide"], { "w.owl": cell(0, 0, 3, 3) });
  assert.deepEqual(store.dock, ["y"]);
  const prev = store[PREVIOUS];
  assert.ok(isSaved(prev));
  assert.equal((prev as SavedLayout).why, "restored");
  assert.equal((prev as SavedLayout).home.items.length, 4);
});
