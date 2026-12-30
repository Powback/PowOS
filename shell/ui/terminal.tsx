/**
 * Terminals: xterm.js over the host's ptys (types.ts `term`). The host runs the shell - the same one the Compose
 * launcher's tiles run (PowOS's tmux picker, or a widget's command) - and streams its raw bytes; xterm.js here draws
 * them and turns keys, pastes and mouse reports back into bytes.
 *
 * A terminal (a [Session]) is the page's by its id: views naming the same id (a widget's tile and its screen) show one
 * shell. It has one xterm, which the newest view shows (and sizes the pty to), as PtyTerminal's newest view does; it
 * lives on while no view shows it, as the host's pty does.
 *
 * A view is inert until tapped, so the home screen's swipes pass over it: tapping an interactive one focuses it - the
 * soft keyboard comes up with the extra keys over it (ExtraKeys.kt's), its touches are the terminal's (a drag
 * scrolls, a tap is tmux's click) - until a press elsewhere, Back, or the keyboard put away by the system. A view
 * that isn't interactive only shows: its taps go to the widget.
 *
 * On the phone PowTerm's own terminal draws them (the user 11-08, third "doesn't work anything like PowTerm": "I can
 * honestly just use the Powterm source"): Termux's TerminalView fed through PowTerm's RemoteSessionBridge, compiled from
 * PowTerm's repo (ShellTermViews.kt), placed over each terminal element ([Session.placeNative]). Its renderer, font,
 * scrolling and fling, scrollback, selection and IME are PowTerm's; the page keeps what it owns around it (focus, the
 * home's lift over the keyboard, the extra keys, the pinch's saved size, the tmux picker as the shell's command).
 * Elsewhere (the desktop's powos-shell, a browser, the gate) xterm.js draws, as below.
 */
