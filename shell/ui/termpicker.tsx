/**
 * The terminal picker (the web terminal's session picker, board native-terminals-rebuilt-on-powterm-s-code-fit-w): a
 * sheet of one host's tmux sessions - a tap opens one (session.tsx, view-only until taken over) - then "+ new" (a new
 * session there, `powos terms new`, opened with its keys: it's the user's own shell, no agent in it) and "Plain shell"
 * (that host's login shell, no tmux: `powos terms shell`). Opened from Agents & terminals (aimenu.tsx), for this host
 * or one host's line.
 */
import { signal } from "@preact/signals";
import { useState } from "preact/hooks";
import { powos } from "../bridge.ts";
import { openSession, openShell, takeOver } from "../state.ts";
import { localHost, SessionRow, sessionsOn, useSessions } from "./terms.tsx";

/** The picker's host while it shows ("" before `powos terms list` named this one: this host). */
export const termPicker = signal<string | null>(null);

export const openTermPicker = (host: string) => (termPicker.value = host);
const close = () => (termPicker.value = null);

/** Whether [host] is this one (its own tmux, `local` to the CLI). */
const isLocal = (host: string) => !host || host === localHost();

export function TermPicker() {
  const host = termPicker.value;
  useSessions(host != null);
  if (host == null) return null;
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
          {!list.length && <div class="muted term-picker-empty">no sessions yet</div>}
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
    </div>
  );
}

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
    void powos.ai.sessions();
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
