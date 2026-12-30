/**
 * The terminal picker (the web terminal's session picker, board native-terminals-rebuilt-on-powterm-s-code-fit-w): a
 * sheet of one host's tmux sessions - a tap opens one (session.tsx, view-only until taken over) - then "+ new" (a new
 * session there, `powos terms new`, opened with its keys: it's the user's own shell, no agent in it) and "Plain shell"
 * (that host's login shell, no tmux: `powos terms shell`). Opened from Agents & terminals (aimenu.tsx), for this host
 * or one host's line.
 *
 * On the desktop this file is also the way IN to a terminal and the way BETWEEN terminals. The phone reaches them
 * through PowOS AI's menu; a desktop expects a key (Ctrl+Alt+T) and a row of tabs. Both drive the same two signals
 * the phone's rows drive - [termPicker] and state.ts sessionView - so there is no second picker, no second terminal
 * and no desktop edition of either: a tab switch is the one SessionScreen showing another session, and the terminal
 * it leaves keeps its pty and its scrollback (terminal.tsx keys those by id).
 */
import { effect, signal } from "@preact/signals";
import { useState } from "preact/hooks";
import { powos } from "../bridge.ts";
import { closeSession, openSession, openShell, sessionView, takeOver } from "../state.ts";
import { closeTerminal } from "./terminal.tsx";
import { localHost, SessionRow, sessionsGap, sessionsOn, useSessions } from "./terms.tsx";

/** The picker's host while it shows ("" before `powos terms list` named this one: this host). */
export const termPicker = signal<string | null>(null);

export const openTermPicker = (host: string) => (termPicker.value = host);
const close = () => (termPicker.value = null);

/** This is the desktop's shell (ui/desktop.tsx renders the same Home): the tabs and the keys below are its own. */
const desktop = () => document.documentElement.dataset.mode === "desktop";

/** Whether [host] is this one (its own tmux, `local` to the CLI). */
const isLocal = (host: string) => !host || host === localHost();

export function TermPicker() {
  const host = termPicker.value;
  useSessions(host != null);
  // The tabs are mounted beside the sheet, not inside it: they show while a terminal is open, the sheet while it is
  // being picked. Home mounts this component on both hosts (ui/home.tsx), so neither needs a mount point of its own.
  if (host == null) return <TermTabs />;
  const stop = (e: Event) => e.stopPropagation();
  const list = sessionsOn(host || localHost());
  return (
    <div class="wsheet-scrim term-picker-scrim" onClick={close} onPointerDown={stop} onTouchStart={stop}>
      <div class="term-picker tile sheet pop" role="dialog" aria-label="Terminals" onClick={stop}>
        <div class="sheet-head">
          <span class="muted">terminals · {host || "this device"}</span>
          <button type="button" class="sheet-done" onClick={close}>
            close
          </button>
        </div>
        {/* A session's row opens it (terms.tsx openTerm); the picker goes with the tap. */}
        <div class="term-picker-list" onClickCapture={() => queueMicrotask(close)}>
          {list.map((s) => (
            <SessionRow key={s.name} s={s} />
          ))}
          {!list.length && !sessionsGap.value && <div class="muted term-picker-empty">no sessions yet</div>}
          {!!sessionsGap.value && <div class="term-picker-note">this host cannot list sessions yet · {sessionsGap.value}</div>}
        </div>
        <NewRow host={host} />
        <button type="button" class="ai-session tile term-picker-plain" onClick={() => (close(), openShell(isLocal(host) ? localHost() || "local" : host, isLocal(host)))}>
          <span class="ai-dot" />
          <span class="ai-session-main">
            <span class="ai-session-task">Plain shell</span>
            <span class="ai-session-meta muted">no tmux: gone when you close it</span>
          </span>
        </button>
      </div>
      <TermTabs />
    </div>
  );
}

// --- the desktop's tabs and keys --------------------------------------------------------------------------------

/** A terminal open in this page: what it takes to show it again, and what its pty is called. */
export interface TermTab {
  name: string;
  host?: string;
  local?: boolean;
  agent?: boolean;
  plain?: boolean;
  task?: string;
}

/** The terminals open on the desktop, oldest first: the strip over the session screen. */
export const termTabs = signal<TermTab[]>([]);

/**
 * A tab's terminal id.
 * HACK: session.tsx builds this same string and does not export it; the two must stay equal or a tab would close
 * another terminal's pty. The handoff asks for session.tsx to export it (`sessionTermId`) and for this to use it.
 */
const tabId = (t: TermTab) => `at-work:${t.host ?? "local"}:${t.plain ? "#shell" : t.name}`;

/** The session open, as a tab (it is the same shape); null while none is. */
const openTab = () => sessionView.value;
/** A tab's name: the tmux session's, or which host's plain shell it is. */
const tabName = (t: TermTab) => (!t.plain ? t.name : t.local || !t.host ? "shell" : `shell · ${t.host}`);

// A session opened on the desktop is a tab from then on; one closing takes its tab with it (its pty ends with the
// screen, session.tsx closeTerminal). The phone never has more than one and never shows the strip.
effect(() => {
  const s = sessionView.value;
  if (!desktop() || !s) return;
  const tabs = termTabs.peek();
  if (s.closing) return void (termTabs.value = tabs.filter((t) => tabId(t) !== tabId(s)));
  if (!tabs.some((t) => tabId(t) === tabId(s)))
    termTabs.value = [...tabs, { name: s.name, host: s.host, local: s.local, agent: s.agent, plain: s.plain, task: s.task }];
});