import { render } from "preact";
import { useEffect, useLayoutEffect, useRef } from "preact/hooks";
import { effect, signal } from "@preact/signals";
import { Terminal, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { powos } from "../bridge.ts";
import { tick } from "./haptics.ts";
import { takeTap } from "./taps.ts";
import { page, screen } from "../state.ts";
import type { Clip, TermPlace, TermState, TermStyle } from "../types.ts";
import { ago } from "./time.ts";
import { TerminalLogin, watchTerminal } from "./claudesignin.tsx";
import { TmuxControl, quote, sendKeysCommands } from "./tmux-control.ts";

/**
 * PowTerm's scrollback. A tmux session's whole history is seeded into it ([TmuxSource]: capture-pane -S -), so it
 * holds as much as tmux's own default history-limit, 2000, five times over.
 */
const SCROLLBACK = 10000;
/** What a fed view's page keeps of the pane's bytes to feed a new view again (the seed's history and the output after). */
const FEED_KEEP = 4 << 20;
/** A feed's bytes per bridge message. */
const FEED_PART = 256 << 10;
/** A tap: shorter than a home tile's long press (which lifts it), and about still. */
const TAP_MS = 400;
const SLOP = 10;
/** The least of a focused terminal the keyboard may leave when the tile is too tall to lift clear of it. */
const MIN_ROWS_PX = 96;
const REPEAT_DELAY_MS = 400;
const REPEAT_MS = 50;

const utf8 = new TextEncoder();
const b64 = (bytes: Uint8Array) => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
const concat = (parts: Uint8Array[]) => {
  if (parts.length === 1) return parts[0];
  const all = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  parts.reduce((at, p) => (all.set(p, at), at + p.length), 0);
  return all;
};
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/** PowTerm's terminal draws the terminals (the phone's host has term.view); false: xterm.js here. */
let nativeTerms = !!powos.term?.view;
/**
 * PowTerm's view takes fed bytes (term.feed): asked once, as an APK older than this shell answers "no such call" (the
 * page and the APK ship apart, so the bridge having the method says nothing). Until it answers: not.
 */
let feeds = false;
if (nativeTerms && powos.term.feed) powos.term.feed("", "", false).then(() => (feeds = true), () => {});
export const nativeFeeds = () => feeds;
/** How often (frames) a shown native terminal checks that nothing of the page covers it. */
const COVER_EVERY = 6;

/**
 * This is the desktop's shell (index.html?mode=desktop: powos-shell under the windows, docs/DESKTOP-SHELL.md). The
 * terminal is ONE component for both hosts - what differs is that a desktop has a hardware keyboard, a pointer, a
 * scrollbar and a screen that nothing slides up over. So everything the phone's terminal does for a soft keyboard -
 * the two keycap rows docked over it (ExtraKeys.kt's), the home screen lifted to clear it, the pill and the dock
 * hidden behind it - is an answer to a problem this host does not have, and is not mounted here. What takes its
 * place: the keys a desktop terminal is expected to answer ([DESK_KEYS]), the pointer's selection and menu
 * ([copySelection], [deskMenu]), a visible scrollbar, and the desktop's own size ([DESK_STYLE]).
 */
const desktop = () => document.documentElement.dataset.mode === "desktop";
/** A soft keyboard and the chrome that belongs to it: every host but the desktop. */
const softKeys = () => !desktop();

// --- looks -----------------------------------------------------------------------------------------------------------

/** The theme's terminal colors: terminal.css's --term-* tokens (from the shell's --color-* ones). */
function theme(): ITheme {
  const css = getComputedStyle(document.documentElement);
  const v = (name: string) => css.getPropertyValue(name).trim() || undefined;
  const names = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"] as const;
  const t: Record<string, string | undefined> = {
    // xterm parses colors itself: "transparent" as the hex it knows.
    background: v("--term-background") === "transparent" ? "#00000000" : v("--term-background"),
    foreground: v("--term-foreground"),
    cursor: v("--term-cursor"),
    // The letter under the block cursor: the theme's background (the terminal's own may be transparent).
    cursorAccent: v("--color-background"),
    selectionBackground: v("--term-selection"),
  };
  names.forEach((n, i) => {
    t[n] = v(`--term-color${i}`);
    t[`bright${n[0].toUpperCase()}${n.slice(1)}`] = v(`--term-color${i + 8}`);
  });
  return t as ITheme;
}

/**
 * What a terminal looks like on a host with no terminal style of its own. powos-shell answers "unsupported:
 * term.style" (its pty service is not built yet, docs/DESKTOP-SHELL.md "Terminals"), and before this every one of
 * those rejections was awaited inside [Session.show]: an unhandled rejection per terminal, and an xterm left at
 * xterm's own 15 px default with no pad and no face asked for. 14 px is a desktop terminal's size (Konsole's default
 * at this box's 96 dpi), the pad the gutter a window would have.
 */
const DESK_STYLE: TermStyle = { size: 14, pad: 12, fontScale: 1, family: "monospace", font: false, own: false };

/** The host's style by text size (points; "" for the terminal text size), asked for once. */
const styles = new Map<string, Promise<TermStyle>>();
const styleFor = (points: number | null) => {
  const k = points == null ? "" : String(points);
  if (!styles.has(k)) styles.set(k, powos.term.style(points).catch(() => ({ ...DESK_STYLE, size: points ?? DESK_STYLE.size })));
  return styles.get(k)!;
};

/**
 * The launcher's terminal font (PowOS's file, served by the host once it has a copy) then the Nerd Font symbols, as
 * PtyTerminal's typeface; the shell's monospace font until the file is there. The cells measure the first.
 */
const loadedFonts = new Map<string, Promise<boolean>>();
function loadFont(name: string, url: string) {
  if (!loadedFonts.has(url)) {
    const face = new FontFace(name, `url(${JSON.stringify(url)})`);
    loadedFonts.set(
      url,
      face.load().then(
        (f) => (document.fonts.add(f), true),
        () => false,
      ),
    );
  }
  return loadedFonts.get(url)!;
}
async function fontFamily(style: TermStyle) {
  const symbols = (await loadFont("PowOS Symbols", "/_font/symbols")) ? ', "PowOS Symbols"' : "";
  // PowTerm's face (Termux's TerminalView: Typeface.MONOSPACE, Droid Sans Mono on Android) unless the user chose a
  // family of their own: the system monospace, which Chromium resolves to the same face.
  if (style.own === false) return `monospace${symbols}`;
  const fallback = getComputedStyle(document.documentElement).getPropertyValue("--font").trim() || "monospace";
  const face = `PowOS Terminal ${style.family}`;
  const own = style.font && (await loadFont(face, `/_font/terminal/${encodeURIComponent(style.family)}`));
  // The symbols last: only the glyphs no monospace face has fall through to it. First in the list (before the
  // terminal file arrived, style.font false) it was the face xterm measured its cell with, and the text's own face
  // didn't fit that grid (letters spread apart, the columns off the width).
  return `${own ? JSON.stringify(face) + ", " : ""}${fallback}${symbols}`;
}

// --- sessions --------------------------------------------------------------------------------------------------------

type Status = "starting" | "running" | "exited";

/** What a mounted view is: its box, its props. */
interface View {
  el: HTMLDivElement;
  screen: HTMLDivElement;
  interactive: boolean;
  /** The widget's fontSize (points) and textSize (sp); either sizes this view's text. */
  fontSize: number | null;
  textSize: number | null;
  /** How much of its bottom the soft keyboard takes while it's focused (a tile too tall to lift clear). */
  cut: number;
  /** A drag scrolls it unfocused too (TerminalProps.scroll). */
  scroll: boolean;
}

class Session {
  readonly term: Terminal;
  readonly fit = new FitAddon();
  private resizeTimer = 0;
  /** The size the pty has ("cols x rows"): asking again for it would only redraw tmux. */
  private ptySize = "";

  private sizePty(cols: number, rows: number) {
    // PowTerm's view sizes the pty from its own columns and rows (ShellTermViews.syncSize).
    if (nativeTerms) return;
    if (this.status.value !== "running" || this.ptySize === `${cols}x${rows}`) return;
    this.ptySize = `${cols}x${rows}`;
    powos.term.resize(this.id, cols, rows);
    this.tmux?.resize(cols, rows);
  }
  /** xterm's element's parent: moved into the view that shows it. */
  readonly holder = document.createElement("div");
  readonly views: View[] = [];
  readonly status = signal<Status>("starting");
  /**
   * Why there is no shell here at all, when the host has no pty service ("unsupported: term.open"): shown in place of
   * "exited - tap to restart", which on the desktop was a lie - nothing had ever started.
   */
  readonly missing = signal<string | null>(null);
  /** The host's run of it this shows, and the offset of its output shown so far. */
  private run = 0;
  private seen = 0;
  /** Events that came while it opened (their run isn't known yet), else null. */
  private queue: { exit: boolean; e: any }[] | null = null;
  private opening = false;
  private shown: View | null = null;
  /**
   * The scrollback line a drag left the view at (null: at the bottom, following the output). Held through output: a
   * view-only session's frames (powos terms attach) clear and redraw the scrollback about once a second, which put the
   * view back at the bottom under the finger.
   */
  held: number | null = null;
  /** A tmux control-mode client's session (`powos terms attach --control`): its lines parsed, not drawn. */
  tmux: TmuxSource | null = null;
  /** Taken over ([takeOverTerminal]): a control client opened again (a restart) is made read-write too. */
  takenOver = false;
  /** "webgl" (PowTerm's canvas drawing: glyphs to a texture atlas, cells on the GPU) or "dom" (no WebGL, or it lost). */
  renderer: "webgl" | "dom" | "native" = "dom";
  /** Its WebGL context was lost (WebGL is there): a full-screen view showing it again asks for a new one ([show]). */
  webglLost = false;

  constructor(
    readonly id: string,
    public owner: string | null,
    public command: string | null,
  ) {
    this.holder.className = "term-holder";
    this.term = new Terminal({
      scrollback: SCROLLBACK,
      theme: theme(),
      allowTransparency: true,
      fontFamily: "monospace",
      // PowTerm's line: Termux's TerminalRenderer spaces rows by the font's own spacing (ascent + descent, rounded
      // up); xterm's cell at lineHeight 1 is the same measure (fontBoundingBox ascent + descent, ceiled to pixels).
      lineHeight: 1,
      letterSpacing: 0,
      // Box drawing and blocks drawn to the cell (the WebGL renderer's), so tmux's borders and htop's bars join up
      // row to row as PowTerm's do, whatever the face's own glyphs measure.
      customGlyphs: true,
      cursorBlink: false,
      allowProposedApi: false,
    });
    this.term.loadAddon(this.fit);
    // The desktop's keys reach xterm first (its textarea has the focus): the ones a terminal answers itself are taken
    // here and never sent to the shell.
    if (desktop()) {
      this.term.attachCustomKeyEventHandler((e) => deskKey(this, e));
      // Selecting with the mouse is a copy on X11 and Wayland (the primary selection). The host has no clipboard to
      // put it in yet, so it goes to the page's own: selected here, pasted in the terminal beside it.
      this.term.onSelectionChange(() => (pageClip = this.term.getSelection() || pageClip));
    }
    if (nativeTerms) this.renderer = "native";
    else this.openXterm();
    this.term.onData((d) => this.send(modify(d)));
    // Mouse reports in the X10 encoding: bytes, not text.
    this.term.onBinary((d) => this.sendBytes(Uint8Array.from(d, (c) => c.charCodeAt(0) & 0xff)));
    // The pty follows once the size settles: a screen opening or closing passes through a few (the keys docking, the
    // keyboard sliding), and every one was a full tmux redraw over the bridge. xterm itself refits at once.
    this.term.onResize(({ cols, rows }) => {
      clearTimeout(this.resizeTimer);
      this.resizeTimer = window.setTimeout(() => {
        this.sizePty(cols, rows);
      }, RESIZE_SETTLE_MS);
    });
  }

  /** xterm draws it here (no PowTerm view on this host). */
  openXterm() {
    this.term.open(this.holder);
    this.renderer = webgl(this.term);
  }

  send(text: string) {
    if (text) this.sendBytes(utf8.encode(text));
  }

  private sendBytes(bytes: Uint8Array) {
    // Typing goes to the bottom (xterm scrolls there on input), and stays there with the output.
    this.held = null;
    if (this.status.value !== "running" || !bytes.length) return;
    if (this.tmux) this.tmux.keys(bytes);
    else powos.term.write(this.id, b64(bytes));
  }

  /** Opens the host's terminal (a [restart] if it ended): it starts from what it wrote lately. */
  async start(restart = false) {
    if (this.opening) return;
    this.opening = true;
    this.status.value = "starting";
    this.queue = [];
    const dims = this.fit.proposeDimensions();
    let st: TermState;
    try {
      st = await powos.term.open(this.id, this.owner, this.command, dims?.cols ?? this.term.cols, dims?.rows ?? this.term.rows, restart);
    } catch (e) {
      console.warn("term.open", this.id, e);
      // "unsupported: term.open" is not a shell that ended - it is a host with no ptys. Say so instead.
      this.missing.value = /unsupported|no such call/.test(String(e)) ? "no terminal service on this host yet (term.open)" : null;
      this.queue = null;
      this.opening = false;
      this.status.value = "exited";
      return;
    }
    if (st.run !== this.run) {
      this.clear();
      this.run = st.run;
      this.seen = 0;
    }
    this.missing.value = null;
    this.opened(st);
    const queued = this.queue;
    this.queue = null;
    this.opening = false;
    this.status.value = st.running ? "running" : "exited";
    for (const q of queued) q.exit ? this.exit(q.e) : this.data(q.e);
    // The pty takes the size it's shown at, which may have changed while it opened.
    this.ptySize = "";
    this.sizePty(this.term.cols, this.term.rows);
    this.seedTmux();
  }

  /** A running tmux source's pane history into the scrollback ([TmuxSource.seed]). */
  private seedTmux() {
    if (this.tmux && this.status.value === "running") void this.tmux.seed();
  }

  /**
   * What the host wrote lately, shown. A tmux control client's lines so far are replies and output of before: the
   * pane's history is asked for anew instead ([TmuxSource.seed]). PowTerm's view (the phone) draws the pty's bytes
   * itself, unless it's [fed]: then the page parses the lines and feeds the view the pane's bytes.
   */
  private opened(st: TermState) {
    this.tmux = isTmuxControl(this.command) && (!nativeTerms || this.fed) ? new TmuxSource(this, /--write\b/.test(this.command ?? "")) : null;
    if (this.tmux) this.seen = Math.max(this.seen, st.end);
    if (this.tmux && this.takenOver) void this.tmux.takeOver();
    else this.output(unb64(st.history), st.end);
  }

  /** Bytes ending at offset [end] of the run's output: what's been shown already is skipped. */
  private output(bytes: Uint8Array, end: number) {
    if (end <= this.seen) return;
    const start = end - bytes.length;
    // PowTerm's view has the bytes from the host itself (ShellTerminals.onOutput), a fed one from the tmux source.
    if (nativeTerms && !this.tmux) return void (this.seen = end);
    const fresh = start < this.seen ? bytes.subarray(this.seen - start) : bytes;
    this.seen = end;
    if (this.tmux) return this.tmux.control.feed(fresh);
    this.draw(fresh);
  }

  /**
   * PowTerm's view draws this tmux control session from what the page feeds it (term.feed): the pane's bytes only,
   * never the client's lines. The launcher's view must have feed (an older one draws the pty's bytes, %output text).
   */
  get fed() {
    return nativeFeeds() && isTmuxControl(this.command);
  }

  /** A fed view's bytes: all of them since the last [clear] (capped), fed again to a new view ([refeed]). */
  private fedLog: Uint8Array[] = [];
  private fedBytes = 0;
  /** Not fed yet (the next frame's), and whether the view is reset first. */
  private fedPending: Uint8Array[] = [];
  private fedReset = false;
  private fedFrame = 0;
  /** PowTerm's view has said its columns and rows (term.size): a fed session's size isn't the xterm's guess. */
  nativeSized = false;

  /** A clean screen (a new run, a seed from the history): xterm's, and a fed view's with its log. */
  clear() {
    this.term.reset();
    if (!this.fed) return;
    this.fedLog = [];
    this.fedBytes = 0;
    this.fedPending = [];
    this.fedReset = true;
    this.flushSoon();
  }

  /** Bytes to a fed view, kept for a new one; sent once a frame. */
  private feedOut(bytes: Uint8Array) {
    this.fedLog.push(bytes);
    this.fedBytes += bytes.length;
    while (this.fedBytes > FEED_KEEP && this.fedLog.length > 1) this.fedBytes -= this.fedLog.shift()!.length;
    this.fedPending.push(bytes);
    this.flushSoon();
  }

  /** The view is new (empty: term.view answered true): everything kept, after a reset. */
  private refeed() {
    this.fedPending = this.fedLog.slice();
    this.fedReset = true;
    this.flushSoon();
  }

  private flushSoon() {
    if (this.fedFrame) return;
    this.fedFrame = requestAnimationFrame(() => {
      this.fedFrame = 0;
      const all = concat(this.fedPending);
      const reset = this.fedReset;
      this.fedPending = [];
      this.fedReset = false;
      if (!all.length && !reset) return;
      // In parts, a big history's base64 kept to a bridge message of its own each.
      for (let i = 0; i === 0 || i < all.length; i += FEED_PART)
        powos.term.feed!(this.id, b64(all.subarray(i, i + FEED_PART)), reset && i === 0).catch((e) => console.warn("term.feed", this.id, e));
    });
  }

  /** A fed view's size (term.size): the tmux client takes it once taken over ([TmuxSource.resize]). */
  nativeSize(cols: number, rows: number) {
    this.nativeSized = true;
    if (cols !== this.term.cols || rows !== this.term.rows) this.term.resize(cols, rows);
    this.tmux?.resize(cols, rows);
  }

  /** A fed view's keys (term.input): as typed here, send-keys -H on the tmux client. */
  nativeInput(bytes: Uint8Array) {
    this.sendBytes(bytes);
  }

  /** Bytes for the screen, the view held where a drag left it. */
  draw(bytes: Uint8Array | string) {
    if (this.fed) return this.feedOut(typeof bytes === "string" ? utf8.encode(bytes) : bytes);
    this.term.write(bytes, () => {
      const b = this.term.buffer.active;
      if (this.held != null && b.viewportY !== Math.min(this.held, b.baseY)) this.term.scrollToLine(Math.min(this.held, b.baseY));
    });
  }

  /** Shows the host's output again from what it wrote lately ([toXterm]). */
  reopen() {
    this.seen = 0;
    this.run = -1;
    void this.start();
  }

  data(e: { run: number; data: string; end: number }) {
    if (this.queue) return void this.queue.push({ exit: false, e });
    if (e.run === this.run) this.output(unb64(e.data), e.end);
  }

  exit(e: { run: number; code: number }) {
    if (this.queue) return void this.queue.push({ exit: true, e });
    if (e.run !== this.run) return;
    this.status.value = "exited";
    if (focused.value && this.views.includes(focused.value)) release();
  }

  /** The newest view shows it, at its own text size; the pty follows its size. */
  async show() {
    const view = this.views[this.views.length - 1];
    if (!view) return;
    if (this.shown !== view || this.holder.parentElement !== view.screen) view.screen.append(this.holder);
    this.shown = view;
    const style = await styleFor(view.fontSize);
    if (this.views[this.views.length - 1] !== view) return;
    this.holder.style.inset = `${style.pad}px`;
    this.holder.style.bottom = `${style.pad + view.cut}px`;
    // HACK: the fit addon keeps a scrollbar's width (14px) free at the right, always - a phone has no scrollbar (a
    // drag scrolls), so that was an empty strip down the tile. The holder reaches that far past the view (.term clips
    // it), so the columns fill the width as the Compose terminal's do. Real fix: an addon option for the reserve (or
    // fitting from the renderer's cell size ourselves once xterm exposes it).
    // ...and a desktop keeps it, with the scrollbar in it: a mouse has no other cue to where the scrollback is.
    this.holder.style.right = `${style.pad - (desktop() ? 0 : FIT_SCROLLBAR)}px`;
    const sp = viewText(view);
    if (nativeTerms) {
      this.look = { textPx: sp != null ? sp * style.fontScale : style.size, pinch: atTerminalText(view), bg: String(theme().background ?? "") };
      return this.track();
    }
    this.term.options.fontSize = sp != null ? sp * style.fontScale : style.size;
    this.term.options.fontFamily = await fontFamily(style);
    this.backToWebgl(view);
    this.refit();
  }

  /** Fits the xterm to its view (cols and rows to the pty): a view that isn't laid out (0 wide) leaves it. */
  refit() {
    if (!this.holder.isConnected || !this.holder.clientWidth || !this.holder.clientHeight) return;
    this.fit.fit();
    // Whole rows fit; what's left of a row is split above and below them, not all left under the last one (a tile's
    // bottom stood a row's height empty). xterm maps the pointer from the screen's own rect, so the shift is safe.
    // Layout sizes on both sides (offsetHeight, not the bounding rect): a session screen fits while it grows out of
    // its card under a scale transform, and the rect's scaled height left most of the screen as "space to split" -
    // the content shifted half a screen down, an empty band above it and its last rows under the bottom edge.
    requestAnimationFrame(() => this.place());
  }

  /**
   * Places xterm's screen in its view: the rows' leftover split above and below them, and the screen on a whole
   * device pixel. PowTerm (Termux's TerminalRenderer) draws straight into the view's device pixels; xterm's WebGL
   * canvas is a texture Chromium composites, and the phone's devicePixelRatio is 2.7625, so a canvas at a whole CSS
   * pixel (the 6 px pad: device pixel 16.575) sat between device pixels and every glyph was resampled - soft, smeared
   * text (the user 11-07: "no powterm is perfect the one we have suuuucks"; gate term-crisp measures it). Under a
   * scale transform (a screen growing out of its card) the rect isn't the resting one: placed again when it settles.
   */
  place() {
    const xt = this.holder.querySelector<HTMLElement>(".xterm");
    const scr = this.holder.querySelector<HTMLElement>(".xterm-screen");
    if (!xt || !scr || !this.holder.isConnected) return;
    const left = Math.min(this.holder.clientHeight - scr.offsetHeight, this.holder.clientHeight / this.term.rows);
    const dy = left > 1 ? Math.floor(left / 2) : 0;
    xt.style.transform = dy ? `translateY(${dy}px)` : "";
    const r = scr.getBoundingClientRect();
    if (Math.abs(r.width - scr.offsetWidth) > 0.5) return; // scaled: not where it rests
    const dpr = window.devicePixelRatio || 1;
    const fx = Math.round(r.left * dpr) / dpr - r.left;
    const fy = Math.round(r.top * dpr) / dpr - r.top;
    if (Math.abs(fx) > 0.001 || Math.abs(fy) > 0.001) xt.style.transform = `translate(${fx}px, ${dy + fy}px)`;
  }

  /**
   * Back to WebGL after a lost context, where the user looks at it (a session or terminal screen, not a home tile): the
   * DOM renderer draws the same font and metrics, but WebGL is PowTerm's drawing (crisp cells, box drawing joined). A
   * tile doesn't ask: each new context takes the oldest of Chromium's 16, another tile's.
   */
  private backToWebgl(view: View) {
    if (this.webglLost && this.renderer === "dom" && atTerminalText(view)) this.renderer = webgl(this.term);
  }

  /** PowTerm's view's placement last sent, its look ([show]), the frame loop placing it, the last cover check. */
  private sent = "";
  private look = { textPx: 0, pinch: true, bg: "" };
  private tracking = 0;
  private frames = 0;
  private covered = false;

  /** PowTerm's view follows its element every frame while a view shows this session ([placeNative]). */
  track() {
    if (this.tracking) return;
    const step = () => {
      this.tracking = 0;
      if (this.placeNative()) this.tracking = requestAnimationFrame(step);
    };
    this.tracking = requestAnimationFrame(step);
  }

  /**
   * Puts PowTerm's view over the holder of the view that shows it (its pad and the keyboard's cut inside): its touches
   * the terminal's while it's focused or scrolls by itself, else the page's (a tile's swipes and long press, the tap
   * that focuses it); hidden while it isn't up or something of the page covers it (a sheet, a menu). Sent on change
   * only. False once no view shows it (hidden, the loop stops).
   */
  placeNative(): boolean {
    if (!nativeTerms) return false;
    const v = this.views[this.views.length - 1];
    const r = this.holder.getBoundingClientRect();
    const fed = this.fed;
    const place: TermPlace = { x: r.left, y: r.top, w: r.width, h: r.height, dpr: window.devicePixelRatio || 1, ...this.look, mode: this.nativeMode(v, r), ...(fed && { fed }) };
    // Hidden, where it is doesn't matter (a tile under a sheet moving with the page isn't sent every frame).
    const next = JSON.stringify(place.mode === 0 && this.sent ? { ...place, x: 0, y: 0 } : place);
    if (next !== this.sent) {
      this.sent = next;
      // A fed view made anew (true) is empty: it gets what the page keeps.
      powos.term.view!(this.id, place).then((fresh) => fed && fresh && this.refeed(), (e) => toXterm(e));
    }
    return !!v;
  }

  /** Running, laid out and on a visible page. */
  private up(r: DOMRect) {
    return this.holder.isConnected && r.width > 0 && r.height > 0 && !document.hidden && this.status.value === "running";
  }

  /** PowTerm's view's mode over [v] at [r]: hidden (not up, or covered), the terminal's touches, or the page's. */
  private nativeMode(v: View | undefined, r: DOMRect): 0 | 1 | 2 {
    if (!v || !this.up(r)) return 0;
    if (this.frames++ % COVER_EVERY === 0) this.covered = coveredOver(v.el, r);
    if (this.covered) return 0;
    return focused.peek() === v || v.scroll ? 2 : 1;
  }

  restyle() {
    this.term.options.theme = theme();
    this.show();
  }
}

/**
 * Hands the keys to a control session's same tmux client ([TmuxSource.takeOver]); false: [id] isn't one (its
 * command, read-write, opens a client of its own).
 */
export function takeOverTerminal(id: string): boolean {
  const s = sessions.get(id);
  if (!s || !isTmuxControl(s.command)) return false;
  s.takenOver = true;
  void s.tmux?.takeOver();
  return true;
}

/**
 * xterm.js here draws the terminals (no PowTerm view on this host): a tmux control client's output is parsed and drawn
 * only here ([TmuxSource]); PowTerm's view draws a pty's bytes itself and would show %output lines as text.
 */
export const xtermDraws = () => !nativeTerms;

/** A command whose output is tmux's control mode (lib/apps/powos-terms attach --control). */
export const isTmuxControl = (command: string | null) => !!command && /\bterms attach\b.*--control\b/.test(command);

/**
 * A session's source when its command is a tmux control-mode client: the client's lines parsed (tmux-control.ts), the
 * active pane's output drawn, keys sent as send-keys -H, the size as refresh-client -C (a client taken over only: a
 * read-only one never sizes the window). The pane's whole history (capture-pane -e -S -) seeds the scrollback first;
 * output that comes meanwhile waits for it, and what came before the capture's reply is dropped (tmux answers in
 * order: that output is in the capture already, and drawn again it showed the last lines twice). Taken over, the same
 * client turns read-write ([takeOver]): no second client, no reattach.
 */
export class TmuxSource {
  readonly control: TmuxControl;
  /** The pane shown (its %output drawn), once known. */
  pane: string | null = null;
  /** Output held while the history is read (null: none being read), and the seed running. */
  private held: { pane: string; data: Uint8Array }[] | null = [];
  private seeding: Promise<void> | null = null;
  private size = "";

  constructor(
    private readonly s: Session,
    /** A read-write client (attached so, or [takeOver]): it types and sizes the window. */
    public write: boolean,
  ) {
    this.control = new TmuxControl((line) => powos.term.write(s.id, b64(utf8.encode(line))), {
      output: (pane, data) => {
        if (this.held) this.held.push({ pane, data });
        else if (pane === this.pane) s.draw(data);
      },
      // Another pane or window active: shown from its history, as at the start.
      paneChanged: () => void this.seed(),
      notify: (name) => name === "session-window-changed" && void this.seed(),
      exit: () => {
        s.status.value = "exited";
      },
    });
  }

  /** The active pane's history into the scrollback and its screen, then its output from there. */
  seed(): Promise<void> {
    if (this.seeding) return this.seeding.then(() => this.seed());
    this.held ??= [];
    const run = async () => {
      const t = this.s.term;
      // Sized first: the capture's screen is the pane's rows at this terminal's size.
      if (this.write) this.resize(t.cols, t.rows, true);
      // The output before the capture's reply is in it: dropped as the reply is read, before any line after it.
      const cap = this.control.command("capture-pane -p -e -S -", () => this.held && (this.held.length = 0));
      const at = this.control.command("display-message -p '#{pane_id} #{cursor_x} #{cursor_y} #{pane_height}'");
      const [c, d] = await Promise.all([cap, at]);
      this.pane = d.ok ? (d.lines[0] ?? "").split(" ")[0] : null;
      this.s.clear();
      if (c.ok) this.drawCapture(c.raw, d.lines[0] ?? "");
      const held = this.held ?? [];
      this.held = null;
      for (const o of held) if (o.pane === this.pane) this.s.draw(o.data);
    };
    this.seeding = run().finally(() => (this.seeding = null));
    return this.seeding;
  }

  /**
   * capture-pane's lines, each's bytes as they are (UTF-8, SGR escapes), CRLF between: the history, then the pane's
   * screen as the last rows (capture-pane prints every row of it, blank ones too); then the cursor where tmux has it on
   * that screen ([at]: "pane x y height"), when the pane is this terminal's height.
   */
  private drawCapture(lines: Uint8Array[], at: string) {
    const all = new Uint8Array(lines.reduce((a, l) => a + l.length + 2, 0));
    let n = 0;
    lines.forEach((l, i) => {
      if (i) all.set([13, 10], (n += 2) - 2);
      all.set(l, n);
      n += l.length;
    });
    this.s.draw(all.subarray(0, n));
    const [, cx, cy, ph] = at.split(" ").map(Number);
    if (ph === this.s.term.rows) this.s.draw(`\x1b[${cy + 1};${cx + 1}H`);
  }

  keys(bytes: Uint8Array) {
    for (const cmd of sendKeysCommands(bytes)) void this.control.command(this.pane ? `${cmd.replace("send-keys", `send-keys -t ${quote(this.pane)}`)}` : cmd);
  }

  /**
   * The keys, on this same client: a read-only one (attach -f read-only,ignore-size) turns read-write with switch-client
   * -r, which toggles both flags (tmux 3.x; refresh-client -f '!read-only' answers ok and leaves it read-only), then
   * sizes the window. Asked first, so a client already read-write isn't toggled back. False: the client refused.
   */
  async takeOver(): Promise<boolean> {
    if (this.write) return true;
    const r = await this.control.command("display-message -p '#{client_readonly}'");
    if (!r.ok) return false;
    if (r.lines[0] === "1" && !(await this.control.command("switch-client -r")).ok) return false;
    this.write = true;
    this.resize(this.s.term.cols, this.s.term.rows, true);
    return true;
  }

  /** This client's size (tmux sizes the window to it: window-size latest). */
  resize(cols: number, rows: number, force = false) {
    // A fed view's size is its own (term.size): never the xterm's default before it said.
    if (this.s.fed && !this.s.nativeSized) return;
    if (!this.write || (!force && this.size === `${cols},${rows}`)) return;
    this.size = `${cols},${rows}`;
    void this.control.command(`refresh-client -C ${cols},${rows}`);
  }
}

/**
 * Draws [term] with the WebGL renderer: "webgl", or "dom" where WebGL2 isn't there. A lost context (the GPU process
 * restarted, or Chromium's per-page context limit took the oldest) hands it back to xterm's DOM renderer, which draws
 * the same buffer at once; the session keeps its scrollback and size.
 */
function webgl(term: Terminal): "webgl" | "dom" {
  try {
    const gl = new WebglAddon();
    term.loadAddon(gl);
    let lost = false;
    const toDom = () => {
      if (lost) return;
      lost = true;
      gl.dispose();
      const s = [...sessions.values()].find((x) => x.term === term);
      if (s) Object.assign(s, { renderer: "dom", webglLost: true });
    };
    gl.onContextLoss(toDom);
    // At once, not after the addon's 3 s wait for a restore: the loss Chromium deals most (its per-page context limit
    // taking the oldest, when a home of terminal tiles and other WebGL widgets passes 16) never restores, and the tile
    // drew nothing for those 3 s - the widget sweep measured terminal tiles blank. The DOM renderer draws the buffer
    // the next frame. Caught on the way down (the event doesn't bubble) and disposed a task later, after the addon's own
    // listener has armed its timer; that timer then fires on a disposed addon, a no-op.
    term.element?.addEventListener("webglcontextlost", () => setTimeout(toDom), { capture: true, once: true });
    return "webgl";
  } catch (e) {
    console.warn("term: no WebGL, the DOM renderer draws", e);
    return "dom";
  }
}

// --- text size: a pinch, as PowTerm's (Termux's onScale) -------------------------------------------------------------

/** The terminal text size's range (sp: Style's terminal.text, PowTerm's pinch range 6..32). */
const TEXT_MIN = 6;
const TEXT_MAX = 32;
/** A pinch steps the size by 1 once its scale leaves 0.9..1.1, then measures from there (PowTerm's onScale). */
const PINCH_STEP = 0.1;
/** How long the pinched size holds before it's saved (one save per pinch, not per step). */
const PINCH_SAVE_MS = 400;

/** The text size a pinch has shown and not saved yet (sp), else null. */
let pinchSp: number | null = null;
let pinchSave = 0;

/** [v] has no size of its own (a tile's fontSize or textSize): it's at the terminal text size, and pinches it. */
const atTerminalText = (v: View) => v.fontSize == null && v.textSize == null;
/** The size [v] shows (sp), else null for the host's: its own, or one a pinch has shown ([pinchText]) before it's saved. */
const viewText = (v: View) => v.textSize ?? (v.fontSize == null ? pinchSp : null);

/**
 * Steps the terminal text size by [dir] (sp), as PowTerm's pinch: every terminal without a size of its own shows it at
 * once, then it's saved to the terminal text setting (style.text, which the launcher's terminals share) and the host's
 * style asked again. A failed save shows the size the host has again.
 */
export async function pinchText(dir: 1 | -1) {
  const st = await styleFor(null);
  const now = pinchSp ?? Math.round(st.size / st.fontScale);
  const next = Math.min(TEXT_MAX, Math.max(TEXT_MIN, now + dir));
  if (next === now) return;
  pinchSp = next;
  sessions.forEach((s) => s.show());
  clearTimeout(pinchSave);
  pinchSave = window.setTimeout(async () => {
    const saved = await powos.screens.act("style", "text", next).then(
      () => true,
      (e) => (console.warn("term: text size not saved", e), false),
    );
    // A host with no terminal setting (powos-shell: "unsupported: screens.act") keeps the size it was given for this
    // session instead of snapping back to the default 400 ms after every Ctrl+= .
    if (!saved || pinchSp !== next) return;
    pinchSp = null;
    styles.clear();
    sessions.forEach((s) => s.show());
  }, PINCH_SAVE_MS);
}

/**
 * Something of the page over [el] at [r] (a sheet, a menu, the drawer): PowTerm's view is above the page, so it hides.
 * Five points inside it (clamped to the screen); a point on [el], in it or on one of its parents is uncovered.
 */
function coveredOver(el: HTMLElement, r: DOMRect) {
  const w = window.innerWidth;
  const h = window.innerHeight;
  const xs = [0.5, 0.2, 0.8, 0.2, 0.8];
  const ys = [0.5, 0.2, 0.2, 0.8, 0.8];
  return xs.some((fx, i) => {
    const x = Math.min(w - 1, Math.max(0, r.left + r.width * fx));
    const y = Math.min(h - 1, Math.max(0, r.top + r.height * ys[i]));
    const hit = document.elementFromPoint(x, y);
    return !!hit && !el.contains(hit) && !hit.contains(el);
  });
}

/**
 * The host has no PowTerm view after all (an APK older than this shell, "no such call"): xterm draws every terminal
 * here, from what the host wrote lately.
 */
function toXterm(e: unknown) {
  if (!nativeTerms) return;
  console.warn("term: no native terminal view, xterm draws", e);
  nativeTerms = false;
  for (const s of sessions.values()) {
    s.openXterm();
    s.reopen();
  }
}

/** How long a terminal's size holds before the pty takes it. */
const RESIZE_SETTLE_MS = 120;

/** What the fit addon leaves free for a scrollbar (addon-fit 0.11: overviewRuler.width, else 14). */
const FIT_SCROLLBAR = 14;

const sessions = new Map<string, Session>();

// A transition or animation ending around a shown terminal (a screen grown out of its card, the home lifted over the
// keyboard) leaves it at a new resting rect: back on whole device pixels ([Session.place]).
for (const type of ["transitionend", "animationend"])
  document.addEventListener(
    type,
    (e) => {
      const t = e.target as Node | null;
      for (const s of sessions.values()) if (t && s.holder.isConnected && t.contains(s.holder)) s.place();
    },
    { capture: true, passive: true },
  );

const watchDecoder = new TextDecoder();
powos.on("term.data", (e: { id: string; run: number; data: string; end: number }) => {
  sessions.get(e.id)?.data(e);
  // claude in this terminal asking for a login ("run /login"): the tile's native sign-in (claudesignin.tsx).
  watchTerminal(e.id, watchDecoder.decode(unb64(e.data)));
});
// A fed view's keys and size (ShellTermViews.kt, term.feed): to its tmux client.
powos.on("term.input", (e: { id: string; data: string }) => sessions.get(e.id)?.nativeInput(unb64(e.data)));
powos.on("term.size", (e: { id: string; cols: number; rows: number }) => sessions.get(e.id)?.nativeSize(e.cols, e.rows));
powos.on("term.exit", (e: { id: string; run: number; code: number }) => sessions.get(e.id)?.exit(e));
// Another theme: its colors are on the page's tokens a moment later (app.tsx), then in every terminal.
powos.on("theme.changed", () => setTimeout(() => sessions.forEach((s) => s.restyle()), 50));
// The terminal font arrived (or the text size changed): every terminal asks again.
powos.on("term.style", () => {
  styles.clear();
  sessions.forEach((s) => s.show());
});
// A stylesheet swapped in place (hot reload): the theme's colors may have changed.
powos.on("files.changed", ({ path }: { path: string }) => {
  if (path.endsWith(".css")) setTimeout(() => sessions.forEach((s) => s.restyle()), 100);
});

/** Ends a terminal that no widget owns (a terminal screen of the shell's own); a widget's end with it on the host. */
/** The xterm behind a terminal id (dev/gate.mjs's terminal scenes read its cols, rows and cursor). */
export const terminalFor = (id: string) => sessions.get(id)?.term ?? null;
/** What draws a terminal id's cells (the gate's terminal scenes check it's the WebGL renderer). */
export const rendererFor = (id: string) => sessions.get(id)?.renderer ?? null;

export function closeTerminal(id: string) {
  sessions.get(id)?.term.dispose();
  sessions.delete(id);
  // A host without terminals (an older bridge.ts in the override folder) has nothing to close.
  powos.term?.close(id).catch(() => {});
}

// --- focus, the keyboard and the extra keys ---------------------------------------------------------------------------

/** The view that has the keys, if any. */
const focused = signal<View | null>(null);
/** The session it shows. */
const focusedSession = () => [...sessions.values()].find((s) => focused.value && s.views.includes(focused.value)) ?? null;
let keyboardUp = false;
let keyboardHeight = 0;

function focus(view: View) {
  const s = [...sessions.values()].find((x) => x.views.includes(view));
  if (!s || s.status.value !== "running") return;
  // It shows in the view being typed in, a tile's screen over the tile included.
  s.views.splice(s.views.indexOf(view), 1);
  s.views.push(view);
  s.show();
  focused.value = view;
  document.documentElement.classList.add("term-focus");
  if (softKeys()) mountExtraKeys();
  if (nativeTerms) {
    // PowTerm's view has the keys (its IME connection, as PowTerm's showKeyboard): placed first, so the host has it.
    s.placeNative();
    void powos.term.focus!(s.id, true);
  } else {
    s.term.focus();
    if (softKeys()) powos.keyboard.show("terminal");
  }
  if (softKeys()) requestAnimationFrame(lift);
}

function release() {
  const view = focused.value;
  if (!view) return;
  const s = focusedSession();
  if (nativeTerms) {
    if (s) void powos.term.focus!(s.id, false);
  } else s?.term.blur();
  focused.value = null;
  clips.value = null;
  view.cut = 0;
  document.documentElement.classList.remove("term-focus");
  document.documentElement.style.removeProperty("--term-lift");
  if (!nativeTerms) powos.keyboard.hide();
  [...sessions.values()].find((s) => s.views.includes(view))?.show();
}

// A press anywhere but the focused terminal and its keys lets go of it (the press still does what it does).
document.addEventListener(
  "pointerdown",
  (e) => {
    const view = focused.value;
    const t = e.target as Node;
    if (view && !view.el.contains(t) && !extraKeys?.contains(t)) release();
  },
  true,
);
// Back: a widget's screen closes first (state.ts back), its terminal letting go as it goes; on home, the tile lets go.
powos.on("system.back", () => screen.value.key == null && release());
// Another home page: the tile typed in is off screen (Home.kt), so it lets go.
let shownPage = page.peek();
effect(() => {
  if (page.value !== shownPage) {
    shownPage = page.value;
    if (screen.peek().key == null) release();
  }
});
powos.on("system.insets", (i: { keyboard: number }) => {
  keyboardHeight = i.keyboard;
  // The keyboard gone by itself (Back closes it before the page sees Back): a tile lets go, as the Compose one; a
  // screen's terminal keeps the keys (the next Back closes the screen).
  // The paste picker put it away on purpose: its cards take its place, the tile keeps the keys.
  if (keyboardUp && i.keyboard === 0 && screen.value.key == null && !clips.peek()) release();
  keyboardUp = i.keyboard > 0;
  if (keyboardUp) keyboardSeen = i.keyboard;
  extraKeysState.value = { keyboard: keyboardUp };
  requestAnimationFrame(lift);
});

const px = (name: string) => parseFloat(document.documentElement.style.getPropertyValue(name)) || 0;

/**
 * Lifts the home screen so the focused terminal clears the keyboard and the extra keys, but not past the status bar
 * (TerminalTiles.liftFor); a tile too tall for both gives up its bottom (the cut), never below [MIN_ROWS_PX].
 */
function lift() {
  const view = focused.value;
  const root = document.documentElement;
  if (!view) return;
  const lifted = px("--term-lift");
  const r = view.el.getBoundingClientRect();
  const top = r.top + lifted;
  // The extra keys, and the paste picker's cards under them while it shows.
  const bar = extraKeys?.getBoundingClientRect().height ?? 0;
  const floor = window.innerHeight - Math.max(keyboardHeight, px("--inset-bottom")) - bar;
  const overlap = Math.max(0, top + r.height - floor);
  const room = Math.max(0, top - px("--inset-top"));
  const next = Math.min(overlap, room);
  const cut = Math.max(0, Math.min(overlap - room, r.height - MIN_ROWS_PX));
  root.style.setProperty("--term-lift", `${next}px`);
  if (Math.abs(cut - view.cut) >= 1) {
    view.cut = cut;
    focusedSession()?.show();
  }
}

/** The sticky modifiers: a tap latches one for the next key, a long press locks it. */
const ctrl = signal<0 | 1 | 2>(0);
const alt = signal<0 | 1 | 2>(0);
const extraKeysState = signal({ keyboard: false });

/** Typed text through the latched modifiers: Ctrl makes a control character, Alt prefixes ESC. */
function modify(d: string): string {
  if (!ctrl.value && !alt.value) return d;
  const one = [...d].length === 1;
  if (!one) return d;
  let out = d;
  if (ctrl.value) out = control(d);
  if (alt.value) out = "\x1b" + out;
  consume();
  return out;
}

function control(ch: string) {
  const c = ch.toLowerCase().charCodeAt(0);
  if (c >= 97 && c <= 122) return String.fromCharCode(c - 96);
  const special: Record<string, string> = { " ": "\0", "@": "\0", "[": "\x1b", "\\": "\x1c", "]": "\x1d", "^": "\x1e", _: "\x1f", "?": "\x7f", "/": "\x1f", "-": "\x1f" };
  return special[ch] ?? ch;
}

function consume() {
  if (ctrl.value === 1) ctrl.value = 0;
  if (alt.value === 1) alt.value = 0;
}

// PowTerm's view reads the sticky modifiers as Termux's readControlKey/readAltKey; a typed key that took a latched one
// says so ("term.consumed").
effect(() => {
  const c = ctrl.value;
  const a = alt.value;
  if (nativeTerms) void powos.term.mods!(c, a).catch(() => {});
});
powos.on("term.consumed", () => consume());
// A tap on PowTerm's view (its touches the terminal's: focused, or a scrolling view): as the page's tap on its cover -
// an interactive view focuses; a focused one's keyboard comes back (Back put it away in a screen), as Termux's does.
powos.on("term.tap", ({ id }: { id: string }) => {
  const s = sessions.get(id);
  const v = s?.views[s.views.length - 1];
  if (!s || !v) return;
  if (focused.peek() === v) {
    if (clips.peek()) closeClips();
    else if (!extraKeysState.peek().keyboard) void powos.term.focus!(id, true);
  } else if (v.interactive) focus(v);
});
// A pinch on PowTerm's view (Termux's onScale, a step per 10%): the terminal text size, as the page's pinch.
powos.on("term.pinch", ({ dir }: { dir: number }) => void pinchText(dir > 0 ? 1 : -1));

// --- the desktop: hardware keys, the pointer's selection, the clipboard ------------------------------------------------

/**
 * The page's own last copy. powos-shell has no clipboard at all today: `clipboard.write` and `clipboard.read` answer
 * "unsupported" (sources/powos-shell/src/bridge.cpp), navigator.clipboard never answers either (its permission
 * request has no handler in the host - writeText and readText both hang, measured on the offscreen instance
 * 2026-12-30) and document.execCommand("copy") returns false (QtWebEngine's JavaScriptCanAccessClipboard is off). So
 * the page keeps what was copied or selected in it, and the terminals and the paste picker share that: select in one
 * terminal, paste into another. It stops being the fallback the moment the host answers clipboard.read/write.
 */
let pageClip: string | null = null;

/** A clipboard call that may never answer, bounded: a keystroke must not hang on it. */
const CLIP_WAIT_MS = 400;
function soon<T>(p: Promise<T> | undefined): Promise<T | null> {
  if (!p) return Promise.resolve(null);
  return Promise.race([p.catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), CLIP_WAIT_MS))]);
}

