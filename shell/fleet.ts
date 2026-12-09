/**
 * The agent fleet in plain words: one model for the Agents screen and the home widget (ui/agents.tsx). Each agent is
 * mapped to the board task it is on, so a line says the task ("Media card redesign"), how far along it is (step 3 of
 * 7, from the board's --plan/--step) and what it's doing now, never a session's raw label.
 *
 * The session ↔ task link is the agent row's `work` (powos-agentsd): set by the agent's own `powos agents task set
 * <id> --step/--plan/--progress/--commit` calls, and for a helper (subagent) by the board slug its prompt names. The
 * task's words come from the board (STDB powos-agents `work`, fed into [workRows] by ui/agents.tsx BoardFeed while
 * something shows the fleet and an agent holds a task).
 *
 * Groups: working (doing something now), attention (errored, stuck, asking, or waiting on a phone check), the manager
 * (its own row), and the rest folded: idle sessions, sessions done today, and anything older than a day.
 */
import { signal } from "@preact/signals";
import { agent, agentIds, asks, isSub, QUEUED_STEP, tasks } from "./agents.ts";
import type { Agent } from "./types.ts";

/** The board columns the fleet reads (powai.tsx WorkRow's). */
export interface WorkLite {
  id: string;
  title: string;
  owner: string;
  status: string;
  progressDone?: number;
  progressTotal?: number;
  step?: string;
  /** JSON: [{text, state: "done" | "current" | "next"}] in order. */
  steps?: string;
}
export type Step = { text: string; state: "done" | "current" | "next" };

/** The board's tasks by id. */
export const workRows = signal<Map<string, WorkLite>>(new Map());

export interface Worker {
  a: Agent;
  /** What it's on, in plain words: its board task's title, else the best words the session has. */
  title: string;
  /** Step [done + 1] of [total] (total 0: the task has no plan). */
  done: number;
  total: number;
  /** What it's doing now, one short sentence. */
  now: string;
  /** Attention only: why, plainly ("Can't start: model not found"), and the one thing to do. */
  reason?: string;
  /** answer: an ask is open (allow it in place; the screen has deny + tell). */
  action?: "restart" | "open" | "answer";
  task?: WorkLite;
}

export interface Fleet {
  working: Worker[];
  attention: Worker[];
  manager: Worker | null;
  idle: Agent[];
  doneToday: Agent[];
  older: Agent[];
}

const DAY_MS = 24 * 3_600_000;
/** A working agent that said nothing for this long is stuck (powos-agentsd's own staleness is 30 minutes). */
const STUCK_MS = 30 * 60_000;
const MANAGER = new Set(["manager"]);

/** Known failures, as the user should read them. */
const ERRORS: [RegExp, string][] = [
  [/model_not_found|model not found/i, "Can't start: model not found"],
  [/rate.?limit|429|usage limit/i, "Hit the usage limit"],
  [/overloaded|529/i, "The model is overloaded"],
  [/401|unauthori[sz]ed|invalid.?api.?key|credentials|oauth/i, "Signed out: needs a new login"],
  [/context.?(length|window)|prompt is too long/i, "Ran out of room: its context is full"],
  [/ECONNREFUSED|network|timed? ?out/i, "Lost its connection"],
];

/** A board task by the id an agent named (exact, else a unique prefix: `task set` takes those too). */
export function taskOf(id: string | undefined): WorkLite | undefined {
  if (!id) return undefined;
  const rows = workRows.value;
  const exact = rows.get(id);
  if (exact) return exact;
  let hit: WorkLite | undefined;
  for (const [k, w] of rows) {
    if (!k.startsWith(id)) continue;
    if (hit) return undefined;
    hit = w;
  }
  return hit;
}

/** A JSON-array column ("" or bad: none). */
export function stepsOf(w: WorkLite | undefined): Step[] {
  try {
    const v = JSON.parse(w?.steps || "[]");
    return Array.isArray(v) ? v.filter((s) => s && typeof s.text === "string" && s.text.trim()) : [];
  } catch {
    return [];
  }
}

/** Sentence case, single spaces. */
const plain = (s: string) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t ? t[0].toUpperCase() + t.slice(1) : "";
};

/** "Wrap up …" at [n] characters, cut at a word. */
export function shorten(s: string, n: number) {
  if (s.length <= n) return s;
  const cut = s.slice(0, Math.max(1, n - 1));
  const at = cut.lastIndexOf(" ");
  return `${(at > n * 0.5 ? cut.slice(0, at) : cut).replace(/[\s,.;:-]+$/, "")}…`;
}

