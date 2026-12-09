// One agent's page (ui/agents.tsx LiveView; board agent-page-is-useless-show-the-question-let-me-a, the user 12-09:
// "look at this page, it's bullshit" - a Mac session "Work in surfel-oom" said "Waiting for your answer" AND "Idle",
// its activity "asked: <ta…>" and helper start/finish rows over and over, its report cut off, the box "message coder"
// going to a comms inbox the session never reads). Against that session as the Mac reports it - Claude Code's own
// permission prompt open (no PowOS ask), its question the command it asked about - and a second one idle on a question:
// - the question whole at the top (the first thing under the head card), allow / deny / tell sent as keys and words to
//   the real tmux session on the Mac (agents.type host, session), never the role's inbox;
// - one state line in the head card (no "Idle" next to a waiting reason);
// - the activity in plain words: no "<", no "started a helper" / "a helper finished" rows (folded into the steps line);
// - the idle one: its last words whole as the question with the answer box naming its session; the last report of a
//   working one opens in full on a tap;
// - the page fills the screen (its foot at the screen's bottom).
// Imported with importShim; agentPageCheck() answers its fails.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const text = (el) => (el?.textContent ?? "").replace(/\s+/g, " ").trim();
const until = async (f, ms = 3000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (f()) return true;
  return false;
};

const REPORT =
  "The fair re-judge is done: every column now uses the photo's own camera and framing, and the AR whole-frame fix is still worse. " +
  "I checked the piano view at full size. The control looks like the photo (rug and wooden floor), while the AR fix smears that same patch into dark streaks.\n\n" +
  "Should I drop the AR fix and ship the control as the default, or keep tuning it for another night?";
const NOTE = '<task-notification>\n<task-id>b7</task-id>\n<status>completed</status>\n<summary>Agent "Make the full pass reproducible" completed</summary>\n</task-notification>';

/** The Mac's two sessions, their terminals, the waiting one's events (the screenshot's, an older daemon's raw hints). */
function fleet(now) {
  const row = (id, state, o) => ({ id, host: "mac", role: "coder", parent: null, state, title: "", step: "", cwd: "surfel-oom", pid: 0, subs: 0, unread: 0, report: "", work: "", started: now - 5 * 3_600_000, last: now - 2 * 3_600_000, rev: 1, ...o });
  const agents = [
    row("mac:S1", "needs_you", { title: "Work in surfel-oom", report: REPORT, question: "rm -rf /tmp/surfel-cache && python3 judge.py --fair --all", question_tool: "Bash" }),
    row("mac:S2", "idle", { title: "Fair re-judge", cwd: "judge", report: REPORT, last: now - 600_000 }),
  ];
  const sessions = [
    { name: "surfel", activity: now / 1000, attached: false, title: "✳ Work in surfel-oom", path: "/Users/u/pw/surfel-oom", command: "claude", host: "mac", windows: 1, agent: true },
    { name: "judge", activity: now / 1000, attached: false, title: "✳ Fair re-judge", path: "/Users/u/pw/judge", command: "claude", host: "mac", windows: 1, agent: true },
  ];
  // [kind, name, hint, n] per event, two minutes apart.
  const events = [
    ["sub_stop", "general-purpose"],
    ["prompt", "", "<task-notification>"],
    ["tool", "Read", "a.py"],
    ["stop"],
    ["notify", "idle_prompt", "Claude is waiting for your input"],
    ["sub_start", "general-purpose"],
    ["sub_stop", "general-purpose"],
    ["prompt", "task-notification", 'Agent "Make the full pass reproducible" completed'],
    ["tool", "Bash", "", 2],
    ["sub_start", "general-purpose", "Make the full pass reproducible"],
    ["tool", "Edit", "", 2],
    ["stop"],
    ["notify", "permission_prompt", "Claude needs your permission to use Bash"],
  ].map(([kind, name = "", hint = "", n = 1], i) => ({ id: i + 1, agent: "mac:S1", ts: now - (40 - i) * 120_000, kind, name, hint, ok: kind === "tool" ? true : null, n, ms: 0 }));
  return { agents, sessions, events };
}