/** [text] to the clipboard this host has, and to the page's own either way. */
async function writeClip(text: string) {
  pageClip = text;
  try {
    await powos.clipboard.write(text);
  } catch {
    void soon(navigator.clipboard?.writeText(text));
  }
}

/** What to paste: the host's clipboard, else the browser's, else what was last copied or selected in the page. */
async function readClip(): Promise<string | null> {
  const host = await powos.clipboard.read().catch(() => null);
  return host || (await soon(navigator.clipboard?.readText())) || pageClip;
}

async function copySelection(s: Session) {
  // Kept selected, as every desktop terminal does (the phone's copy key clears it: that view has no pointer to see it).
  const text = s.term.getSelection();
  if (text) await writeClip(text);
}

async function pasteInto(s: Session) {
  const text = await readClip();
  if (text) s.term.paste(text);
}

/**
 * The pointer's menu. powos-shell gives the page no menu of its own (view.cpp sets Qt::NoContextMenu), so the right
 * button does what the second button does in xterm and urxvt: it pastes, or copies when there is something selected.
 */
async function deskMenu(s: Session) {
  const text = s.term.getSelection();
  if (text) return writeClip(text);
  return pasteInto(s);
}

/** Back to the size the host chose (Ctrl+0), the pinched one forgotten. */
function resetText() {
  pinchSp = null;
  styles.clear();
  sessions.forEach((x) => x.show());
}

