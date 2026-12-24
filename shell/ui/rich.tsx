/**
 * The conversation's rich parts (after SpaceTimeAI's console): what PowOS AI's chat (chat.tsx) and its page (powai.tsx)
 * draw beyond plain lines.
 *   Thread    the items, consecutive tool calls folded into one ToolRun
 *   ToolRun   a run of tool calls on one line - the running one's (or the newest's) title and how many; a tap lists
 *             them all, a tap on one opens what it was given (the command, the path) and what it returned
 *   Said      an assistant message: its prose (Markdown: md.ts), and the blocks the manager's comms tools put in it (manager.py
 *             _rich_block: a fence named for the block, one JSON line) - ```choices: the question with tappable options
 *             (a tap answers it: the next turn, in the user's words); ```present: a document (Markdown, or an HTML page)
 *             as a card with its beginning, a tap opens it full screen
 */
import { Fragment, render } from "preact";
import { useState } from "preact/hooks";
import { signal } from "@preact/signals";
import type { ChatItem } from "../types.ts";
import { Icon, type IconName } from "./icons.tsx";
import { askQueued, openAssistant, unqueue, waiting } from "./assistant.ts";
import { powos } from "../bridge.ts";
import { topBack } from "../state.ts";
import { openLink } from "../apps/native.ts";
import { md } from "./md.ts";
import { memo, sameProps } from "./memo.ts";

export type ToolItem = Extract<ChatItem, { kind: "tool" }>;

/** The tool's own name: an MCP tool's last part ("mcp__comms__send_message" -> "send_message"). */
const bare = (name: string) => name.split("__").at(-1) ?? name;

/** Calls the chat draws as something else (a choice card, a presentation): not listed as steps. */
export const shownElsewhere = (t: ToolItem) => /^(present|present_choices|present_try)$/.test(bare(t.name));

const ICON: Record<string, IconName> = {
  Bash: "console",
  Read: "eyeOutline",
  Edit: "pencilOutline",
  Write: "pencilOutline",
  NotebookEdit: "pencilOutline",
  Grep: "magnify",
  Glob: "magnify",
  WebFetch: "web",
  WebSearch: "web",
  Task: "robotOutline",
  Agent: "robotOutline",
};
/**
 * What a step is called when the call gave no title of its own (manager.py tool_title / powos-agentsd step_of: the
 * call's description, "Read rich.tsx"): a plain phrase, never a tool's internal name or an id (the user, 2026-10-31
 * 13:03: "SendMessage a06c1853… 2 steps"). Since 2026-12-14 ("instead of just ran a command it shows the title you give
 * it") the title comes first and the step opens to its input and output.
 */
const PLAIN: Record<string, string> = {
  Bash: "ran a command",
  Read: "read a file",
  Edit: "edited a file",
  Write: "wrote a file",
  NotebookEdit: "edited a file",
  Grep: "searched the code",
  Glob: "looked for files",
  WebFetch: "read a web page",
  WebSearch: "searched the web",
  Task: "asked an agent",
  Agent: "asked an agent",
  SendMessage: "messaged an agent",
  TaskStop: "stopped an agent",
  TodoWrite: "planned",
};
const PLAIN_MCP: [RegExp, string][] = [
  [/board|task|work|progress/, "checked the board"],
  [/mail|message|send|inbox/, "messaged an agent"],
  [/agent|spawn|session/, "checked the agents"],
  [/screen|shot|phone|device/, "looked at the phone"],
];
const iconOf = (t: ToolItem): IconName => ICON[t.name] ?? (t.name.startsWith("mcp__") ? "chip" : "cogOutline");
/** What a step line says: "read a file", "checked the board". */
export const toolLabel = (t: ToolItem) => PLAIN[t.name] ?? PLAIN_MCP.find(([re]) => re.test(bare(t.name).toLowerCase()))?.[1] ?? "worked on it";

function Status({ t }: { t: ToolItem }) {
  if (t.ok === null) return <span class="tl-spin" aria-label="running" />;
  if (!t.ok) return <Icon name="alertCircleOutline" class="tl-fail" />;
  return <Icon name={iconOf(t)} class="tl-icon" />;
}