/** Shows [t] again: the same session, so the same terminal id - its pty and scrollback are still the ones it had. */
const showTab = (t: TermTab) =>
  t.plain ? openShell(t.host ?? "local", t.local ?? true) : openSession(t.name, null, t.task, { host: t.host, local: t.local, agent: t.agent });

/** Closes [t]: the tab goes, its pty with it; the screen moves to the tab beside it, or closes with the last one. */
function closeTab(t: TermTab) {
  const rest = termTabs.peek().filter((x) => tabId(x) !== tabId(t));
  const open = openTab();
  termTabs.value = rest;
  if (!open || tabId(open) !== tabId(t)) return closeTerminal(tabId(t));
  const next = rest[rest.length - 1];
  if (!next) return closeSession();
  showTab(next);
  // After the screen has the next tab's terminal: the old view unmounts first, so its xterm is not disposed under it.
  setTimeout(() => closeTerminal(tabId(t)));
}

/** The terminals open, as tabs over the session screen (desktop only; the picker's "+" opens another). */
export function TermTabs() {
  const open = openTab();
  const tabs = termTabs.value;
  if (!desktop() || !open || !tabs.length) return null;
  return (
    <div class="term-tabs" role="tablist" aria-label="Terminals">
      {tabs.map((t) => {
        const on = tabId(t) === tabId(open);
        return (
          <span class={`term-tab tile ${on ? "on" : ""}`} key={tabId(t)}>
            <button type="button" role="tab" aria-selected={on} class="term-tab-name" onClick={() => showTab(t)}>
              {tabName(t)}
            </button>
            <button type="button" class="term-tab-close" aria-label={`close ${tabName(t)}`} onClick={() => closeTab(t)}>
              ×
            </button>
          </span>
        );
      })}
      <button type="button" class="term-tab-new" aria-label="New terminal" onClick={() => openTermPicker(localHost())}>
        +
      </button>
    </div>
  );
}

const pickHere = () => openTermPicker(localHost());
/** The tab [step] along from the open one, wrapping. */
const stepTab = (step: number) => {
  const tabs = termTabs.peek();
  const open = sessionView.peek();
  const at = open ? tabs.findIndex((t) => tabId(t) === tabId(open)) : -1;
  if (at >= 0 && tabs.length > 1) showTab(tabs[(at + step + tabs.length) % tabs.length]);
};
const nthTab = (n: number) => termTabs.peek()[n] && showTab(termTabs.peek()[n]);

/** Keys that open the picker from anywhere on the desktop. */
const ANY_KEYS: Record<string, () => void> = { "ctrl+alt+t": pickHere, "ctrl+shift+t": pickHere };
/** Keys that only mean something while a terminal is open. */
const TAB_KEYS: Record<string, () => void> = {
  "ctrl+tab": () => stepTab(1),
  "ctrl+shift+tab": () => stepTab(-1),
  "ctrl+pagedown": () => stepTab(1),
  "ctrl+pageup": () => stepTab(-1),
  "ctrl+shift+w": () => void (sessionView.peek() && closeTab(sessionView.peek()!)),
};
const chord = (e: KeyboardEvent) => `${e.ctrlKey ? "ctrl+" : ""}${e.altKey ? "alt+" : ""}${e.shiftKey ? "shift+" : ""}${e.key.toLowerCase()}`;

/**
 * Ctrl+Alt+T is the terminal key a Linux desktop arrives with (Plasma's own, in KGlobalAccel - in POWOS_DESKTOP_MODE
 * its panels are off and this page is the desktop, so the key is the shell's to answer); Ctrl+Shift+T opens the
 * picker too, Ctrl+Tab and Alt+1..9 pick a tab, Ctrl+Shift+W closes one. Taken in the capture phase, before a
 * focused xterm's textarea sees them.
 */
const nthKey = (e: KeyboardEvent) => (e.altKey && !e.ctrlKey && !e.shiftKey && /^[1-9]$/.test(e.key) ? () => nthTab(Number(e.key) - 1) : undefined);

function deskTermKey(e: KeyboardEvent) {
  // The mode is asked for here, not when this module loads: app.tsx sets data-mode in its own body, which runs after
  // every module it imports (the listener was armed on a page that did not say "desktop" yet, and never fired).
  if (!desktop()) return;
  const open = sessionView.peek() != null;
  const run = ANY_KEYS[chord(e)] ?? (open ? (TAB_KEYS[chord(e)] ?? nthKey(e)) : undefined);
  if (!run) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  run();
}
addEventListener("keydown", deskTermKey, true);

/** "+ new": "starting a session…" at once while the host makes it, then the session with its keys; or why not. */
function NewRow({ host }: { host: string }) {
  const [making, setMaking] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const make = async () => {
    if (making) return;
    setMaking(true);
    setNote(null);
    const local = isLocal(host);
    const name = await powos.ai.newSession?.(local ? "local" : host).catch(() => null);
    setMaking(false);
    if (!name) return setNote(`couldn't start a session on ${host || "this device"}`);
    void powos.ai.sessions().catch(() => {});
    close();
    openSession(name, null, undefined, { host: local ? localHost() || undefined : host, local, agent: false });
    takeOver();
  };
  return (
    <>
      <button type="button" class="ai-session tile term-picker-new" disabled={making || !powos.ai.newSession} onClick={make}>
        <span class="ai-dot" />
        <span class="ai-session-main">
          <span class="ai-session-task">{making ? "starting a session…" : "+ new"}</span>
          <span class="ai-session-meta muted">a tmux session that stays when you close it</span>
        </span>
      </button>
      {note && <div class="term-picker-note">{note}</div>}
    </>
  );
}