/**
 * What a focused desktop terminal answers itself - Konsole's and GNOME Terminal's bindings, which is the muscle
 * memory a Linux desktop arrives with. Everything not named here goes to the shell, Ctrl+C included: the copy key is
 * Ctrl+Shift+C exactly so Ctrl+C still interrupts what is running.
 */
const DESK_KEYS: Record<string, (s: Session) => void> = {
  "ctrl+shift+c": (s) => void copySelection(s),
  "ctrl+shift+insert": (s) => void copySelection(s),
  "ctrl+shift+v": (s) => void pasteInto(s),
  "shift+insert": (s) => void pasteInto(s),
  "shift+pageup": (s) => s.term.scrollPages(-1),
  "shift+pagedown": (s) => s.term.scrollPages(1),
  "shift+home": (s) => s.term.scrollToTop(),
  "shift+end": (s) => s.term.scrollToBottom(),
  "ctrl+=": () => void pinchText(1),
  "ctrl++": () => void pinchText(1),
  "ctrl+shift++": () => void pinchText(1),
  "ctrl+-": () => void pinchText(-1),
  "ctrl+0": () => resetText(),
};

/** A key as [DESK_KEYS] names it: the modifiers that are down, then the key itself. */
const chord = (e: KeyboardEvent) => `${e.ctrlKey ? "ctrl+" : ""}${e.altKey ? "alt+" : ""}${e.shiftKey ? "shift+" : ""}${e.key.toLowerCase()}`;

