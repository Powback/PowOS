/**
 * The launcher search's personal sources: the phone's contacts and files (SearchSources.kt, through powos.search), quick
 * math inline (searchmath.ts) and "Search the web for …". search.ts registers the providers ([personalProviders]); the
 * pure parts are here so they stay free of the launcher's state.
 *
 * Contacts and files need READ_CONTACTS / READ_MEDIA_*: asked the PowOS way - explicitly, once, from an "Allow" row
 * under the results (never a dialog popping up while typing). Until it's tapped, and after a "no", those sources are
 * empty and show no placeholder.
 */
import { signal } from "@preact/signals";
import { powos } from "./bridge.ts";
import { openLink } from "./apps/native.ts";
import { answer } from "./searchmath.ts";
import type { SearchContact, SearchFile, SearchSourceState } from "./types.ts";
import type { SearchGroup, SearchProvider, SearchResult } from "./search.ts";

export const CONTACTS: SearchGroup = { id: "contacts", label: "Contacts" };
export const FILES: SearchGroup = { id: "files", label: "Files" };
const ALLOW: SearchGroup = { id: "search-allow", label: "Contacts and files" };

/** Bumped when what the sources may read changed ("search.permission"): the open search runs again. */
export const sourcesRevision = signal(0);
let state: SearchSourceState | null = null;
let stateAt = 0;
async function sourceState() {
  if (!powos.search) return null;
  if (!state || Date.now() - stateAt > 30_000) {
    state = await powos.search.state().catch(() => null);
    stateAt = Date.now();
  }
  return state;
}
powos.on("search.permission", () => { state = null; void sourceState().then(() => sourcesRevision.value++); });
// Known before the first search, so its placeholders can show from the first key.
queueMicrotask(() => void sourceState().then(() => sourcesRevision.value++));

/** "2 days ago", "3 Nov" - when a file was last changed. */
function when(ms: number) {
  const days = Math.floor((Date.now() - ms) / 86_400_000);
  if (days < 1) return "Today";
  if (days === 1) return "Yesterday";
  if (days < 7) return `${days} days ago`;
  return new Date(ms).toLocaleDateString(undefined, { day: "numeric", month: "short", year: days > 300 ? "numeric" : undefined });
}

function contactResult(c: SearchContact, text: string): SearchResult {
  return {
    id: `contact:${c.id}`, label: c.name, source: "Contacts", group: CONTACTS, detail: c.number,
    // Matched by the phone (a nickname, an email): kept whatever the launcher's own word match thinks.
    keywords: `${c.number ?? ""} contact person people ${text}`,
    open: () => void powos.search?.open("contact", c.id),
    action: c.number ? { label: "Call", run: () => void powos.search?.open("call", c.id) } : undefined,
  };
}

function fileResult(f: SearchFile, text: string): SearchResult {
  return {
    id: `file:${f.id}`, label: f.name, source: "Files", group: FILES, detail: [f.folder, when(f.modified)].filter(Boolean).join(" · "),
    keywords: `file document ${f.folder} ${text}`,
    open: () => void powos.search?.open("file", f.id),
  };
}

/** The providers for search.ts's registry: contacts, files, and the "Allow" row while that's still to ask. */
export function personalProviders(): SearchProvider[] {
  return [
    {
      id: "contacts",
      placeholder: () => (state?.contacts ? CONTACTS : null),
      async search(text, abort) {
        const s = await sourceState();
        if (!s?.contacts || abort.aborted) return [];
        const found = await powos.search!.contacts(text).catch(() => []);
        return found.map((c) => contactResult(c, text));
      },
    },
    {
      id: "files",
      placeholder: () => (state?.files ? FILES : null),
      async search(text, abort) {
        const s = await sourceState();
        if (!s?.files || abort.aborted) return [];
        const found = await powos.search!.files(text).catch(() => []);
        return found.map((f) => fileResult(f, text));
      },
    },
    {
      id: "search-allow",
      async search(text) {
        const s = await sourceState();
        if (!s?.ask) return [];
        return [{
          id: "search-allow", label: "Allow contacts and files in search", source: "PowOS", group: ALLOW, hint: true,
          detail: "Find people and files as you type. Asked once.", keywords: text,
          open: () => {
            void powos.search?.ask().then(() => { state = null; return sourceState(); }).then(() => sourcesRevision.value++);
          },
        }];
      },
    },
  ];
}