/** A session label that says nothing to the user: a raw tag, a state word, an error code, a path. */
const RAW = /^(<[^>]*>?|<.*|idle|working|done|blocked|[a-z]+(_[a-z]+)+|\S+\/\S+)$/i;
/** Wrappers the hooks put before a prompt ("[inbox message from agent 'coordinator' (normal)]: …"). */
const WRAPPER = /^\[[^\]]*\]:?\s*/;

/** The best plain words a session has for what it's on ("" if none). */
export function ownWords(a: Agent) {
  const t = (a.title || "").replace(WRAPPER, "").trim();
  if (!t || RAW.test(t) || t.startsWith("<")) return "";
  return plain(t);
}

/** A file's own name, not its path. */
const baseName = (r: string) => r.split(/\s+/)[0].split("/").pop() || r;

/** Per tool: its words with the step's argument (null: the bare words always), and without one. */
const TOOL_WORDS: Record<string, [((rest: string) => string) | null, string]> = {
  Bash: [commandWords, "Running a command"],
  Read: [(r) => `Reading ${baseName(r)}`, "Reading a file"],
  Edit: [(r) => `Editing ${baseName(r)}`, "Editing a file"],
  Write: [(r) => `Editing ${baseName(r)}`, "Editing a file"],
  Grep: [null, "Searching the code"],
  Glob: [null, "Searching the code"],
  WebFetch: [null, "Looking something up online"],
  WebSearch: [null, "Looking something up online"],
  Task: [(r) => `Starting a helper: ${r}`, "Starting a helper"],
  Agent: [(r) => `Starting a helper: ${r}`, "Starting a helper"],
};

/** A path-like token ("/Users/macback/pw/x", "~/pw/x", "shell/ui/a.tsx"): never shown in a row (the user, 11-01). */
const PATHY = /(^|\s)[~.]?\S*\/\S*/g;
/** A leading "cd <dir> &&" / "cd <dir>;" (or a bare "cd <dir>"): where it runs, not what. */
const CD = /^cd\b\s*\S*\s*(&&|;)?\s*/i;

/** A raw command as row words: no leading cd, no paths; nothing left: "Running a command". */
function commandWords(cmd: string) {
  const t = cmd.replace(CD, "").replace(PATHY, " ").replace(/\s+/g, " ").trim();
  return t.length > 2 ? plain(t) : "Running a command";
}

/** What the tool step says, as a sentence ("Bash final renders" → "Final renders"; "Grep" → "Searching the code"); never a path. */
export function stepWords(step: string) {
  const s = (step || "").trim();
  if (!s || s.startsWith("<")) return "";
  if (CD.test(s)) return commandWords(s);
  const t = toolWords(s).replace(PATHY, " ").replace(/\s+/g, " ").trim();
  return t.length > 2 ? t : "Working";
}

function toolWords(s: string) {
  if (/^mcp__comms__send/i.test(s)) return "Messaging another agent";
  if (/^mcp__/i.test(s)) return "Using a tool";
  const m = s.match(/^(Bash|Read|Edit|Write|Grep|Glob|Task|Agent|WebFetch|WebSearch)\b\s*(.*)$/);
  if (!m) return plain(s);
  const [withRest, bare] = TOOL_WORDS[m[1]];
  return m[2] && withRest ? withRest(m[2]) : bare;
}

/** The states in which a known failure in its words means it stopped on it. */
const FAILED_STATES = new Set(["blocked", "idle", "paused"]);

/** The known failure [a] stopped on, as the user should read it (undefined: none). */
function failureOf(a: Agent): string | undefined {
  if (!FAILED_STATES.has(a.state)) return undefined;
  const text = `${a.step} ${a.title} ${a.report}`;
  return ERRORS.find(([rx]) => rx.test(text))?.[1];
}

/** [a] waits on the user: its open ask, if any. */
function askTrouble(a: Agent): Pick<Worker, "reason" | "action"> {
  const ask = asks.value.find((x) => x.agent === a.id && x.answer == null);
  // Claude Code's own permission prompt (a Mac session's: no PowOS ask), what it asks about as powos-agentsd caught it.
  if (!ask) return { reason: a.question_tool ? `Wants to ${a.question_tool === "Bash" ? "run a command" : `use ${a.question_tool}`}` : "Wants your permission", action: "open" };
  return { reason: `Wants to ${ask.tool === "Bash" ? "run a command" : `use ${ask.tool}`}`, action: "answer" };
}

/** Idle on a task that waits for its phone check. */
// Parked (backlog, stale) isn't open work: a stale task's queued check waits for its device, not for this agent.
const awaitsCheck = (a: Agent, w: WorkLite | undefined) =>
  a.state === "idle" && !!w && !["done", "backlog", "stale"].includes(w.status) && w.step === QUEUED_STEP;