/** xterm's custom key handler on the desktop: false keeps the key out of the shell (attachCustomKeyEventHandler). */
function deskKey(s: Session, e: KeyboardEvent): boolean {
  if (e.type !== "keydown") return true;
  const run = DESK_KEYS[chord(e)];
  if (!run) return true;
  e.preventDefault();
  run(s);
  return false;
}

/** A key's bytes: cursor keys follow the application's cursor mode; with modifiers, xterm's CSI 1;m form. */
function keySeq(key: string, term: Terminal) {
  const mod = 1 + (alt.value ? 2 : 0) + (ctrl.value ? 4 : 0);
  const app = term.modes.applicationCursorKeysMode;
  const cursor: Record<string, string> = { up: "A", down: "B", right: "C", left: "D", home: "H", end: "F" };
  const tilde: Record<string, string> = { pgup: "5", pgdn: "6" };
  let seq: string;
  if (cursor[key]) seq = mod > 1 ? `\x1b[1;${mod}${cursor[key]}` : `${app ? "\x1bO" : "\x1b["}${cursor[key]}`;
  else if (tilde[key]) seq = `\x1b[${tilde[key]}${mod > 1 ? `;${mod}` : ""}~`;
  else if (key === "esc") seq = (alt.value ? "\x1b" : "") + "\x1b";
  else if (key === "tab") seq = ctrl.value ? "\t" : alt.value ? "\x1b\t" : "\t";
  else seq = modify(key);
  consume();
  return seq;
}