/** A hint worth showing beside the plain phrase: not empty, not the tool's own name, not an id. */
const argOf = (t: ToolItem) => {
  const h = t.hint?.trim() ?? "";
  return h && h !== t.name && !/^(?:[0-9a-f]{7,}|[0-9a-f-]{20,})$/i.test(h) ? h : "";
};

/** A step's line: its title, else the plain phrase with what it touched beside it. */
function Label({ t }: { t: ToolItem }) {
  const title = t.title?.trim();
  if (title) return <span class="tl-title">{title}</span>;
  const arg = argOf(t);
  return (
    <>
      <span class="tl-verb">{toolLabel(t)}</span>
      {arg && <span class="tl-arg">{arg}</span>}
    </>
  );
}

/** What a step was given (a command as "$ cmd") and what it returned; a failure's output says so. */
function StepBody({ t, input, out }: { t: ToolItem; input: string; out: string }) {
  return (
    <div class="tl-body">
      {input && (
        <pre class="tl-in" aria-label="input">
          {bare(t.name) === "Bash" && <span class="tl-prompt">$ </span>}
          {input}
        </pre>
      )}
      {out && (
        <pre class={`tl-out ${t.ok === false ? "fail" : ""}`} aria-label={t.ok === false ? "error output" : "output"}>
          {out}
        </pre>
      )}
      {!out && t.ok === null && <span class="tl-wait">running…</span>}
    </div>
  );
}

/** A step's text parts and its classes, ready to draw. */
function stepParts(t: ToolItem) {
  const input = t.input?.trim() ?? "";
  const out = t.out?.trim() ?? "";
  const cls = ["tl-step", t.sub && "sub", t.ok === false && "failed"].filter(Boolean).join(" ");
  return { input, out, has: !!(input || out), cls };
}

function Step({ t }: { t: ToolItem }) {
  const { input, out, has, cls } = stepParts(t);
  // A failure shows what it said without a tap.
  const [open, setOpen] = useState(t.ok === false && !!out);
  const shown = open && has;
  return (
    <div class={cls}>
      <button type="button" class={has ? "tl-row has-out" : "tl-row"} onClick={() => setOpen(has && !open)} aria-expanded={has ? open : undefined}>
        <Status t={t} />
        <Label t={t} />
        {has && <span class={shown ? "tl-chev open" : "tl-chev"} aria-hidden="true" />}
      </button>
      {shown && <StepBody t={t} input={input} out={out} />}
    </div>
  );
}

/** A run of consecutive tool calls: one line (the running one, else the newest) and a count; a tap lists them all. */
export function ToolRun({ tools }: { tools: ToolItem[] }) {
  const [open, setOpen] = useState(false);
  const shown = tools.filter((t) => !shownElsewhere(t));
  if (!shown.length) return null;
  if (shown.length === 1 || open)
    return (
      <div class="tl">
        {shown.map((t, i) => (
          <Step key={i} t={t} />
        ))}
        {open && (
          <button type="button" class="tl-more" onClick={() => setOpen(false)}>
            fewer
          </button>
        )}
      </div>
    );
  const head = shown.find((t) => t.ok === null) ?? shown.at(-1)!;
  const failed = shown.filter((t) => t.ok === false).length;
  return (
    <div class="tl">
      <button type="button" class="tl-row" onClick={() => setOpen(true)} aria-expanded={false}>
        <Status t={head} />
        <Label t={head} />
        <span class="tl-count">
          {" · "}
          {failed ? `${failed} failed · ` : null}
          {shown.length} steps
        </span>
      </button>
    </div>
  );
}

type NoteItem = Extract<ChatItem, { kind: "note" }>;
type Entry = { tools: ToolItem[] } | { mails: NoteItem[] } | { item: Exclude<ChatItem, ToolItem> };

const isMail = (i: ChatItem): i is NoteItem => i.kind === "note" && !i.error && !!mailOf(i.text);
/**
 * The host's "didn't answer" after a turn that did act (tool steps, a block), or one a later reply answered anyway (the
 * old manager's exit-0 notes, before its fix): not an error the user should see. [answered]: an assistant message follows.
 */