/** Why [a] needs the user, plainly, and what to do ("" : it doesn't). */
function trouble(a: Agent, w: WorkLite | undefined, now: number): Pick<Worker, "reason" | "action"> | null {
  const err = failureOf(a);
  if (err) return { reason: err, action: "restart" };
  if (a.state === "needs_you") return askTrouble(a);
  if (a.state === "blocked") return { reason: "Stuck: its last tries kept failing", action: "restart" };
  if (a.state === "working" && now - a.last > STUCK_MS) return { reason: "Quiet for over 30 minutes", action: "open" };
  if (awaitsCheck(a, w)) return { reason: "Waiting for its phone check", action: "open" };
  return null;
}

/**
 * The project [a] works in, by its working directory: a PowOS checkout or worktree (~/Projects/PowOS/…, ~/pw/<name>,
 * the phone's powos paths) is "PowOS", another ~/Projects/<p>/… is <p>, else the folder's own name; a helper is its
 * parent's. No directory known: PowOS (the board's own agents report none on the phone). An agent on a board task is
 * PowOS's whatever its directory (the board is PowOS's).
 */
export function projectOf(a: Agent, depth = 0): string {
  if (a.work) return "PowOS";
  const up = a.parent && depth < 4 ? agent(a.parent)?.value : undefined;
  return up ? projectOf(up, depth + 1) : projectOfDir(a.cwd || "");
}

/**
 * The workspace root, no project of its own: the Mac's spool sends only the directory's last name (powos-agentsd, mirror
 * mac.json: cwd "Projects" for the PowOS coordinator in ~/Projects and its helpers, "rsi-native" for that project), and
 * the coordinator that runs PowOS's agents sits there (2026-10-31: every working PowOS agent was under "Other projects").
 */
const WORKSPACE = /^(~|Projects|macback|home)$/i;

/** A working directory's project ("", the workspace root and PowOS paths: "PowOS"). */
function projectOfDir(cwd: string): string {
  if (!cwd || WORKSPACE.test(cwd.replace(/\/+$/, "").split("/").pop() || "") || /(^|\/)(pw|PowOS)(\/|$)|powos/i.test(cwd)) return "PowOS";
  const m = /\/Projects\/([^/]+)/.exec(cwd);
  return m ? m[1] : cwd.replace(/\/+$/, "").split("/").pop() || "PowOS";
}

/** [a] works on PowOS (the AI page's own project: its column leads with these). */
export const isPowOS = (a: Agent) => projectOf(a) === "PowOS";

/** A brief's boilerplate sentences (how to work, not what): skipped when summarising its prompt. */
const BOILERPLATE = /^(one job|setup|push only|never|scoped|check|gate|hand back|plain commit|another agent)\b|≤\s*\d+\s*min/i;

/**
 * A prompt as one line of what it asks (the user, 11-01: "General-purpose session" is useless): wrappers, code spans,
 * paths and URLs out, the brief's boilerplate sentences skipped, its first real sentence at 70 characters ("" if none).
 */