interface Key {
  label: string;
  key: string;
  repeats?: boolean;
  arrow?: number;
}

/** ExtraKeys.kt's two rows. */
const ROWS: (Key | "ctrl" | "alt")[][] = [
  [{ label: "esc", key: "esc" }, { label: "/", key: "/" }, { label: "-", key: "-" }, { label: "home", key: "home" }, { label: "up", key: "up", repeats: true, arrow: 0 }, { label: "end", key: "end" }, { label: "pgup", key: "pgup", repeats: true }, { label: "copy", key: "copy" }],
  [{ label: "tab", key: "tab" }, "ctrl", "alt", { label: "left", key: "left", repeats: true, arrow: -90 }, { label: "down", key: "down", repeats: true, arrow: 180 }, { label: "right", key: "right", repeats: true, arrow: 90 }, { label: "pgdn", key: "pgdn", repeats: true }, { label: "paste", key: "paste" }],
];

/** PowTerm's onExtraKey: through Termux's key handling (cursor/keypad modes, the sticky modifiers as meta). */
async function pressNative(id: string, key: string) {
  if (key === "copy") await powos.term.copy!(id);
  else if (key === "paste") toggleClips();
  else {
    void powos.term.key!(id, key);
    consume();
  }
}

async function press(key: string) {
  const s = focusedSession();
  if (!s) return;
  if (nativeTerms) return pressNative(s.id, key);
  if (key === "copy") {
    const text = s.term.getSelection();
    if (text) await powos.clipboard.write(text);
    s.term.clearSelection();
    return;
  }
  if (key === "paste") return toggleClips();
  s.send(keySeq(key, s.term));
}

/**
 * A keycap. Keys never take the focus (the press is cancelled before it reaches the textarea), so the soft keyboard
 * stays up; arrows and pages repeat while held.
 */
function Cap({ k }: { k: Key }) {
  const timer = useRef(0);
  const stop = () => clearTimeout(timer.current);
  return (
    <button
      class="term-key"
      onPointerDown={(e) => {
        e.preventDefault();
        tick();
        press(k.key);
        if (k.repeats) {
          const again = () => {
            press(k.key);
            timer.current = window.setTimeout(again, REPEAT_MS);
          };
          timer.current = window.setTimeout(again, REPEAT_DELAY_MS);
        }
      }}
      onPointerUp={stop}
      onPointerCancel={stop}
      onPointerLeave={stop}
    >
      {k.arrow != null ? <span class="term-arrow" style={{ transform: `rotate(${k.arrow}deg)` }}>⌃</span> : k.label}
    </button>
  );
}