/** The page holding [id]'s live view with fleet()'s data; agents.type / message calls land in [got]. */
async function show(id, got) {
  const { powos } = await importShim("./bridge.ts");
  const A = await importShim("./agents.ts");
  const T = await importShim("./ui/terms.tsx");
  window.__powosMockQuiet = true;
  const now = Date.now();
  const f = fleet(now);
  // The page's own subscription answers this fleet (the mock's own would replace it when it lands late).
  powos.agents.snapshot = async () => ({ full: true, agents: f.agents, tasks: [], messages: [], asks: [] });
  powos.agents.type = async (...a) => void got.push(["type", ...a]);
  powos.agents.message = async (...a) => void got.push(["message", ...a]);
  powos.agents.events = async (agent) => {
    if (agent) setTimeout(() => window.__mockEvents.emit("agents.delta", { eventsOf: agent, events: agent === "mac:S1" ? f.events : [] }));
  };
  powos.ai.sessions = async () => void (T.sessions.value = f.sessions);
  T.sessions.value = f.sessions;
  // The list first (its subscription takes the fleet), then the agent: as a tap on its row opens it.
  A.openAgents(null);
  await sleep(50);
  window.__mockEvents.emit("agents.delta", { full: true, agents: f.agents, tasks: [], messages: [], asks: [] });
  await until(() => A.agent(id));
  A.openAgents(id);
  await until(() => document.querySelector(".ag-screen .ag-liveview"));
  await sleep(300);
}

/** [rules]: [fail message, holds] pairs; the messages of those that don't hold. */
const failing = (rules) => rules.filter(([, ok]) => !ok).map(([msg]) => msg);

/** The waiting one's question and head card: whole, first, one state line, naming its session. */
function questionFails(page, pending) {
  const card = page.querySelector(".fl-live");
  const head = text(card);
  return failing([
    ["waiting: the question isn't right under the head card", card?.nextElementSibling === pending],
    [`waiting: the question isn't whole: "${text(pending)}"`, /rm -rf \/tmp\/surfel-cache && python3 judge\.py --fair --all/.test(text(pending))],
    [`waiting: the head card says Idle while it waits: "${head}"`, !/\bIdle\b/.test(head)],
    ["waiting: two state lines in the head card", (card?.querySelectorAll(".fl-need").length ?? 0) <= 1],
    [`waiting: the answer doesn't name its session: "${text(pending)}"`, /surfel on mac/.test(text(pending))],
  ]);
}

/** The waiting one's activity in plain words. */
function activityFails(page) {
  const act = text(page.querySelector(".ag-activity"));
  return failing([
    ["waiting: no activity", !!act],
    [`waiting: a raw tag in the activity: "${act.match(/<\S*/)?.[0]}"`, !/</.test(act)],
    ["waiting: helper start/finish rows in the activity", !/started a helper|a helper finished|helper done/.test(act)],
    ["waiting: an empty \"worked\" row (a helper's finish alone)", !/\d\d:\d\d worked( \d\d:\d\d|$)/.test(act)],
    [`waiting: the task notification isn't in plain words: "${act}"`, /background job reported/.test(act)],
    ["waiting: Claude Code's notification English in the activity", !/Claude is waiting|Claude needs/.test(act)],
  ]);
}

/** Deny with words at the waiting one's prompt: Escape then the words, into mac's "surfel" session, not an inbox. */
async function denyFails(pending, got) {
  const input = pending.querySelector("input");
  input.value = "use the cache dir under /mnt/nas instead";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await sleep(50);
  [...pending.querySelectorAll("button")].find((b) => /deny/.test(b.textContent))?.click();
  await sleep(50);
  const want = JSON.stringify(["type", "mac", "surfel", "use the cache dir under /mnt/nas instead", "Escape"]);
  return failing([
    [`waiting: deny + tell sent ${JSON.stringify(got)}, not ${want}`, JSON.stringify(got[0]) === want],
    ["waiting: something went to the comms inbox", !got.some((g) => g[0] === "message")],
  ]);
}

