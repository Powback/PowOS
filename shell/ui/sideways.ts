/**
 * Home on the cover screen turned sideways: 404 px tall for a page laid out ~10 rows deep, which squeezed every widget
 * to a strip and put icons over them (12-23). A page is shown as two halves side by side instead - its upper rows left,
 * the rest right - at square cells, as upright. Only the view: the stored layout is the upright one, and a drop goes
 * back to its cell there. Pure functions (shell/test/sideways.test.ts); ui/grid.tsx uses them.
 */
import type { Cell } from "../types.ts";

/** The first row of the right half for a page of [cells], [fit] square rows tall: never through a tile. */
export function splitRow(cells: Cell[], fit: number): number {
  const used = Math.max(0, ...cells.map((c) => c.y + c.h));
  const whole = (at: number) => !cells.some((c) => c.y < at && at < c.y + c.h);
  // Both halves fit at the screen's own rows: split there, the same room as upright.
  if (used <= fit * 2 && whole(fit)) return fit;
  let best = Math.max(used, fit);
  for (let at = 1; at < used; at++) if (whole(at) && Math.max(at, used - at) < Math.max(best, used - best)) best = at;
  return best;
}

/** The rows the taller half of a page split at [at] needs. */
export const halfRows = (cells: Cell[], at: number) => Math.max(0, ...cells.map((c) => (c.y >= at ? c.y + c.h - at : c.y + c.h)));

/** A stored cell where it shows: [cols] columns further right when it is in the lower half. */
export const toView = (c: Cell, at: number, cols: number): Cell => (c.y >= at ? { ...c, x: c.x + cols, y: c.y - at } : c);

/** The stored cell for one let go at view cell [v] (its half: the one its middle is over), inside that half's rows. */
export function toCell(v: Cell, at: number, cols: number, rows: number): Cell {
  const right = v.x + v.w / 2 > cols;
  const x = Math.max(0, Math.min(cols - v.w, right ? v.x - cols : v.x));
  const y = Math.max(0, Math.min((right ? rows : at) - v.h, v.y));
  return { ...v, x, y: right ? y + at : y };
}