function Sticky({ name, mod }: { name: string; mod: typeof ctrl }) {
  const held = useRef<{ t: number; timer: number } | null>(null);
  return (
    <button
      class={`term-key sticky ${mod.value ? "on" : ""} ${mod.value === 2 ? "locked" : ""}`}
      onPointerDown={(e) => {
        e.preventDefault();
        tick();
        const timer = window.setTimeout(() => {
          mod.value = 2;
          held.current = null;
        }, TAP_MS);
        held.current = { t: performance.now(), timer };
      }}
      onPointerUp={() => {
        if (!held.current) return;
        clearTimeout(held.current.timer);
        held.current = null;
        mod.value = mod.value ? 0 : 1;
      }}
    >
      {name}
    </button>
  );
}

function ExtraKeys() {
  if (!focused.value) return null;
  return (
    <>
      <div class="term-extra tile">
        <div class="term-rows">
          {ROWS.map((row, i) => (
            <div class="term-row" key={i}>
              {row.map((k) => (k === "ctrl" ? <Sticky key={k} name={k} mod={ctrl} /> : k === "alt" ? <Sticky key={k} name={k} mod={alt} /> : <Cap key={k.key} k={k} />))}
            </div>
          ))}
        </div>
      </div>
      <ClipPicker />
    </>
  );
}

// --- paste: the clipboard's recent copies as cards, in place of the keyboard -----------------------------------------
// (the board's paste UX: "tapping paste shows a CARD picker of clipboard history (recent copies as cards, in place of
// the keyboard), tap a card to insert - not a blind single-item paste")

/** The paste picker's cards while it shows: "loading" until the host answers; null: closed. */
const clips = signal<Clip[] | "loading" | null>(null);
/** The keyboard's height when last up (CSS px): the picker takes its place; [PICKER_PX] before it was ever up. */
let keyboardSeen = 0;
const PICKER_PX = 280;
/** A card's preview: its first lines, as many characters as a card shows. */
const PREVIEW_CHARS = 240;

/** The paste key: the picker opens (the keyboard goes, the cards come in its place), or closes (the keyboard back). */
function toggleClips() {
  if (clips.peek()) closeClips();
  else void openClips();
}

async function openClips() {
  const s = focusedSession();
  if (!s) return;
  clips.value = "loading";
  if (nativeTerms) void powos.term.focus!(s.id, false);
  else {
    s.term.blur();
    powos.keyboard.hide();
  }
  requestAnimationFrame(lift);
  // The phone keeps the history (ClipHistory.kt, the clipboard now first); elsewhere the clipboard now is the card.
  const list: Clip[] =
    (await powos.clipboard.history?.().catch(() => null)) ??
    [await readClip()].filter((t): t is string => !!t).map((text) => ({ text, at: Date.now() }));
  if (clips.peek() === "loading") clips.value = list;
  requestAnimationFrame(lift);
}

/** The picker closes; the focused terminal's keyboard comes back unless [keys] is false (it lets go). */
function closeClips(keys = true) {
  if (!clips.peek()) return;
  clips.value = null;
  const s = focusedSession();
  if (keys && s) {
    if (nativeTerms) void powos.term.focus!(s.id, true);
    else {
      s.term.focus();
      powos.keyboard.show("terminal");
    }
  }
  requestAnimationFrame(lift);
}

/** A card tapped: its text into the focused terminal (bracketed when the program asked), the keyboard back. */
function pasteClip(text: string) {
  const s = focusedSession();
  if (!s) return;
  tick();
  closeClips();
  if (nativeTerms) void powos.term.pasteText!(s.id, text);
  else s.term.paste(text);
}

function ClipPicker() {
  const c = clips.value;
  if (!c) return null;
  return (
    <div class="term-clips tile" style={{ height: `${keyboardSeen || PICKER_PX}px` }}>
      {c === "loading" ? (
        <div class="term-clip surface pending" />
      ) : c.length === 0 ? (
        <div class="term-clips-empty muted">Nothing copied yet</div>
      ) : (
        c.map((clip) => (
          <button class="term-clip surface" key={clip.at + clip.text.slice(0, 32)} onClick={() => pasteClip(clip.text)}>
            <span class="term-clip-text">{clip.text.slice(0, PREVIEW_CHARS)}</span>
            <span class="term-clip-at muted">{ago(clip.at / 1000)}</span>
          </button>
        ))
      )}
    </div>
  );
}

let extraKeys: HTMLDivElement | null = null;
function mountExtraKeys() {
  if (extraKeys) return;
  extraKeys = document.createElement("div");
  extraKeys.className = "term-extra-host";
  document.body.append(extraKeys);
  render(<ExtraKeys />, extraKeys);
}

// --- scrolling (PowTerm's: Termux's TerminalView onScroll / doScroll / onFling) ----------------------------------------

/** A finger on a focused terminal: where it is, the part of a row it moved that isn't scrolled yet, its last moves. */
interface Drag {
  y: number;
  y0: number;
  id: number;
  rest: number;
  moves: { y: number; t: number }[];
}

/** The moves the release velocity is read from (Android's VelocityTracker looks back ~100 ms). */
const VELOCITY_SAMPLES = 5;
const VELOCITY_WINDOW_MS = 100;
/** Termux's onFling: the fling runs in rows at a quarter of the finger's px/s. */
const FLING_SCALE = 0.25;
/** The fling's decay (its velocity falls by 1/e every [FLING_TAU_S]) and the speed it stops under (rows/s). */
const FLING_TAU_S = 0.12;
const FLING_MIN = 2;

const flings = new WeakMap<Session, number>();

/** The height of one of [s]'s rows (px): the screen's height over its rows, as the fit made them. */
function cellHeight(s: Session) {
  const scr = s.holder.querySelector<HTMLElement>(".xterm-screen");
  return (scr?.offsetHeight || s.holder.clientHeight) / s.term.rows || 16;
}

/**
 * Scrolls [rows] rows (positive: the finger went down, toward older lines) as Termux's doScroll, one row at a time:
 * the program's mouse wheel while it tracks the mouse (tmux's mouse: its history), an arrow key in the alternate screen
 * (a full-screen program), else the scrollback. A wheel event per row, in lines: xterm reports one wheel click per
 * event, and in pixels it counted a finger's small moves as a trackpad's (x0.3) - a drag scrolled a third of the way.
 */
function scrollRows(s: Session, rows: number, x: number, y: number) {
  const t = s.term;
  if (t.modes.mouseTrackingMode === "none" && t.buffer.active.type === "normal") {
    t.scrollLines(-rows);
    const b = t.buffer.active;
    s.held = b.viewportY < b.baseY ? b.viewportY : null;
    return;
  }
  const target = t.element?.querySelector(".xterm-screen");
  for (let i = 0; i < Math.abs(rows); i++)
    target?.dispatchEvent(new WheelEvent("wheel", { deltaY: rows > 0 ? -1 : 1, deltaMode: WheelEvent.DOM_DELTA_LINE, clientX: x, clientY: y, bubbles: true, cancelable: true }));
}

function stopFling(s: Session) {
  cancelAnimationFrame(flings.get(s) ?? 0);
  flings.delete(s);
}

/**
 * The release of [d] at [at] goes on scrolling (Termux's onFling): rows at a quarter of the finger's speed, slowing to
 * a stop; while the program tracks the mouse, at most half a screen (Termux's bound).
 */
function fling(s: Session, d: Drag, x: number, at: number) {
  const recent = d.moves.filter((m) => at - m.t <= VELOCITY_WINDOW_MS);
  if (recent.length < 2) return;
  const first = recent[0];
  const last = recent[recent.length - 1];
  const dt = (last.t - first.t) / 1000;
  if (dt <= 0) return;
  let v = ((last.y - first.y) / dt) * FLING_SCALE;
  if (Math.abs(v) < FLING_MIN) return;
  const bound = s.term.modes.mouseTrackingMode === "none" ? Infinity : Math.floor(s.term.rows / 2);
  let moved = 0;
  let rest = 0;
  let prev = performance.now();
  const step = (now: number) => {
    const sec = Math.max(0, (now - prev) / 1000);
    prev = now;
    rest += v * sec;
    v *= Math.exp(-sec / FLING_TAU_S);
    let rows = Math.trunc(rest);
    rows = Math.sign(rows) * Math.min(Math.abs(rows), bound - Math.abs(moved));
    if (rows) {
      rest -= rows;
      moved += rows;
      scrollRows(s, rows, x, d.y);
    }
    if (Math.abs(v) < FLING_MIN || Math.abs(moved) >= bound) return void flings.delete(s);
    flings.set(s, requestAnimationFrame(step));
  };
  stopFling(s);
  flings.set(s, requestAnimationFrame(step));
}

// --- the view ---------------------------------------------------------------------------------------------------------