const quietFail = (i: ChatItem, acted: boolean, answered: boolean) => (acted || answered) && i.kind === "note" && i.error && /didn't answer/.test(i.text);

/** [item] onto [out]: a tool call onto the run before it, an agent's mail onto the mail before it, else its own entry. */
function push(out: Entry[], item: ChatItem) {
  const last = out.at(-1);
  if (item.kind === "tool") return last && "tools" in last ? void last.tools.push(item) : void out.push({ tools: [item] });
  if (isMail(item)) return last && "mails" in last ? void last.mails.push(item) : void out.push({ mails: [item] });
  out.push({ item });
}

/** The items with each run of consecutive tool calls as one entry, each run of agents' mail as one. */
export function entries(items: ChatItem[]): Entry[] {
  const out: Entry[] = [];
  let acted = false;
  const lastReply = items.findLastIndex((i) => i.kind === "assistant");
  items.forEach((item, at) => {
    if (item.kind === "user") acted = false;
    else if (item.kind === "tool" || item.kind === "assistant") acted = true;
    if (!quietFail(item, acted, at < lastReply)) push(out, item);
  });
  return out;
}

/** Agents' messages to the user: one plain line ("2 updates from agents"); a tap opens them, another folds them. */
export function AgentUpdates({ n, children }: { n: number; children: preact.ComponentChildren }) {
  const [open, setOpen] = useState(false);
  return (
    <div class={`ai-updates ${open ? "open" : ""}`}>
      <button type="button" class="ai-updates-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        {n === 1 ? "1 update from an agent" : `${n} updates from agents`}
        <span class="mail-chev" aria-hidden="true" />
      </button>
      {open && <div class="ai-updates-list">{children}</div>}
    </div>
  );
}

/** For each entry, what the user said next (a question's answer), null while nothing yet: one pass from the end. */
const repliesAfter = (list: Entry[]): (string | null)[] => {
  const out: (string | null)[] = new Array(list.length);
  let next: string | null = null;
  for (let i = list.length - 1; i >= 0; i--) {
    out[i] = next;
    const e = list[i];
    if ("item" in e && e.item.kind === "user") next = e.item.text;
  }
  return out;
};

type Render = (item: Exclude<ChatItem, ToolItem>, reply: string | null) => preact.ComponentChild;
type EntryProps = { e: Entry; reply: string | null; render: Render };

/** The items of entry [e]: its tool run, its mail, or its one item. */
const itemsOf = (e: Entry): ChatItem[] => ("tools" in e ? e.tools : "mails" in e ? e.mails : [e.item]);

/**
 * Two entries alike: the same items, field by field. The thread's entries (and the chat's items) are rebuilt on every
 * message, equal to the last: compared by identity every entry re-rendered for each new one (render scan 10-31:
 * EntryView 254 renders, "e~", Item 136 needless).
 */
function sameEntry(a: Entry, b: Entry): boolean {
  if ("tools" in a !== "tools" in b || "mails" in a !== "mails" in b) return false;
  const x = itemsOf(a), y = itemsOf(b);
  return x.length === y.length && x.every((item, i) => item === y[i] || sameProps(item, y[i]));
}

const sameEntryProps = (a: EntryProps, b: EntryProps) => a.reply === b.reply && a.render === b.render && sameEntry(a.e, b.e);

/** One entry: a tool run's line, agents' mail as one line, or the item as [render] draws it. Re-rendered only when its
 * items, its reply or [render] change: [render] must be one function, not a new one each render (chat.tsx renderItem). */
const EntryView = memo(function EntryView({ e, reply, render }: EntryProps) {
  if ("tools" in e) return <ToolRun tools={e.tools} />;
  if ("mails" in e)
    return (
      <AgentUpdates n={e.mails.length}>
        {e.mails.map((m, j) => (
          <MailCard key={j} text={m.text} />
        ))}
      </AgentUpdates>
    );
  return <>{render(e.item, reply)}</>;
}, sameEntryProps);