/**
 * Puts [text] on the clipboard, the host's way. The browser's own two ways are both out here: document.execCommand
 * ("copy") answers false in powos-shell's QtWebEngine (JavascriptCanAccessClipboard is off), and
 * navigator.clipboard.writeText NEVER SETTLES there - measured on the offscreen instance, the promise just hangs - so
 * awaiting it would wedge whatever called this. The host call is the only path, and a host without one does nothing
 * rather than hang (powos-shell grew clipboard.read/write for exactly this row).
 */
export function copyValue(text: string) {
  void powos.clipboard.write(text).catch(() => undefined);
}

/** The inline answer to [q] (math, a conversion): a result whose tap copies the value. Null: not math. */
export function mathResult(q: string): SearchResult | null {
  const a = q ? answer(q) : null;
  if (!a) return null;
  return {
    id: "math", label: a.value, detail: `${a.expression} =`, source: "Calculator",
    // The number alone, without the unit it was converted to: what you paste into a field.
    open: () => copyValue(a.value.replace(/\s.*$/, "")),
  };
}

/**
 * [q] read as an address, when it is one: "github.com", "http://10.0.0.5:8080", "localhost:3000". A bare word is not
 * (it is a search), and neither is anything with a space in it.
 */
export function asUrl(q: string): string | null {
  const text = q.trim();
  if (/\s/.test(text)) return null;
  if (/^https?:\/\/\S+$/i.test(text)) return text;
  if (/^localhost(:\d+)?(\/\S*)?$/i.test(text)) return `http://${text}`;
  // A dotted name with a real top-level domain, so "file.txt" and "1.5" stay a search.
  if (/^[\w-]+(\.[\w-]+)+(:\d+)?(\/\S*)?$/.test(text) && /\.[a-z]{2,24}(:\d+)?(\/|$)/i.test(text)) return `https://${text}`;
  return null;
}

/**
 * Opens [url] in the browser. The desktop host has no window.open - view.cpp overrides acceptNavigationRequest and
 * never implements createWindow, so the call is dropped WITHOUT AN ERROR and the row looks dead (the baseline's
 * "Search the web that does not open a browser"). The native port's "open <url>" is the one that works there
 * (bridge.cpp: QDesktopServices::openUrl behind an http/https/mailto allow-list), and it is the same port the rest of
 * the shell opens links with (apps/native.ts). window.open stays as the last resort for the browser mock and the gate.
 */
export function openInBrowser(url: string) {
  if (openLink(url)) return;
  window.open(url, "_blank");
}

/** The last result: [q] on the web - or, when [q] is an address, that page. */
export function webResult(q: string): SearchResult | null {
  if (!q) return null;
  const url = asUrl(q);
  const target = url ?? `https://www.google.com/search?q=${encodeURIComponent(q)}`;
  return {
    id: "web", label: url ? `Open ${url.replace(/^https?:\/\//, "")}` : `Search the web for \u201c${q}\u201d`, source: "Web",
    open: () => {
      // The phone hands it to its own search app, which may be something other than a browser; everywhere else, and
      // whenever that is rejected, the browser. powos-shell has no web search of its own ("search.web" is one of the
      // calls bridge.cpp rejects), so asking it first would only cost a round trip before the same fallback.
      if (!url && powos.host !== "powos") void powos.search?.web(q).catch(() => openInBrowser(target));
      else openInBrowser(target);
    },
  };
}
