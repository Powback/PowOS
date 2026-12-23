// The cover screen's home turned sideways (shell/ui/sideways.ts): node --test shell/test/sideways.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { halfRows, splitRow, toCell, toView } from "../ui/sideways.ts";

const cell = (x: number, y: number, w: number, h: number) => ({ x, y, w, h });

test("a page that fits is split at the screen's rows", () => {
  assert.equal(splitRow([cell(0, 0, 6, 2), cell(0, 8, 6, 2)], 5), 5);
  assert.equal(splitRow([], 5), 5);
});

test("a tile is never cut: the split moves to the evenest whole row", () => {
  const cells = [cell(0, 0, 6, 2), cell(0, 2, 3, 2), cell(0, 4, 6, 3), cell(0, 7, 6, 2)];
  const at = splitRow(cells, 5);
  assert.equal(at, 4);
  assert.equal(halfRows(cells, at), 5);
});

test("one tall tile: the page stays whole", () => {
  assert.equal(splitRow([cell(0, 0, 6, 9)], 5), 9);
});

test("a view cell let go where it shows is the same stored cell", () => {
  for (const c of [cell(0, 0, 3, 2), cell(3, 3, 3, 2), cell(0, 5, 6, 2), cell(5, 9, 1, 1)]) assert.deepEqual(toCell(toView(c, 5, 6), 5, 6, 5), c);
});

test("a tile let go across the middle or the foot lands inside one half", () => {
  assert.deepEqual(toCell(cell(4, 4, 4, 2), 5, 6, 5), cell(2, 3, 4, 2));
  assert.deepEqual(toCell(cell(5, 4, 4, 2), 5, 6, 5), cell(0, 8, 4, 2));
});