/** The conversation: each item as [render] draws it (with what the user said next), tool runs folded. */
export function Thread({
  items,
  render,
}: {
  items: ChatItem[];
  render: (item: Exclude<ChatItem, ToolItem>, reply: string | null) => preact.ComponentChild;
}) {
  const list = entries(items);
  const replies = repliesAfter(list);
  return (
    <>
      {list.map((e, i) => (
        <EntryView key={i} e={e} reply={replies[i]} render={render} />
      ))}
    </>
  );
}

type Part = { text: string } | { block: string; body: string };

/** The fences that are blocks of their own (manager.py _rich_block); any other fence is code, part of the prose. */
const BLOCK = /^\s*```(choices|present|try)\s*$/;

/** Prose (Markdown, its code fences in it) and blocks, in order. A fence left open (a reply cut off) runs to the end. */
export function parts(text: string): Part[] {
  const out: Part[] = [];
  const lines = text.split("\n");
  let prose: string[] = [];
  const flush = () => {
    const t = prose.join("\n").trim();
    if (t) out.push({ text: t });
    prose = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const open = /^\s*```/.test(lines[i]);
    const end = open ? lines.findIndex((l, j) => j > i && /^\s*```\s*$/.test(l)) : -1;
    const stop = end < 0 ? lines.length : end;
    const m = lines[i].match(BLOCK);
    if (!m) {
      // A code fence goes to the prose whole: a "```present" line inside it is code.
      prose.push(...lines.slice(i, open ? stop + 1 : i + 1));
      if (open) i = stop;
      continue;
    }
    flush();
    out.push({ block: m[1], body: lines.slice(i + 1, stop).join("\n") });
    i = stop;
  }
  flush();
  return out;
}

const json = <T,>(body: string): T | null => {
  try {
    return JSON.parse(body) as T;
  } catch {
    return null;
  }
};

interface Choices {
  question: string;
  options: string[];
  multi?: boolean;
  other?: boolean;
}

/** "other…": the one compose field - the chat surface's pill - with the keyboard up. */
function answerOwnWords() {
  openAssistant();
  window.setTimeout(() => {
    // Home: the pill; over an app (assist mode): the panel's own field.
    document.querySelector<HTMLElement>(".bar textarea, .assist-ask input")?.focus();
    powos.keyboard.show();
  }, 60);
}

/** A question with options: a tap on one answers it (multi: tap several, then send). Once answered (the user's reply
 *  shows right under it) only the question stays. */
export function ChoiceCard({ c, reply }: { c: Choices; reply: string | null }) {
  const [picked, setPicked] = useState<string[]>([]);
  const tap = (o: string) => {
    if (!c.multi) return askQueued(o);
    setPicked(picked.includes(o) ? picked.filter((p) => p !== o) : c.options.filter((x) => x === o || picked.includes(x)));
  };
  return (
    <div class="choice">
      {c.question && <div class="msg assistant">{c.question}</div>}
      {reply === null && (
        <div class="choice-opts" role="group">
          {c.options.map((o) => (
            <button type="button" key={o} class={`choice-opt ${picked.includes(o) ? "on" : ""}`} aria-pressed={picked.includes(o)} onClick={() => tap(o)}>
              {o}
            </button>
          ))}
          {c.other !== false && (
            <button type="button" class="choice-opt other" onClick={answerOwnWords}>
              other…
            </button>
          )}
          {c.multi && picked.length > 0 && (
            <button type="button" class="choice-opt on" onClick={() => askQueued(picked.join(", "))}>
              send
            </button>
          )}
        </div>
      )}
    </div>
  );
}

interface Presented {
  title: string;
  format: "md" | "html";
  body: string;
}

/** A tap on a Markdown link: opened outside (the page itself never navigates). */
export function onLink(e: MouseEvent) {
  const a = (e.target as Element).closest?.("a[data-link]") as HTMLAnchorElement | null;
  if (!a) return;
  e.preventDefault();
  e.stopPropagation();
  openLink(a.href);
}

/** The theme's colours as values (a sandboxed page can't read the shell's tokens). */
function themeCss() {
  const css = getComputedStyle(document.documentElement);
  const fg = css.getPropertyValue("--color-foreground").trim();
  const accent = css.getPropertyValue("--color-accent").trim();
  // No color-scheme: one unlike the page's makes the frame paint an opaque canvas instead of showing the glass.
  return `html{background:transparent;color:${fg};font:14px/1.45 system-ui,sans-serif}body{margin:12px}a{color:${accent}}img{max-width:100%}`;
}