/** The page fills the screen: its foot at the bottom of the scroller. */
function fillFails(page) {
  const scroll = document.querySelector(".ag-screen .ag-scroll")?.getBoundingClientRect();
  const foot = page.querySelector(".ag-foot")?.getBoundingClientRect();
  const gap = scroll && foot ? scroll.bottom - foot.bottom : 0;
  return gap > 40 ? [`waiting: the page ends ${Math.round(gap)} px above the screen's bottom`] : [];
}

/** The waiting one (mac:S1): question first, one state line, plain activity, allow / deny into its session. */
async function waitingFails() {
  const got = [];
  await show("mac:S1", got);
  const page = document.querySelector(".ag-screen .ag-liveview");
  const pending = page?.querySelector(".ag-pending");
  if (!pending) return ["waiting: no pending question on the page"];
  return [...questionFails(page, pending), ...activityFails(page), ...fillFails(page), ...(await denyFails(pending, got))];
}

/** The idle one's page before it's answered: the question whole, no "Idle" beside it, the box naming its session. */
function idleLook(pending) {
  const head = text(document.querySelector(".ag-liveview .fl-live"));
  const box = pending.querySelector(".ag-say input")?.placeholder ?? "";
  return failing([
    ["idle: the question is cut off", /keep tuning it for another night\?/.test(text(pending))],
    [`idle: the head card says Idle beside its question: "${head}"`, !/\bIdle\b/.test(head)],
    [`idle: the box says "${box}", not the session`, /judge on mac/.test(box)],
    ["idle: the report shown twice (question and Last report)", !document.querySelector(".ag-liveview .ag-report")],
  ]);
}

/** The idle one (mac:S2): its last words whole as the question, answered into its own session. */
async function idleFails() {
  const got = [];
  await show("mac:S2", got);
  const pending = document.querySelector(".ag-liveview .ag-pending");
  if (!pending) return ["idle: its question isn't shown"];
  const fails = idleLook(pending);
  const input = pending.querySelector(".ag-say input");
  input.value = "drop the AR fix, ship the control";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await sleep(50);
  pending.querySelector(".ag-say").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await sleep(50);
  const want = JSON.stringify(["type", "mac", "judge", "drop the AR fix, ship the control", null]);
  if (JSON.stringify(got[0]?.map((x) => x ?? null)) !== want) fails.push(`idle: the answer sent ${JSON.stringify(got)}, not ${want}`);
  return fails;
}

/** A working one's last report: cut to a few lines, whole on a tap. */
async function reportFails() {
  const got = [];
  await show("mac:S1", got);
  const a = fleet(Date.now()).agents[0];
  window.__mockEvents.emit("agents.delta", { agents: [{ ...a, state: "working", question: "", question_tool: "", rev: 5, last: Date.now() }] });
  await until(() => document.querySelector(".ag-liveview .ag-report"));
  const r = document.querySelector(".ag-liveview .ag-report");
  if (!r) return [`report: a working session shows no last report ("${text(document.querySelector(".ag-liveview")).slice(0, 200)}")`];
  const body = r.querySelector(".ag-report-text");
  const shut = body.getBoundingClientRect().height;
  r.click();
  await sleep(100);
  const open = body.getBoundingClientRect().height;
  const fails = [];
  if (!(open > shut)) fails.push(`report: a tap didn't open it (${Math.round(shut)} -> ${Math.round(open)} px)`);
  if (body.scrollHeight > body.clientHeight + 1) fails.push("report: opened, still cut");
  r.click();
  return fails;
}

/** The page on the waiting / idle session for a shot (dev/shots.mjs agent-page-*). */
export const showAgent = (which) => show(which === "idle" ? "mac:S2" : "mac:S1", []);

export async function agentPageCheck() {
  const fails = [...(await reportFails()), ...(await idleFails()), ...(await waitingFails())];
  return fails;
}