export interface TerminalProps {
  /** The terminal's id: views naming the same one show one shell. */
  id: string;
  /** The widget it ends with, if any. */
  owner?: string | null;
  /** What it runs; null: PowOS's tmux picker (rooted mode), or a login shell. */
  command?: string | null;
  interactive?: boolean;
  fontSize?: number | null;
  textSize?: number | null;
  /** Focused as soon as its shell is up (a screen opened to type in). */
  focus?: boolean;
  /**
   * A drag scrolls it while it isn't focused too (a view-only session: its history is the scrollback, session.tsx), as
   * a focused one's; a tap still focuses it. Off for a home tile, whose drags are home's swipes.
   */
  scroll?: boolean;
  class?: string;
  style?: Record<string, string | number | undefined>;
}

export function TerminalView({ id, owner = null, command = null, interactive = true, fontSize = null, textSize = null, focus: autoFocus = false, scroll = false, class: cls, style }: TerminalProps) {
  const el = useRef<HTMLDivElement>(null);
  const screen = useRef<HTMLDivElement>(null);
  const view = useRef<View | null>(null);
  let s = sessions.get(id);
  if (!s) {
    s = new Session(id, owner, command);
    sessions.set(id, s);
  }
  const session = s;
  const status = session.status.value;
  const isFocused = focused.value != null && focused.value === view.current;

  useLayoutEffect(() => {
    const v: View = { el: el.current!, screen: screen.current!, interactive, fontSize, textSize, cut: 0, scroll };
    view.current = v;
    session.views.push(v);
    session.show();
    // Refits a frame later, and only on a new size: fit() inside the observer resized xterm's screen and canvas in the
    // same loop, and the WebGL addon's own observer on that canvas then re-fired - "ResizeObserver loop" on home (RO1).
    let seen = "", frame = 0;
    const ro = new ResizeObserver(([e]) => {
      const size = `${e.contentRect.width}x${e.contentRect.height}`;
      if (size === seen) return;
      seen = size;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => session.views[session.views.length - 1] === v && session.refit());
    });
    ro.observe(v.el);
    return () => {
      ro.disconnect();
      cancelAnimationFrame(frame);
      if (focused.value === v) release();
      session.views.splice(session.views.indexOf(v), 1);
      // This box may be about to hold ANOTHER session: the id prop changing (a desktop tab switch) keeps the same
      // <TerminalView> and the same elements, so this terminal's screen is taken out of it here. Left in, both
      // xterms stayed in the one box and drew over each other, letter on letter.
      if (session.holder.parentElement === v.screen) session.holder.remove();
      // The view under it shows the terminal again (a screen closed over its tile).
      session.show();
    };
  }, [session]);

  // Props that change: a new size shows at once; a new command is a new shell.
  useEffect(() => {
    const v = view.current!;
    Object.assign(v, { interactive, fontSize, textSize, scroll });
    session.owner = owner;
    if (session.command !== command) {
      session.command = command;
      session.start(true);
    } else if (session.status.value === "starting") session.start();
    session.show();
  }, [session, command, owner, interactive, fontSize, textSize, scroll]);

  useEffect(() => {
    if (autoFocus && status === "running" && interactive && view.current && focused.value !== view.current) focus(view.current);
  }, [autoFocus, status, interactive]);

  // Focused, its touches are the terminal's: kept from the home screen's swipes. A drag scrolls as PowTerm's (Termux's
  // TerminalView.onScroll/doScroll): a row per row the finger moved, then a fling on release ([scrollRows], [fling]).
  // A tap is a click (the browser's mouse events, which xterm reports to tmux).
  const drag = useRef<Drag | null>(null);
  // Two fingers pinch the text size (PowTerm's): a view at the terminal text size, not a tile's own.
  const fingers = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<number | null>(null);
  const spread = () => {
    const [a, b] = [...fingers.current.values()];
    return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
  };
  const dragStart = (e: PointerEvent) => {
    stopFling(session);
    if (e.pointerType !== "mouse") fingers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (fingers.current.size === 2 && view.current && atTerminalText(view.current)) {
      drag.current = null;
      pinch.current = spread();
      return;
    }
    drag.current = { y: e.clientY, y0: e.clientY, id: e.pointerId, rest: 0, moves: [{ y: e.clientY, t: e.timeStamp }] };
  };
  /** A finger of a pinch moved: a step of text size per 10% of scale. False: no pinch. */
  const pinchMove = (e: PointerEvent) => {
    if (fingers.current.has(e.pointerId)) fingers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch.current == null) return false;
    const d = spread();
    const scale = pinch.current ? d / pinch.current : 1;
    if (Math.abs(scale - 1) > PINCH_STEP) {
      pinch.current = d;
      void pinchText(scale > 1 ? 1 : -1);
    }
    return true;
  };
  const dragMove = (e: PointerEvent) => {
    if (pinchMove(e)) return;
    const d = drag.current;
    if (!d || d.id !== e.pointerId || e.pointerType === "mouse") return;
    d.rest += e.clientY - d.y;
    d.y = e.clientY;
    d.moves.push({ y: e.clientY, t: e.timeStamp });
    if (d.moves.length > VELOCITY_SAMPLES) d.moves.shift();
    const cell = cellHeight(session);
    const rows = Math.trunc(d.rest / cell);
    if (rows) {
      d.rest -= rows * cell;
      scrollRows(session, rows, e.clientX, e.clientY);
    }
  };
  /** The finger up: a fling if it moved; the drag it was, if any. */
  const dragEnd = (e: PointerEvent) => {
    fingers.current.delete(e.pointerId);
    if (pinch.current != null) {
      // The pinch ends with its last finger: neither finger is a tap or a fling.
      if (!fingers.current.size) pinch.current = null;
      drag.current = null;
      return null;
    }
    const d = drag.current;
    drag.current = null;
    if (d && d.id === e.pointerId && e.pointerType !== "mouse") fling(session, d, e.clientX, e.timeStamp);
    return d;
  };
  const focusedHandlers = {
    onPointerDown: (e: PointerEvent) => {
      e.stopPropagation();
      dragStart(e);
    },
    onPointerMove: dragMove,
    onPointerUp: (e: PointerEvent) => {
      const d = dragEnd(e);
      // A tap with the keyboard down (Back put it away in a screen) brings it back, as Termux's view does.
      if (d && Math.abs(e.clientY - d.y0) < SLOP && clips.peek()) closeClips();
      else if (d && Math.abs(e.clientY - d.y0) < SLOP && !extraKeysState.peek().keyboard) {
        session.term.focus();
        powos.keyboard.show("terminal");
      }
    },
    onPointerCancel: () => {
      drag.current = null;
      fingers.current.clear();
      pinch.current = null;
      stopFling(session);
    },
  };

  // Not focused: a tap focuses an interactive view (or restarts an ended one). The press isn't stopped, so the tile's
  // long press still lifts it; its mouse events are, so the tap that focuses isn't also a click in the terminal.
  const tap = useRef<{ x: number; y: number; t: number } | null>(null);
  const onTap = (then: () => void) => ({
    onPointerDown: (e: PointerEvent) => {
      e.preventDefault();
      tap.current = { x: e.clientX, y: e.clientY, t: performance.now() };
    },
    onPointerUp: (e: PointerEvent) => {
      const t = tap.current;
      tap.current = null;
      if (!t || performance.now() - t.t > TAP_MS || Math.hypot(e.clientX - t.x, e.clientY - t.y) >= SLOP) return;
      takeTap(e);
      then();
    },
  });
  // [scroll]: the cover's drags scroll it as a focused view's do (a view-only session's history, its scrollback).
  const scrolls = (h: { onPointerDown?: (e: PointerEvent) => void; onPointerUp?: (e: PointerEvent) => void }) =>
    !scroll
      ? h
      : {
          onPointerDown: (e: PointerEvent) => {
            e.preventDefault();
            h.onPointerDown?.(e);
            dragStart(e);
          },
          onPointerMove: dragMove,
          onPointerUp: (e: PointerEvent) => {
            dragEnd(e);
            h.onPointerUp?.(e);
          },
          onPointerCancel: () => {
            drag.current = null;
            fingers.current.clear();
            pinch.current = null;
            stopFling(session);
          },
        };

  return (
    <div
      ref={el}
      class={`term ${isFocused ? "focused" : ""} ${cls ?? ""}`}
      style={style}
      // Touch events stop here: xterm's own touch scrolling would scroll a second time.
      onTouchStartCapture={(e) => isFocused && e.stopPropagation()}
      onTouchMoveCapture={(e) => isFocused && e.stopPropagation()}
      // The right button is the terminal's own menu on a desktop ([deskMenu]); the host gives the page none.
      onContextMenu={desktop() ? (e: MouseEvent) => (e.preventDefault(), void deskMenu(session)) : undefined}
      {...(isFocused ? focusedHandlers : {})}
    >
      <div ref={screen} class="term-screen" />
      {status === "exited" && session.missing.value ? (
        <div class="term-cover term-note">{session.missing.value}</div>
      ) : status === "exited" ? (
        <div class="term-cover term-note" {...onTap(() => session.start(true))}>
          exited · {desktop() ? "click" : "tap"} to restart
        </div>
      ) : status === "starting" ? (
        <div class="term-cover term-note">starting…</div>
      ) : (
        !isFocused && <div class="term-cover" {...scrolls(interactive ? onTap(() => view.current && focus(view.current)) : {})} />
      )}
      {/* Over the covers: its buttons take the taps, the tile above it still reads. */}
      <TerminalLogin id={id} />
    </div>
  );
}