/**
 * An HTML page as the sandbox shows it: no scripts (the frame's sandbox - the app's JavaScript bridge reaches every
 * frame, so a script there could drive the shell), no network but images (its CSP), the theme's text colour under its
 * own styles. [still]: its animations off (a card in the chat never draws by itself).
 */
function sandboxed(html: string, still: boolean) {
  const head = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src https: data:; style-src 'unsafe-inline'; font-src data:"><meta name="viewport" content="width=device-width"><style>${themeCss()}${still ? "*{animation:none!important;transition:none!important}html{overflow:hidden}" : ""}</style>`;
  return /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (m) => m + head) : `<!doctype html><html><head>${head}</head><body>${html}</body></html>`;
}

function Doc({ p, peek }: { p: Presented; peek: boolean }) {
  if (p.format === "html")
    return <iframe class="present-frame" sandbox="" referrerpolicy="no-referrer" title={p.title} srcdoc={sandboxed(p.body, peek)} tabIndex={peek ? -1 : 0} />;
  return <div class="md present-md" onClick={onLink} dangerouslySetInnerHTML={{ __html: md(p.body) }} />;
}

/** The document full screen, over everything (Back or × closes it): drawn into the page's body, out of the chat. */
/** [title] and [body] full screen, over everything (Back or x closes it): drawn into the page's body, out of the chat. */
export function openFull(title: string, body: preact.ComponentChild) {
  const host = document.createElement("div");
  document.body.append(host);
  const close = () => {
    if (topBack.peek() === close) topBack.value = null;
    render(null, host);
    host.remove();
  };
  topBack.value = close;
  render(
    <div class="present-full tile sheet" role="dialog" aria-label={title}>
      <div class="present-head">
        <span class="present-title">{title}</span>
        <button type="button" class="present-close" aria-label="close" onClick={close}>
          <Icon name="close" />
        </button>
      </div>
      <div class="present-body">{body}</div>
    </div>,
    host,
  );
}

const openPresented = (p: Presented) => openFull(p.title, <Doc p={untitled(p)} peek={false} />);