export function summarise(prompt: string) {
  const t = (prompt || "")
    .replace(WRAPPER, "")
    .replace(/`[^`]*`?/g, " ")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(PATHY, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!t || t.startsWith("<") || RAW.test(t)) return "";
  const sentence = t.split(/(?<=[.!?])\s+/).find((x) => x.replace(/[^\p{L}]/gu, "").length > 3 && !BOILERPLATE.test(x)) || "";
  return plain(shorten(sentence.replace(/[\s.:;,-]+$/, ""), 70));
}

/** A Mac session's tmux label ("E: issues": its window letter and folder) - a code, not what it works on. */
const TMUX_LABEL = /^[A-Z]:\s/;

/**
 * [a]'s task words: its board task's title, else its first prompt (or its label, never a tmux "E: issues" code)
 * summarised, else where it works. The AI page's cards and the home widget both title by this.
 */
export function titleOf(a: Agent, w: WorkLite | undefined) {
  if (w?.title) return plain(w.title);
  const p = projectOf(a);
  const label = TMUX_LABEL.test(a.title || "") ? "" : summarise(a.title);
  return summarise(a.prompt || "").replace(TMUX_LABEL, "") || label || (p === "PowOS" ? "PowOS agent" : `Work in ${p}`);
}

/** The board's step for [w] ("" when none or only queued). */
const boardStepOf = (w: WorkLite | undefined) => (w?.step && w.step !== QUEUED_STEP ? plain(w.step.replace(PATHY, " ")) : "");

/** [a]'s progress [done, total]: its board task's plan, else the session's own task list (items done of all); [0, 0] none. */
function progressOf(a: Agent, w: WorkLite | undefined): [number, number] {
  if (w?.progressTotal) return [Math.min(w.progressDone ?? 0, w.progressTotal), w.progressTotal];
  const own = tasks.value.get(a.id) ?? [];
  return [own.filter((t) => t.status === "done").length, own.length];
}

/** [a] as a fleet line: task words, progress and its step now. */
function workerOf(a: Agent): Worker {
  const w = taskOf(a.work);
  const [done, total] = progressOf(a, w);
  // The board's --step first (the agent's own words, the user 11-01); its live tool step only without one.
  const live = a.state === "working" ? stepWords(a.step) : "";
  return { a, title: titleOf(a, w), done, total, now: boardStepOf(w) || live, task: w };
}

/** The manager's row: what it is doing, in plain words. */
function managerWords(a: Agent): string {
  const s = stepWords(a.step);
  const asked = (a.title || "").replace(WRAPPER, "").trim();
  if (a.state === "working") {
    if (/^Messaging/.test(s)) return "Handing out work to the agents";
    if (/agents task/.test(a.step)) return "Updating the board";
    if (asked && !RAW.test(asked)) return `Answering you: “${shorten(asked, 60)}”`;
    return s || "Thinking";
  }
  if (a.state === "needs_you") return "Waiting for your answer";
  return "Waiting for your next message";
}

/** The manager's row: the most recent manager session. */
function placeManager(out: Fleet, a: Agent) {
  if (!out.manager || a.last > out.manager.a.last) out.manager = { ...workerOf(a), now: managerWords(a) };
}

/** [a] (not the manager, not gone) into its group. [busyParents]: sessions shown by their working helpers. */
function place(out: Fleet, a: Agent, now: number, busyParents: ReadonlySet<Agent["parent"]>) {
  const sub = isSub(a);
  const t = trouble(a, taskOf(a.work), now);
  const fresh = now - a.last < DAY_MS;
  if (t && (fresh || a.state === "needs_you")) {
    out.attention.push({ ...workerOf(a), ...t });
    return;
  }
  if (!sub && busyParents.has(a.id)) return;
  if (a.state === "working") {
    out.working.push(workerOf(a));
    return;
  }
  if (sub) return;
  if (!fresh) out.older.push(a);
  else out.idle.push(a);
}

/** The whole fleet, grouped (reads the agent signals: a component calling it redraws when they change). */
export function fleet(now = Date.now()): Fleet {
  const all = agentIds.value.map((id) => agent(id)?.value).filter((a): a is Agent => !!a);
  const out: Fleet = { working: [], attention: [], manager: null, idle: [], doneToday: [], older: [] };
  // A session whose helpers are working is shown by them (each is one piece of work); the session itself is not.
  const busyParents = new Set(all.filter((a) => isSub(a) && a.state === "working").map((a) => a.parent));
  for (const a of all) {
    if (!isSub(a) && MANAGER.has(a.role)) placeManager(out, a);
    else if (a.state !== "gone") place(out, a, now, busyParents);
    else if (now - a.last < DAY_MS) out.doneToday.push(a);
  }
  const recent = (x: { a: Agent }, y: { a: Agent }) => y.a.last - x.a.last;
  out.working.sort(recent);
  out.attention.sort(recent);
  out.idle.sort((x, y) => y.last - x.last);
  out.doneToday.sort((x, y) => y.last - x.last);
  out.older.sort((x, y) => y.last - x.last);
  return out;
}

/**
 * Other projects' agents under Working now (the AI page's ⋯ "Other projects (N)", off at first): with it off, "working"
 * everywhere - the AI page, its strip, the Agents screen and the home widget - is PowOS's own agents.
 */
export const otherProjects = signal(false);

/**
 * The one "working now" (the user, 11-01 18:26: the widget said 11 while the AI page said 3-5): the fleet's working
 * agents (live, a turn running: fleet() puts one quiet 30 minutes under attention), PowOS's own first, other projects'
 * only with [otherProjects] on. Every count and list of working agents reads this, never f.working directly.
 */
export function workingNow(f: Fleet): Worker[] {
  const own = f.working.filter((x) => isPowOS(x.a));
  return otherProjects.value ? [...own, ...f.working.filter((x) => !isPowOS(x.a))] : own;
}

/** "3 working · 1 needs you", the widget's and the screen's head. */
export function headline(f: Fleet) {
  const parts = [`${workingNow(f).length} working`];
  if (f.attention.length) parts.push(`${f.attention.length} need${f.attention.length === 1 ? "s" : ""} you`);
  return parts.join(" · ");
}

/** The one action on an attention line. Restart: the manager restarts it (no agent restarts itself from here). */
export function restartNote(x: Worker) {
  return `Please restart the ${x.a.role} agent on ${x.a.host}${x.task ? ` (task ${x.task.id})` : ""}: ${x.reason}.`;
}
