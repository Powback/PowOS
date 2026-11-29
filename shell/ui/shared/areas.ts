/**
 * The board's areas, in the AI page's order - the board's project names (lib/ai/agents/powos-agents-cli AREAS,
 * `task set --project`), anything else is "Other". Plain data, no framework.
 *
 * This is `@powos/shared/areas` (apps/build.sh's alias for shell/ui/shared, friction f179): the AI page's board
 * (shell/ui/aiboard.tsx) and the Progress app (apps/powos-progress) both group by it. Each keeps its own areaOf - the
 * board also maps its old "PowOS · ..." project names onto an area.
 */
export const AREAS = ["Windows", "Home & launcher", "Shade & lock", "Games", "Performance", "Kernel & system", "AI page", "Apps", "Agents & tooling"];
export const OTHER = "Other";

/** [rows] by area, in AREAS order, Other last, empty areas left out (each keeps its rows' order). */
export function byArea<T>(rows: T[], areaOf: (row: T) => string): [string, T[]][] {
  const m = new Map<string, T[]>([...AREAS, OTHER].map((a) => [a, []]));
  for (const r of rows) (m.get(areaOf(r)) ?? m.get(OTHER)!).push(r);
  return [...m].filter(([, l]) => l.length);
}