/** A Markdown document without its own first "# heading" when that is its title (the card and the sheet name it once). */
export function untitled(p: Presented): Presented {
  if (p.format === "html") return p;
  const m = p.body.match(/^\s*#\s+(.+)\n+/);
  return m && m[1].trim().toLowerCase() === p.title.trim().toLowerCase() ? { ...p, body: p.body.slice(m[0].length) } : p;
}

/** A Markdown document's peek: its lead (the text before its first heading, plain) and its section names. */
export function peekOf(body: string): { lead: string; sections: string[] } {
  const lines = body.split("\n");
  const at = lines.findIndex((l) => /^#{1,6}\s/.test(l));
  const lead = (at < 0 ? lines : lines.slice(0, at)).join(" ").replace(/[*_`]/g, "").replace(/\s+/g, " ").trim();
  const sections = lines.filter((l) => /^#{1,3}\s/.test(l)).map((l) => l.replace(/^#+\s+/, "").trim());
  return { lead, sections };
}

/**
 * A presented document in the chat (design QA 11-02: one title, never a fade cut mid-line): its title once, its lead in
 * whole lines (at most three, an ellipsis), then its sections and "open" - a tap opens it full screen. An HTML page
 * keeps its still preview over the same foot.
 */
export function PresentCard({ p }: { p: Presented }) {
  const open = () => openPresented(p);
  const doc = untitled(p);
  const peek = doc.format === "html" ? null : peekOf(doc.body);
  return (
    <div class="present" role="button" tabIndex={0} onClick={open} onKeyDown={(e) => e.key === "Enter" && open()}>
      <div class="present-head">
        <span class="present-title">{p.title}</span>
      </div>
      {peek ? (
        peek.lead && <div class="present-lead">{peek.lead}</div>
      ) : (
        <div class="present-peek" aria-hidden="true">
          <Doc p={doc} peek={true} />
        </div>
      )}
      <div class="present-foot">
        <span class="present-sections">{peek?.sections.join(" · ") ?? ""}</span>
        <span class="present-open">
          open
          <Icon name="openInNew" />
        </span>
      </div>
    </div>
  );
}

/**
 * Blocks drawn by a module of their own, by fence name (trycard.tsx: ```try): it registers here on import, as this
 * module can't import it (it imports this one). A renderer's null: the block shows as code.
 */
export const blocks: Record<string, (body: string, reply: string | null) => preact.ComponentChild> = {};

/** An assistant message: its prose as Markdown in a bubble, its blocks as what they are. */
export function Said({ text, reply }: { text: string; reply: string | null }) {
  return (
    <>
      {parts(text).map((p, i) => {
        if ("text" in p) return <div key={i} class="msg assistant md" onClick={onLink} dangerouslySetInnerHTML={{ __html: md(p.text) }} />;
        if (p.block === "choices") {
          const c = json<Choices>(p.body);
          if (c && Array.isArray(c.options)) return <ChoiceCard key={i} c={c} reply={reply} />;
        }
        if (p.block === "present") {
          const d = json<Presented>(p.body);
          if (d && typeof d.body === "string") return <PresentCard key={i} p={d} />;
        }
        const own = blocks[p.block]?.(p.body, reply);
        if (own) return <Fragment key={i}>{own}</Fragment>;
        // A block that can't be read: shown as what it is.
        return <div key={i} class="msg assistant md" dangerouslySetInnerHTML={{ __html: md("```\n" + p.body + "\n```") }} />;
      })}
    </>
  );
}

/** The question, not the screen text the side button sends along with it (assist.tsx). */
const asked = (text: string) => text.split("\n\n[What's on my screen right now")[0];

/**
 * What the user sent while a turn was under way, oldest first: their words at once, right-aligned with no bubble yet,
 * marked "queued", each with a x that takes it back. Its turn starting, it becomes a normal bubble (the chat's own).
 */
export function Queued() {
  const q = waiting.value;
  if (!q.length) return null;
  return (
    <>
      {q.map((w) => (
        <div key={w.id} class="msg user queued">
          <span class="queued-text">{asked(w.text)}</span>
          <SentImages text={w.text} />
          <span class="queued-mark">
            queued
            <button type="button" class="queued-x" aria-label="don't send" onClick={() => unqueue(w.id)}>
              <Icon name="close" />
            </button>
          </span>
        </div>
      ))}
    </>
  );
}

/**
 * The images a message sent (the side button's screen and circled part, live frames, shares): their paths are in its
 * stored text, so the history keeps them. The circled part alone when there is one (it's what the user meant).
 */
const SENT = /\/run\/powos-app\/powos-ai-shared\/([A-Za-z0-9._-]+\.(?:png|jpg))\b/g;
export function sentImages(text: string): string[] {
  const circled = text.match(/the part of the screen I circled: \/run\/powos-app\/powos-ai-shared\/([A-Za-z0-9._-]+\.(?:png|jpg))/);
  if (circled) return [circled[1]];
  return [...new Set([...text.matchAll(SENT)].map((m) => m[1]))].filter((n) => !n.includes(".."));
}

/**
 * The host serves /_shared/ (an image of it loaded): only then does a missing one mean "cleaned up" - an older app
 * has no such route, and there the thumbnails simply don't show.
 */
const sharedServed = signal(false);

/** One sent image: a thumbnail (a tap: full screen), or a quiet "no longer available" once it's been cleaned up. */
function Sent({ name }: { name: string }) {
  const [gone, setGone] = useState(false);
  const url = `/_shared/${encodeURIComponent(name)}`;
  if (gone) return sharedServed.value ? <span class="sent-gone">image no longer available</span> : null;
  return (
    <button type="button" class="sent-img" onClick={() => openFull("what you sent", <img class="ai-img-full" src={url} alt="" />)}>
      <img src={url} alt="what you sent" loading="lazy" onLoad={() => (sharedServed.value = true)} onError={() => setGone(true)} />
    </button>
  );
}

/** The images [text] sent, as thumbnails (nothing when it sent none). */
export function SentImages({ text }: { text: string }) {
  const names = sentImages(text);
  if (!names.length) return null;
  return (
    <span class="sent-imgs">
      {names.map((n) => (
        <Sent key={n} name={n} />
      ))}
    </span>
  );
}

/** A design-qa review image as the page can load it (ShellHost /_qa/: a bare name of that folder), else null. */
export const qaUrl = (path: string) =>
  /^\/home\/powos\/design-qa\/[A-Za-z0-9._-]+\.(png|jpg)$/.test(path) && !path.includes("..") ? `/_qa/${encodeURIComponent(path.split("/").pop()!)}` : null;

/**
 * A review image as the page can load it: design-qa's (/_qa/) or one PowOS AI was sent (powos-ai-shared, /_shared/:
 * the side button's screen, a "still broken" screenshot), else null.
 */
export function imageUrl(path: string): string | null {
  const shared = path.match(/\/powos-ai-shared\/([A-Za-z0-9._-]+\.(?:png|jpg))$/);
  return qaUrl(path) ?? (shared && !shared[1].includes("..") ? `/_shared/${encodeURIComponent(shared[1])}` : null);
}

/** "mail from coder: …" (PowosAiChat's line for an agent's message): who sent it and what it says. */
export function mailOf(text: string): { from: string; body: string } | null {
  const m = text.match(/^mail from ([^:]{1,40}): ([\s\S]*)$/);
  if (!m) return null;
  // The agent often starts with its own name again ("coder: ack - ...").
  return { from: m[1], body: m[2].replace(new RegExp(`^${m[1].replace(/[^\w-]/g, "")}:\s*`), "").trim() };
}

/** Commit hashes and agent ids ("611b9f8a", "(ae943ed)") out of what a person reads. */
const unhashed = (t: string) => t.replace(/\s*\((?:[0-9a-f]{7,40}(?:[,\s/]+)?)+\)/g, "").replace(/\b[0-9a-f]{7,40}\b/g, "").replace(/[ \t]{2,}/g, " ");

/**
 * Its first sentence, plain: what the mail is about - asides in brackets, review image paths and a status lead word
 * ("SHIPPED:") out, the first letter capital; one line, so the card folds to who + this.
 */
const firstSentence = (body: string) => {
  const t = unhashed(body)
    .replace(/\s+/g, " ")
    .replace(/,?\s*(review\s+)?\/home\/powos\/design-qa\/[A-Za-z0-9._-]+\.(png|jpg)/g, "")
    .replace(/\s*\([^()]{0,120}\)/g, "")
    .replace(/^(ack|fyi|note)\s*[-:]\s*/i, "")
    .replace(/^(SHIPPED|IN PROGRESS|BLOCKED|DONE|NEXT|WAITING ON YOU|WAITING)\b:?\s*(-\s*)?/, "")
    .replace(/\s+([.,;:!?])/g, "$1")
    .trim();
  const m = t.match(/^(.{12,160}?[.!?])(\s|$)/);
  const one = (m ? m[1] : t.length > 140 ? `${t.slice(0, 140).trimEnd()}…` : t).replace(/[:;,]$/, "");
  return one.charAt(0).toUpperCase() + one.slice(1);
};

/** The body as Markdown: "SHIPPED:" / "IN PROGRESS" / "X:" lead lines as quiet headers, " - " runs as a list. */
function mailMd(body: string) {
  return unhashed(body)
    // Review images show as thumbnails under it: their paths aren't words to read.
    .replace(/,?\s*(review\s+)?\/home\/powos\/design-qa\/[A-Za-z0-9._-]+\.(png|jpg)/g, "")
    // Status words anywhere ("... tweaks IN PROGRESS: - ...") start a section.
    .replace(/\s*\b(SHIPPED|IN PROGRESS|BLOCKED|DONE|NEXT|WAITING ON YOU|WAITING)\b:?\s*/g, "\n\n##### $1\n")
    .replace(/\s+-\s+(?=[A-Za-z(])/g, "\n- ")
    .split("\n")
    .map((l) => (/^\s*([A-Z][A-Z /]{2,30}|[A-Z][\w -]{1,24}):\s*$/.test(l) ? `##### ${l.trim().replace(/:$/, "")}` : l.replace(/^\s*([A-Z][A-Z /]{3,30}):\s+/, "##### $1\n")))
    .join("\n");
}

/**
 * An agent's message in the chat: folded, one line - who and the gist, a chevron; a tap opens it (Markdown, its
 * images), another folds it again.
 */
export function MailCard({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const mail = mailOf(text)!;
  const images = [...mail.body.matchAll(/\/home\/powos\/design-qa\/[A-Za-z0-9._-]+\.(?:png|jpg)/g)].map((m) => m[0]);
  return (
    <div class={`mail ${open ? "open" : ""}`}>
      <button type="button" class="mail-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span class="ai-dot on" />
        <span class="mail-from">{mail.from}</span>
        {!open && <span class="mail-sum">{firstSentence(mail.body)}</span>}
        <span class="mail-chev" aria-hidden="true" />
      </button>
      {open && (
        <>
          <div class="md mail-body" onClick={onLink} dangerouslySetInnerHTML={{ __html: md(mailMd(mail.body)) }} />
          {images.length > 0 && (
            <div class="ai-imgs">
              {images.map((p) => {
                const url = qaUrl(p)!;
                return (
                  <button key={p} type="button" class="ai-img" onClick={() => openFull(p.split("/").pop()!, <img class="ai-img-full" src={url} alt="" />)}>
                    <img src={url} alt="" loading="lazy" />
                  </button>
                );
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** A perf trace's summary (fpsmeter.tsx summarise), the parts the card shows. */
interface PerfSum {
  mode?: string;
  durationMs?: number;
  frames?: number;
  jank?: number;
  fps?: { p50?: number; p5?: number; min?: number };
  worstFrames?: { at: number; ms: number }[];
}

/**
 * The FPS meter's recording as sent (fpsmeter.tsx saveAndSend: "Perf trace (...). Full data: <path>" and a ```json
 * summary): its file's path and the summary, else null.
 */
export function perfOf(text: string): { path: string | null; sum: PerfSum } | null {
  if (!text.startsWith("Perf trace (")) return null;
  const j = text.match(/```json\n([\s\S]*?)\n```/);
  if (!j) return null;
  try {
    const sum = JSON.parse(j[1]) as PerfSum;
    return { path: text.match(/Full data: (\S+)/)?.[1] ?? null, sum };
  } catch {
    return null;
  }
}

const n1 = (x: number | undefined) => (x == null ? "?" : String(Math.round(x)));

/**
 * A perf trace the user recorded (the FPS meter's tap): a compact card, not the JSON - fps p50 / p5, the worst frame,
 * how long and in which mode, and the full file's name; a tap opens the whole summary.
 */
export function PerfCard({ text }: { text: string }) {
  const p = perfOf(text)!;
  const { sum } = p;
  const worst = sum.worstFrames?.[0];
  const file = p.path?.split("/").pop() ?? null;
  const secs = sum.durationMs != null ? `${(sum.durationMs / 1000).toFixed(1)} s` : "";
  const open = () =>
    openFull(file ?? "Perf trace", (
      <div class="perf-full">
        {p.path && <div class="perf-path">{p.path}</div>}
        <pre class="perf-json">{JSON.stringify(sum, null, 2)}</pre>
      </div>
    ));
  return (
    <button type="button" class="msg user perf" onClick={open} aria-label="perf trace, tap for the summary">
      <span class="perf-head">
        <span class="perf-title">Perf trace</span>
        <span class="perf-sub">{[sum.mode, secs].filter(Boolean).join(" · ")}</span>
      </span>
      <span class="perf-nums">
        <span class="perf-num">
          <b>{n1(sum.fps?.p50)}</b> fps p50
        </span>
        <span class="perf-num">
          <b>{n1(sum.fps?.p5)}</b> p5
        </span>
        {worst && (
          <span class="perf-num">
            <b>{n1(worst.ms)}</b> ms worst
          </span>
        )}
        {sum.jank != null && (
          <span class="perf-num">
            <b>{sum.jank}</b> janky
          </span>
        )}
      </span>
      <span class="perf-file">{file ?? "full data not saved"}</span>
    </button>
  );
}
