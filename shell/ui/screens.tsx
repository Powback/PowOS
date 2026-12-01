/**
 * Settings and the screens it opens, full screen over home (screens.ts has which are open): style (the theme, its
 * backgrounds, icons, the terminal's font), the community themes, the widget store, Linux, coding agents, packages
 * (pacman and the AUR) and licenses - what the Compose launcher had as its own screens. Each draws the state the host
 * sends (ShellScreens.kt) and hands taps back to it; the work (installs, downloads, the theme) is the host's.
 *
 * Icon first: every screen, section and action is an icon (ui/icons.tsx) with a word, the settings hub a grid of them.
 */
import { LockEditor } from "./lockedit.tsx";
import { clockVars, loadLockFace, lockFace } from "./lockstyle.ts";
import type { ComponentChildren, FunctionComponent } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { powos } from "../bridge.ts";
import {
  act,
  closeScreen,
  closeScreens,
  type CodingAgent,
  type CodingState,
  type Job,
  type LicensesState,
  type LinuxScreenState,
  type LinuxStatus,
  openScreen,
  type PackagesState,
  type ScreenName,
  screens,
  screenTarget,
  setInnerBack,
  type JoinState,
  partOf,
  type PowosUpdates,
  type UpdateFailure,
  type SettingsState,
  type StoreState,
  type StoreWidget,
  type StyleState,
  type ThemesState,
  useScreen,
} from "../screens.ts";
import { Icon, type IconName } from "./icons.tsx";
import { PACK_INFO, PackBar, packAction, packCancellable, packFrees, packSize, packStatus, usePacks, type Pack, type PackStatus } from "./packs.tsx";
import { openApp } from "../apps/pages.ts";
import { mobileDockPlacement, unfoldedDockPlacement, desktopDockPlacement, dockAlign, searchSpot, validDockPosition, apps, ccV3, pullOverApps, pullPanels, separatePanels, speechEngine, chat, openPanel } from "../state.ts";
import { iconTint } from "./icontint.ts";
import { endFocus, focusModes, focusOn, pkgOfKey, startFocus, type FocusMode } from "./focus.ts";
import type { App, ApiActionRef, Automation, AutomationAction, AutomationTrigger } from "../types.ts";
import { DAYS, actionWords, automations, automationsHere, automationsLine, blankAutomation, lastRanLine, loadAutomations, saveAutomations, triggerWords } from "./automations.ts";
import { validDockAlign } from "./dockalign.ts";
import { UI_FONTS, uiFont } from "./uifont.ts";
import { type GlassMethod, glassMethod } from "./nativeglass.ts";
import { optimistic } from "./pending.tsx";
import { ALIGNS, alignChoice, anchorPull, type AlignMode, type AlignSurface } from "./align.ts";

/** "icon colours" options after "the apps'": theme hues, the accent. */
const TINTS = ["hue", "mono"];
import { azList, drawerRecents } from "./drawer.tsx";
import { PetToggle } from "./pet.tsx";
import { pickSearchSpot } from "./searchwidget.tsx";

/** Its touches are its own: home's swipes under it don't see them. */
const own = {
  onTouchStart: (e: TouchEvent) => e.stopPropagation(),
  onTouchMove: (e: TouchEvent) => e.stopPropagation(),
  onPointerDown: (e: PointerEvent) => e.stopPropagation(),
};

/** Search paths distinguish repeated controls such as left/right edge width. A disabled child reveals its parent. */
function settingElement(root: HTMLElement, target: string): HTMLElement | null {
  let current: HTMLElement | null = root;
  for (const part of target.split("/")) {
    const found: HTMLElement | undefined = [...current.querySelectorAll<HTMLElement>("[data-setting]")].find((e) => e.dataset.setting === part);
    if (!found) return current === root ? null : current;
    current = found;
  }
  return current;
}

/** A screen: back, its icon and title, [actions] at the far end; the body scrolls. */
function Frame({
  icon,
  title,
  actions,
  onBack,
  children,
}: {
  icon: IconName;
  title: string;
  actions?: ComponentChildren;
  /** What the back arrow closes, when not the screen (a page inside it). */
  onBack?: () => void;
  children: ComponentChildren;
}) {
  const body = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => body.current?.scrollTo(0, 0), [title]);
  useEffect(() => {
    const target = screenTarget.value;
    const root = body.current;
    if (!target || !root) return;
    let frame = 0;
    let highlighted: HTMLElement | null = null;
    const clear = () => { highlighted?.removeAttribute("data-search-highlight"); };
    const reveal = () => {
      const el = settingElement(root, target);
      if (!el) return;
      observer.disconnect();
      highlighted = el;
      el.dataset.searchHighlight = "true";
      const offset = el.getBoundingClientRect().top - root.getBoundingClientRect().top;
      root.scrollTop += offset - Math.max(0, (root.clientHeight - el.clientHeight) / 2);
      el.tabIndex = -1;
      el.focus({ preventScroll: true });
    };
    // Let child effects (theme strips, async settings state) finish before moving the settings scroller.
    const schedule = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(() => { frame = requestAnimationFrame(reveal); }); };
    const observer = new MutationObserver(schedule);
    observer.observe(root, { childList: true, subtree: true });
    root.addEventListener("pointerdown", clear, { once: true });
    schedule();
    return () => { observer.disconnect(); cancelAnimationFrame(frame); root.removeEventListener("pointerdown", clear); clear(); };
  }, [title, screenTarget.value]);
  return (
    <div class="scr tile sheet" {...own}>
      <header class="scr-top">
        <button type="button" class="scr-back" aria-label="back" onClick={() => (onBack ? onBack() : closeScreen())}>
          <Icon name="chevronLeft" size={26} />
        </button>
        <Icon name={icon} size={20} class="scr-icon" />
        <span class="scr-title">{title}</span>
        {actions}
      </header>
      <div class="scr-body" ref={body}>
        {children}
      </div>
    </div>
  );
}

/** An icon alone, with its word for screen readers and a long press's tooltip. */
function IconButton({ icon, label, onClick, tone }: { icon: IconName; label: string; onClick: () => void; tone?: "danger" | "muted" }) {
  return (
    <button type="button" class={`scr-iconbtn ${tone ?? ""}`} aria-label={label} title={label} onClick={onClick}>
      <Icon name={icon} size={22} />
    </button>
  );
}

/** An icon and a word, as a pill: an action on a row. */
function Action({
  icon,
  label,
  onClick,
  tone,
  disabled,
  setting,
}: {
  icon: IconName;
  label: string;
  onClick?: () => void;
  tone?: "danger" | "muted" | "primary";
  disabled?: boolean;
  /** Its name for the settings search's target (search.ts settingDestinations), when one opens on it. */
  setting?: string;
}) {
  return (
    <button type={onClick ? "button" : "submit"} class={`scr-act ${tone ?? ""}`} onClick={onClick} disabled={disabled} data-setting={setting}>
      <Icon name={icon} size={16} />
      <span>{label}</span>
    </button>
  );
}

function Section({ icon, title, actions, children }: { icon: IconName; title: string; actions?: ComponentChildren; children: ComponentChildren }) {
  return (
    <section class="scr-section" data-setting={title}>
      <h3 class="scr-heading">
        <Icon name={icon} size={16} />
        <span>{title}</span>
        {actions && <span class="scr-heading-actions">{actions}</span>}
      </h3>
      {children}
    </section>
  );
}

/** A job's last lines while it runs, or why it failed. */
function JobLog({ job, lines = 4 }: { job: Job; lines?: number }) {
  if (!job || !job.log.length) return null;
  const log = job.state === "failed" ? ["failed:", ...job.log] : job.log;
  return (
    <div class={`scr-log ${job.state === "failed" ? "failed" : ""}`}>
      {log.slice(-lines).map((l, i) => (
        <div key={i}>{l}</div>
      ))}
    </div>
  );
}

function Loading() {
  return <div class="scr-note muted">loading…</div>;
}

/** An on/off choice as a segmented control: the picked half fills with the accent. */
function Segmented({ options, picked, onPick }: { options: string[]; picked: number; onPick: (i: number) => void }) {
  return (
    <span class="scr-seg">
      {options.map((o, i) => (
        <button type="button" key={o} class={i === picked ? "on" : ""} onClick={() => onPick(i)}>
          {o}
        </button>
      ))}
    </span>
  );
}

/** One surface's alignment for one mode: top / middle / bottom. */
function AlignOption({ label, surface, mode }: { label: string; surface: AlignSurface; mode: AlignMode }) {
  const choice = alignChoice(surface, mode);
  return (
    <Option label={label}>
      <Segmented options={ALIGNS} picked={ALIGNS.indexOf(choice.value)} onPick={(i) => (choice.value = ALIGNS[i])} />
    </Option>
  );
}

/**
 * How the glass is drawn (the user 12-01: "let me toggle blur method in the settings"): the host's Style.GLASS_METHOD,
 * the modes nativeglass.ts already has. Optimistic: this page switches at once, the host is told after (and tells every
 * page); a refusal puts the old one back with why.
 */
const GLASS_CHOICES: [GlassMethod, string, string][] = [
  ["live", "live blur", "blurs what's behind each surface live, as it moves (the default)"],
  ["lens", "lens", "a copy of the wallpaper blurred once, with a lens edge: smoother when swiping pages"],
  ["lens-sharp", "lens (sharp)", "the lens over a sharper copy of the wallpaper: smoothest on swipes"],
  ["uvmap", "uv map", "the lens baked once per surface, colour bands split, over a tiny copy: lightest per frame"],
  ["simple", "simple", "one pre-blurred picture of the wallpaper, no live blur"],
];
function GlassOption() {
  const [failed, setFailed] = useState("");
  const pick = (m: GlassMethod) => {
    const was = glassMethod.value;
    if (m === was) return;
    optimistic(
      () => (setFailed(""), (glassMethod.value = m)),
      () => act("style", "glass", m),
      (e) => ((glassMethod.value = was), setFailed(`Couldn't switch the glass: ${e instanceof Error ? e.message : String(e)}`)),
    ).catch(() => {});
  };
  const now = GLASS_CHOICES.find(([m]) => m === glassMethod.value) ?? GLASS_CHOICES[0];
  return (
    <Option label="glass">
      <span class="scr-chips" role="radiogroup" aria-label="glass">
        {GLASS_CHOICES.map(([m, label]) => (
          <button type="button" key={m} role="radio" aria-checked={m === now[0]} data-glass={m} class={`scr-chip ${m === now[0] ? "on" : ""}`} onClick={() => pick(m)}>
            {label}
          </button>
        ))}
      </span>
      <div class={`scr-sub ${failed ? "" : "muted"} scr-glass-note`}>{failed || now[2]}</div>
    </Option>
  );
}

/** A labeled option row: the label, then its control. */
function Option({ label, children }: { label: string; children: ComponentChildren }) {
  return (
    <div class="scr-option" data-setting={label}>
      <span class="scr-option-label muted">{label}</span>
      <div class="scr-option-control">{children}</div>
    </div>
  );
}

const DOCK_SIDES = ["bottom", "left", "right"];
/** One mode's dock placement (state.ts dockMode): folded, unfolded or the desktop shell, each its own choice. */
function DockOption({ label, placement, fallback }: { label: string; placement: { value: string }; fallback: string }) {
  return (
    <Option label={label}>
      <Segmented options={DOCK_SIDES} picked={DOCK_SIDES.indexOf(validDockPosition(placement.value, fallback))} onPick={(i) => (placement.value = DOCK_SIDES[i])} />
    </Option>
  );
}

/** Home's search on [mode]'s screen: the bar, or the dock's round button (searchwidget.tsx pickSearchSpot). */
const SEARCH_SPOTS = ["dock", "bar"] as const;
function SearchOption({ label, mode }: { label: string; mode: "mobile" | "unfolded" }) {
  return (
    <Option label={label}>
      <Segmented options={["dock button", "bar"]} picked={SEARCH_SPOTS.indexOf(searchSpot[mode].value === "dock" ? "dock" : "bar")} onPick={(i) => void pickSearchSpot(mode, SEARCH_SPOTS[i])} />
    </Option>
  );
}

/** A text field that brings the keyboard up (the page asks for it: the WebView doesn't on its own). */
function Field({
  value,
  onInput,
  placeholder,
  icon = "magnify",
  autofocus,
}: {
  value: string;
  onInput: (v: string) => void;
  placeholder: string;
  icon?: IconName;
  autofocus?: boolean;
}) {
  const el = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (autofocus) {
      el.current?.focus();
      powos.keyboard.show();
    }
  }, []);
  return (
    <label class="scr-field">
      <Icon name={icon} size={18} />
      <input
        ref={el}
        value={value}
        placeholder={placeholder}
        autocomplete="off"
        autocapitalize="off"
        spellcheck={false}
        onInput={(e) => onInput((e.currentTarget as HTMLInputElement).value)}
        onFocus={() => powos.keyboard.show()}
      />
      {value && (
        <button type="button" class="scr-field-clear" aria-label="clear" onClick={() => onInput("")}>
          <Icon name="close" size={16} />
        </button>
      )}
    </label>
  );
}

/** A question over the screen: what's about to happen, and the two answers. */
function Confirm({
  title,
  text,
  yes,
  icon,
  danger,
  onYes,
  onNo,
}: {
  title: string;
  text: string;
  yes: string;
  icon: IconName;
  danger?: boolean;
  onYes: () => void;
  onNo: () => void;
}) {
  useEffect(() => {
    setInnerBack(onNo);
    return () => setInnerBack(null);
  }, []);
  return (
    <div class="scr-scrim" onClick={(e) => e.target === e.currentTarget && onNo()}>
      <div class="scr-confirm tile sheet pop">
        <div class={`scr-confirm-title ${danger ? "danger" : ""}`}>{title}</div>
        <div class="scr-confirm-text muted">{text}</div>
        <div class="scr-confirm-do">
          <Action icon="close" label="cancel" tone="muted" onClick={onNo} />
          <Action icon={icon} label={yes} tone={danger ? "danger" : "primary"} onClick={onYes} />
        </div>
      </div>
    </div>
  );
}

const ago = (ms: number) => {
  const minutes = Math.floor((Date.now() - ms) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)}h ago`;
  return `${Math.floor(minutes / (24 * 60))}d ago`;
};

const size = (bytes: number) => (bytes >= 2 ** 30 ? `${(bytes / 2 ** 30).toFixed(1)} GB` : `${Math.floor(bytes / 2 ** 20)} MB`);

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

// --- settings

/** Where Linux stands, in a line (the hub's tile, the screens that need it). */
function linuxLine(l: LinuxStatus | undefined, powosSession: boolean) {
  switch (l?.state) {
    case "installed":
      return "installed";
    case "installing":
      return `installing${l.progress != null ? ` ${Math.round(l.progress * 100)}%` : ""}`;
    case "failed":
      return "setup stopped · retry";
    case "removing":
      return "removing…";
    case "checking":
    case undefined:
      return "…";
    default:
      return powosSession ? "optional Arch, beside PowOS's own" : "not installed · Arch for terminal apps and agents";
  }
}

/** What the card says now: a job, a check, the ship service (rooted), an error, else the last result. */
function updatesLine(u: NonNullable<SettingsState["updates"]>, checking: boolean) {
  if (u.job?.state === "working") return "updating…";
  if (checking) return "checking…";
  if (u.powos?.via === "ship") return "kept current by your PowStation (ship service)";
  if (u.checked == null) return "not checked yet";
  if (u.error) return u.error;
  return u.powos ? powosResult(u.powos, u.checked) : archResult(u.packages, u.tools, u.checked);
}

/** A phone's last run: what waits on a tap, else its result. */
const powosResult = (p: PowosUpdates, checked: number) => p.waiting[0] ?? `${p.summary ?? "up to date"} · checked ${ago(checked)}`;

/** Omalauncher's Arch: the pending packages and tools. */
const archResult = (packages: string[], tools: string[], checked: number) =>
  packages.length + tools.length === 0
    ? `up to date · checked ${ago(checked)}`
    : [packages.length ? plural(packages.length, "package") : "", tools.join(", ")].filter(Boolean).join(" · ");

/** A tap's "checking…" at once, until the host says it checks (or 15 s): [asked, ask]. */
function useAsked(checking: boolean): [boolean, () => void] {
  const [asked, setAsked] = useState(false);
  useEffect(() => { if (checking) setAsked(false); }, [checking]);
  useEffect(() => {
    if (!asked) return;
    const t = window.setTimeout(() => setAsked(false), 15_000);
    return () => clearTimeout(t);
  }, [asked]);
  return [asked, () => setAsked(true)];
}

/** "update all" (Arch's pending), else "check for updates" - none while it works or on a rooted phone. */
function UpdatesAction({ u, busy, check }: { u: NonNullable<SettingsState["updates"]>; busy: boolean; check: () => void }) {
  if (busy || u.powos?.via === "ship") return null;
  if (u.packages.length + u.tools.length > 0) return <Action icon="trayArrowDown" label="update all" tone="primary" onClick={() => act("settings", "update")} />;
  return <Action icon="refresh" label="check for updates" tone="muted" setting="check for updates" onClick={check} />;
}

/**
 * Settings' "system updates", at the top of the page: on a phone PowOS's own run (the app, the home screen, Linux -
 * PowosUpdates.kt), what it keeps current and "check for updates" (found by the search too: the owner, 11-14, "theres
 * no setting like that"); without PowOS, Omalauncher's Arch packages. A tap reads as checking at once (optimistic).
 */
function Updates({ u }: { u: NonNullable<SettingsState["updates"]> }) {
  const [asked, ask] = useAsked(u.checking);
  const p = u.powos;
  const working = u.job?.state === "working";
  const checking = u.checking || asked;
  const pending = !working && !checking && (u.packages.length + u.tools.length > 0 || !!p?.waiting.length);
  const versions = p ? [`app ${p.app}`, p.shell ? `home screen ${p.shell}` : ""].filter(Boolean).join(" · ") : "";
  return (
    <div class="scr-card tile" data-setting="system updates">
      <div class="scr-row">
        <Icon name="update" size={22} class="scr-row-icon" />
        <div class="scr-row-text">
          <div>system updates</div>
          <div class={`scr-sub ${pending ? "accent" : "muted"}`}>{updatesLine(u, checking)}</div>
          {versions && <div class="scr-sub muted">{versions}</div>}
        </div>
        <UpdatesAction u={u} busy={working || checking} check={() => (ask(), act("settings", "check"))} />
      </div>
      <JobLog job={u.job} />
      {!!p?.failures?.length && <UpdateFailures list={p.failures} />}
    </div>
  );
}

/**
 * The packages the last runs couldn't install, each with its reason and when it's tried again (11-25 S25: a
 * notification said only that some Linux updates failed). The failure notification's tap opens Settings here.
 */
function UpdateFailures({ list }: { list: UpdateFailure[] }) {
  const when = (next: number) => {
    const m = Math.round((next * 1000 - Date.now()) / 60_000);
    return next <= 0 || m <= 0 ? "tried again on the next check" : m < 60 ? `tried again in ${m} min` : `tried again in ${Math.round(m / 60)} h`;
  };
  return (
    <div class="scr-log failed" data-setting="update failures">
      {list.map((f) => (
        <div key={f.package}>
          {f.package === "[powos]" ? "PowOS packages" : f.package}: {f.reason} · {when(f.next)}
          {f.tries > 1 ? ` · ${f.tries} tries` : ""}
        </div>
      ))}
    </div>
  );
}

/**
 * Settings' "AI" tile: how PowOS AI is signed in (Chat.auth). The user's own Claude login: Sign out (a second tap
 * confirms; Claude Code's own logout in the image). Not signed in: to the AI page's Sign in to Claude. The owner's fleet
 * endpoint: said, nothing to do here.
 */
function useAiTile(): [IconName, string, string, () => void] {
  const [confirm, setConfirm] = useState(false);
  useEffect(() => {
    if (!confirm) return;
    const t = window.setTimeout(() => setConfirm(false), 3000);
    return () => clearTimeout(t);
  }, [confirm]);
  const auth = chat.value.auth;
  if (auth === "login")
    return ["accountCircleOutline", "AI", confirm ? "tap again to sign out of Claude" : "signed in to Claude · sign out", () => (confirm ? (setConfirm(false), void powos.ai.signOut?.()) : setConfirm(true))];
  if (auth === "install") return ["accountCircleOutline", "AI", "Claude isn't installed · install Claude", () => (closeScreens(), openPanel("ai"))];
  if (auth === "relogin") return ["accountCircleOutline", "AI", "Claude sign-in needed · log in", () => (closeScreens(), openPanel("ai"))];
  if (auth === "signin") return ["accountCircleOutline", "AI", "not signed in · sign in to Claude", () => (closeScreens(), openPanel("ai"))];
  return ["accountCircleOutline", "AI", auth === "endpoint" ? "this device's Claude endpoint" : "PowOS AI's Claude account", () => (closeScreens(), openPanel("ai"))];
}

/**
 * Dictation's engine: a tap cycles it - streamed to the GPU voice agent (the default), stt.pow's requests, the phone's
 * own (GpuSpeech.kt SpeechEngines).
 */
function voiceTile(): [IconName, string, string, () => void] {
  const line =
    speechEngine.value === "ondevice" ? "transcription: on the phone" : speechEngine.value === "gpu-http" ? "transcription: GPU (stt.pow requests)" : "transcription: GPU (streaming)";
  const next = () => (speechEngine.value = speechEngine.value === "ondevice" ? "gpu" : speechEngine.value === "gpu-http" ? "ondevice" : "gpu-http");
  return ["microphoneOutline", "voice", line, next];
}

function SettingsScreen() {
  const s = useScreen<SettingsState>("settings");
  const ai = useAiTile();
  const installed = s?.linux.state === "installed";
  const needs = (name: ScreenName) => () => openScreen(installed ? name : "linux");
  const tiles: [IconName, string, string, () => void][] = [
    // Joined to the owner's hub or on its own (JoinScreen): Leave and Join live there.
    ["vpn", "powstation", joinLine(s?.join), () => openScreen("join")],
    ["palette", "style", s?.theme ?? "theme, background, icons", () => openScreen("style")],
    // Home's own choices (style screen's "home" section): where the dock and the search sit - found from here too.
    ["apps", "home", "dock and search: bar or dock button", () => openScreen("style", "home")],
    // Another device's home + pinned dock onto this one (homeimport.ts): the Devices app's Import on a paired device.
    ["cellphoneScreenshot", "import home", "home and dock from your other device", () => (closeScreens(), openApp("local.devices"))],
    ["storefrontOutline", "widget store", "widgets for home", () => openScreen("store")],
    ["penguin", "linux", linuxLine(s?.linux, s?.powos ?? false), () => openScreen("linux")],
    ai,
    ["robotOutline", "coding agents", installed ? (s?.agent ? `default: ${s.agent}` : "Claude Code, OpenCode, …") : "needs linux", needs("coding")],
    ["packageVariant", "packages", installed ? "pacman and the AUR" : "needs linux", needs("aur")],
    ["harddisk", "storage", "PowOS parts: gaming, apps, languages", () => openScreen("storage")],
    // Passwords and passkeys: PowPass fills apps and Chrome (its own autofill + passkey provider); the tap picks it.
    ["keyVariant", "passwords", s?.passwords?.line ?? "passwords and passkeys", () => act("settings", "passwords")],
    ["cellphoneCog", "android settings", "the phone's own", () => act("settings", "android")],
    ["arrowLeft", "gestures", "edge gestures, quick tools", () => openScreen("gestures")],
    ["robotOutline", "automations", automationsLine(), () => openScreen("automations")],
    ["lockOutline", "lock screen", "clock, background, glance, shortcuts", () => openScreen("lockscreen")],
    ["minusCircleOutline", "focus", focusOn.value ? `${focusOn.value.label.toLowerCase()} on` : "modes: which apps get through", () => openScreen("focus")],
    voiceTile(),
    ["scaleBalance", "licenses", "open source in PowOS", () => openScreen("licenses")],
  ];
  return (
    <Frame icon="cogOutline" title="settings">
      {s?.setup && (
        <div class="scr-card tile">
          <div class="scr-row">
            <Icon name={s.setup.state === "failed" ? "alertCircleOutline" : "update"} size={22} class="scr-row-icon" />
            <div class="scr-row-text">{s.setup.state === "working" ? `updating the system: ${s.setup.action.toLowerCase()}…` : "a system update didn't finish"}</div>
            {s.setup.state === "failed" && <Action icon="refresh" label="retry" onClick={() => act("settings", "retryUpdates")} />}
          </div>
          <JobLog job={s.setup} />
        </div>
      )}
      {s?.updates && <Updates u={s.updates} />}
      <div class="scr-grid">
        {tiles.map(([icon, title, sub, open]) => (
          <button type="button" key={title} class="scr-tile tile" data-setting={title} onClick={open}>
            <Icon name={icon} size={30} class="scr-tile-icon" />
            <span class="scr-tile-title">{title}</span>
            <span class="scr-tile-sub muted">{sub}</span>
          </button>
        ))}
      </div>
      {s && <div class="scr-note muted">PowOS {s.version}</div>}
    </Frame>
  );
}

// --- style

function InstallStatus({ i, onClear }: { i: StyleState["installing"]; onClear: () => void }) {
  if (!i) return null;
  if (i.state === "running") return <div class="scr-note accent">installing {i.name}… {i.megabytes} MB</div>;
  return (
    <button type="button" class="scr-note danger" onClick={onClear}>
      install failed: {i.message} <Icon name="close" size={14} />
    </button>
  );
}

/** A strip that scrolls sideways, the picked item in view as it opens. */
function Strip({ children, picked }: { children: ComponentChildren; picked: string | null }) {
  const el = useRef<HTMLDivElement>(null);
  useEffect(() => {
    el.current?.querySelector<HTMLElement>(".on")?.scrollIntoView({ inline: "center", block: "nearest" });
  }, [picked]);
  return (
    <div class="scr-strip" ref={el}>
      {children}
    </div>
  );
}

function StyleScreen() {
  const s = useScreen<StyleState>("style");
  const [url, setUrl] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  if (!s) {
    return (
      <Frame icon="palette" title="style">
        <Loading />
      </Frame>
    );
  }
  const current = s.themes.find((t) => t.name === s.current);
  const install = (e: Event) => {
    e.preventDefault();
    if (!url?.trim()) return;
    act("style", "install", url.trim());
    setUrl(null);
    powos.keyboard.hide();
  };
  return (
    <Frame icon="palette" title="style">
      <Section
        icon="palette"
        title="theme"
        actions={
          <>
            <IconButton icon="web" label="community themes" onClick={() => openScreen("themes")} />
            <IconButton icon="github" label="install from GitHub" onClick={() => setUrl(url === null ? "" : null)} />
          </>
        }
      >
        {url !== null && (
          <form class="scr-inline" onSubmit={install}>
            <Field value={url} onInput={setUrl} placeholder="github.com/owner/repo" icon="github" autofocus />
            <Action icon="trayArrowDown" label="install" tone="primary" />
          </form>
        )}
        {url !== null && <div class="scr-note muted">A theme's GitHub repo. It replaces an installed theme of the same name.</div>}
        <InstallStatus i={s.installing} onClear={() => act("style", "clearError")} />
        {!s.complete && (
          <div class="scr-card tile">
            <div class="scr-row">
              <Icon name="trayArrowDown" size={22} class="scr-row-icon" />
              <div class="scr-row-text scr-sub">
                {s.download.partial ? "Omarchy's other themes are downloading from github.com/omacom/omarchy (~70 MB)." : "Omarchy's themes aren't here yet: github.com/omacom/omarchy (~70 MB)."}
              </div>
              {s.download.state === "running" ? (
                <span class="accent scr-sub">{s.download.megabytes} MB</span>
              ) : (
                <Action icon={s.download.state === "failed" ? "refresh" : "trayArrowDown"} label={s.download.state === "failed" ? "retry" : "download"} onClick={() => act("style", "download")} />
              )}
            </div>
            {s.download.state === "failed" && <div class="scr-log failed">{s.download.message}</div>}
          </div>
        )}
        <Strip picked={s.current}>
          {s.themes.map((t) => (
            <button
              type="button"
              key={t.name}
              class={`scr-theme ${t.name === s.current ? "on" : ""}`}
              style={{ background: t.colors.background, color: t.colors.foreground }}
              onClick={() => act("style", "apply", t.name)}
            >
              <img src={t.preview} alt="" loading="lazy" />
              <span class="scr-theme-name">
                <span>{t.title}</span>
                <span class="scr-dots">
                  {["accent", "red", "green", "yellow"].map((k) => (
                    <i key={k} style={{ background: t.colors[k] ?? "gray" }} />
                  ))}
                </span>
              </span>
            </button>
          ))}
        </Strip>
        {s.own && current && (
          <div class="scr-row">
            <Icon name={s.source ? "github" : "pencilOutline"} size={18} class="muted" />
            <span class="scr-row-text muted scr-ellipsis">{s.source ?? "your own theme"}</span>
            {s.source && <IconButton icon="update" label="update" onClick={() => act("style", "update", current.name)} />}
            <IconButton icon="deleteOutline" label="remove" tone="danger" onClick={() => setRemoving(true)} />
          </div>
        )}
      </Section>
      {current && (
        <Section icon="wallpaper" title="background">
          <Strip picked={s.background}>
            {s.backgrounds.map((b) => (
              <button type="button" key={b.name} class={`scr-thumb ${b.name === s.background ? "on" : ""}`} onClick={() => act("style", "background", b.name)}>
                <img src={b.image} alt="" loading="lazy" />
              </button>
            ))}
            <button type="button" class="scr-thumb add" aria-label="add an image" onClick={() => act("style", "addImage")}>
              <Icon name="imagePlusOutline" size={28} />
            </button>
          </Strip>
          <button type="button" class={`scr-row scr-wallpaper ${s.liveWallpaper ? "done" : ""}`} disabled={s.liveWallpaper} onClick={() => act("style", "liveWallpaper")}>
            <Icon name={s.liveWallpaper ? "checkCircleOutline" : "cellphoneCog"} size={20} class="scr-row-icon" />
            <span class="scr-row-text scr-sub">
              {s.liveWallpaper ? "Android's wallpaper and system colors follow the theme (system colors after the screen turns off)" : "use as Android's wallpaper and system colors"}
            </span>
          </button>
        </Section>
      )}
      <Section icon="apps" title="home">
        <DockOption label="folded dock position" placement={mobileDockPlacement} fallback="bottom" />
        <DockOption label="unfolded dock position" placement={unfoldedDockPlacement} fallback="bottom" />
        <DockOption label="desktop dock position" placement={desktopDockPlacement} fallback="left" />
        {/* A side dock's pinned apps at its foot (thumb reach) with the recents above, or at its top (ui/dockalign.ts). */}
        <Option label="side dock alignment">
          <Segmented options={["top", "bottom"]} picked={validDockAlign(dockAlign.value) === "top" ? 0 : 1} onPick={(i) => (dockAlign.value = i === 0 ? "top" : "bottom")} />
        </Option>
        <SearchOption label="folded search" mode="mobile" />
        <SearchOption label="unfolded search" mode="unfolded" />
        <Option label="swipe up from the left: PowOS AI">
          <Segmented options={["on", "off"]} picked={pullPanels.value === "on" ? 0 : 1} onPick={(i) => (pullPanels.value = i === 0 ? "on" : "off")} />
        </Option>
        <Option label="swipe up from a bottom corner over apps: apps, PowOS AI">
          <Segmented options={["on", "off"]} picked={pullOverApps.value === "on" ? 0 : 1} onPick={(i) => (pullOverApps.value = i === 0 ? "on" : "off")} />
        </Option>
        <Option label="recent apps in the drawer">
          <Segmented options={["on", "off"]} picked={drawerRecents.value === "on" ? 0 : 1} onPick={(i) => (drawerRecents.value = i === 0 ? "on" : "")} />
        </Option>
        <Option label="separate notifications & controls">
          <Segmented options={["on", "off"]} picked={separatePanels.value === "on" ? 0 : 1} onPick={(i) => (separatePanels.value = i === 0 ? "on" : "off")} />
        </Option>
        <Option label="control center">
          <Segmented options={["simple", "classic"]} picked={ccV3.value === "v3" ? 0 : 1} onPick={(i) => (ccV3.value = i === 0 ? "v3" : "classic")} />
        </Option>
        {/* The pet (ui/pet.tsx; also `powos pet on|off`): off by default - off, it shows and runs nothing. */}
        <PetToggle
          render={(on, set) => (
            <Option label="pet">
              <Segmented options={["on", "off"]} picked={on ? 0 : 1} onPick={(i) => set(i === 0)} />
            </Option>
          )}
        />
      </Section>
      {/* The theme's alignment (ui/align.ts): each surface top / middle / bottom, folded and unfolded, applied at once. */}
      <Section icon="tuneVariant" title="alignment">
        {(["unfolded", "folded"] as AlignMode[]).flatMap((m) =>
          ([["launcher", "launcher"], ["shade", "notifications"], ["control", "control center"]] as [AlignSurface, string][]).map(([sf, name]) => (
            <AlignOption key={`${sf}.${m}`} label={`${m} ${name}`} surface={sf} mode={m} />
          )),
        )}
        {/* The shade and control center open around where the pull started (default off: muscle memory, the user 11-01). */}
        <Option label="open where the finger starts">
          <Segmented options={["on", "off"]} picked={anchorPull.value === "on" ? 0 : 1} onPick={(i) => (anchorPull.value = i === 0 ? "on" : "")} />
        </Option>
      </Section>
      {/* The theme's UI font (ui/uifont.ts): every UI text at once; code, terminals and logs stay monospace. */}
      <Section icon="formatFont" title="font">
        <Option label="font">
          <Segmented options={["UI (default)", "Mono"]} picked={UI_FONTS.indexOf(uiFont.value)} onPick={(i) => (uiFont.value = UI_FONTS[i])} />
        </Option>
      </Section>
      <Section icon="apps" title="icons">
        {/* The page's own (ui/icontint.ts): each icon redrawn once - its hues the theme's, all the accent - or as drawn. */}
        <Option label="icon colours">
          <Segmented options={["the apps'", "theme hues", "accent"]} picked={TINTS.indexOf(iconTint.value) + 1} onPick={(i) => (iconTint.value = TINTS[i - 1] ?? "")} />
        </Option>
        {s.glass != null && <GlassOption />}
        {s.flags.map((f) => (
          <Option key={f.key} label={f.label}>
            <Segmented options={[f.on, f.off]} picked={f.value ? 0 : 1} onPick={(i) => act("style", "flag", [f.key, i === 0])} />
          </Option>
        ))}
      </Section>
      {/* Tried out before they're defaults: each off until turned on here (search: "experimental"). */}
      <Section icon="tuneVariant" title="experimental">
        <Option label="A-Z bar: the letter's apps as a list">
          <Segmented options={["on", "off"]} picked={azList.value === "on" ? 0 : 1} onPick={(i) => (azList.value = i === 0 ? "on" : "")} />
        </Option>
      </Section>
      {s.terminal && (
        <Section icon="console" title="terminal">
          <Option label="font">
            <span class="scr-chips">
              {s.terminal.families.map((f) => (
                <button type="button" key={f} class={`scr-chip ${f === s.terminal!.family ? "on" : ""}`} onClick={() => act("style", "font", f)}>
                  {f}
                </button>
              ))}
            </span>
          </Option>
          <Option label="text">
            <Segmented options={s.terminal.presets.map((p) => p.label)} picked={s.terminal.presets.findIndex((p) => p.value === s.terminal!.text)} onPick={(i) => act("style", "text", s.terminal!.presets[i].value)} />
          </Option>
          <div class="scr-note muted">
            terminals opened from now on · {s.terminal.size} pt · {s.terminal.columns} columns in portrait
          </div>
        </Section>
      )}
      <div class="scr-note muted">more, like the bar's colors: {s.styleFile}</div>
      {removing && current && (
        <Confirm
          title={`remove ${current.title.toLowerCase()}?`}
          text={s.builtIn ? "Your changes to it go; Omarchy's version stays." : "It's deleted from the phone and from Linux."}
          yes="remove"
          icon="deleteOutline"
          danger
          onNo={() => setRemoving(false)}
          onYes={() => {
            setRemoving(false);
            act("style", "remove", current.name);
          }}
        />
      )}
    </Frame>
  );
}

// --- community themes

function ThemesScreen() {
  const s = useScreen<ThemesState>("themes");
  const [q, setQ] = useState("");
  const [confirm, setConfirm] = useState<ThemesState["entries"][number] | null>(null);
  const query = q.trim().toLowerCase();
  const shown = (s?.entries ?? []).filter((e) => !query || e.title.toLowerCase().includes(query) || e.repo.toLowerCase().includes(query));
  const running = s?.installing?.state === "running";
  return (
    <Frame icon="web" title="community themes" actions={<IconButton icon="refresh" label="refresh" onClick={() => act("themes", "refresh")} />}>
      <Field value={q} onInput={setQ} placeholder={`search ${s?.entries.length ?? ""} themes`} />
      <button type="button" class="scr-note muted scr-link" onClick={() => act("themes", "page")}>
        made by the community, listed on omarchy.org/themes · installed from GitHub <Icon name="openInNew" size={12} />
      </button>
      {s && <InstallStatus i={s.installing} onClear={() => act("style", "clearError")} />}
      {!s || (s.loading && !s.entries.length) ? (
        <Loading />
      ) : s.error && !s.entries.length ? (
        <div class="scr-note danger">{s.error}</div>
      ) : (
        s.entries.length > 0 && !shown.length && <div class="scr-note muted">nothing matches "{q.trim()}"</div>
      )}
      <div class="scr-cards">
        {shown.map((e) => (
          <button
            type="button"
            key={e.repo}
            class={`scr-card-pick tile ${e.inUse ? "on" : ""}`}
            onClick={() => {
              if (e.installedAs) act("style", "apply", e.installedAs);
              else if (!running) setConfirm(e);
            }}
          >
            <img src={e.image} alt="" loading="lazy" class="scr-shot" />
            <span class="scr-card-name">{e.title}</span>
            <span class={`scr-sub ${e.running ? "accent" : e.installedAs ? "green" : "muted"} scr-ellipsis`}>
              {e.running ? "installing…" : e.inUse ? "✓ in use" : e.installedAs ? "✓ installed" : e.repo.replace("github.com/", "")}
            </span>
          </button>
        ))}
      </div>
      {confirm && (
        <Confirm
          title={`install ${confirm.title.toLowerCase()}?`}
          text={
            `From ${confirm.repo}. Linux gets its colors and wallpapers, not its scripts or terminal configs.` +
            (confirm.replaces?.startsWith("own:")
              ? ` It replaces your ${confirm.replaces.slice(4)}.`
              : confirm.replaces
                ? ` It goes over Omarchy's ${confirm.replaces.slice(8)}; removing it brings that back.`
                : "")
          }
          yes="install"
          icon="trayArrowDown"
          onNo={() => setConfirm(null)}
          onYes={() => {
            setConfirm(null);
            act("themes", "install", confirm.url);
          }}
        />
      )}
    </Frame>
  );
}

// --- widget store

const ALL = "all";
const OTHER = "other";
const INSTALLED = "installed";

function widgetStatus(e: StoreWidget, linux: boolean): [string, string] {
  if (e.busy) return [e.busy, "accent"];
  if (e.update) return ["update available", "accent"];
  if (e.installed) return ["✓ installed", "green"];
  if (!e.supported) return ["needs a newer launcher", "danger"];
  if (!linux && e.needsLinux) return ["needs linux", "muted"];
  return [`${e.category ?? OTHER}${e.size ? ` · ${e.size}` : ""}`, "muted"];
}

function WidgetPage({ s, e, onBack }: { s: StoreState; e: StoreWidget; onBack: () => void }) {
  useEffect(() => {
    setInnerBack(onBack);
    return () => setInnerBack(null);
  }, [e.id]);
  const message = s.message?.id === e.id ? s.message.text : null;
  return (
    <Frame icon="storefrontOutline" title={e.name} onBack={onBack}>
      {e.preview && <img class="scr-preview" src={e.preview} alt="" />}
      <div class="scr-sub muted">
        {e.category ?? OTHER} · {e.author} · v{e.version} · {e.license}
        {e.size ? ` · ${e.size}` : ""}
      </div>
      <div class="scr-text">{e.description}</div>
      <div class="scr-row">
        {e.busy ? (
          <span class="accent">{e.busy}</span>
        ) : !e.supported ? (
          <span class="danger scr-sub">needs a newer launcher (owl {e.owl}); update PowOS to install it</span>
        ) : e.update ? (
          <Action icon="update" label={`update ${e.installed} → ${e.version}`} tone="primary" onClick={() => act("store", "install", e.id)} />
        ) : e.installed ? (
          <span class="green">✓ on your home screen</span>
        ) : (
          <Action icon="plus" label={`add to page ${s.page}`} tone="primary" onClick={() => act("store", "install", e.id)} />
        )}
      </div>
      {message && <div class="scr-note danger">{message}</div>}
      {!s.linux && e.needsLinux && <div class="scr-note muted">needs Linux: it runs commands in Arch, so it waits as a placeholder until you install Linux in settings</div>}
      <div class="scr-sub">installs packages: {e.requires || "none"}</div>
      {e.changed && <div class="scr-sub danger">its commands or packages changed since the version you approved</div>}
      <div class="scr-sub">{e.commands.length ? "runs these commands in Arch:" : "runs no commands"}</div>
      {e.commands.map((c, i) => (
        <pre key={i} class="scr-code">
          {c}
        </pre>
      ))}
    </Frame>
  );
}

function StoreScreen() {
  const s = useScreen<StoreState>("store");
  const [q, setQ] = useState("");
  const [tab, setTab] = useState(ALL);
  const [open, setOpen] = useState<string | null>(null);
  const page = s && open ? s.entries.find((e) => e.id === open) : null;
  if (s && page) return <WidgetPage s={s} e={page} onBack={() => setOpen(null)} />;
  const entries = s?.entries ?? [];
  const installed = entries.filter((e) => e.installed);
  const updates = installed.filter((e) => e.update).length;
  const tabs: [string, number][] = [[ALL, entries.length]];
  for (const c of s?.categories ?? []) {
    const n = entries.filter((e) => e.category === c).length;
    if (n) tabs.push([c, n]);
  }
  const others = entries.filter((e) => !e.category).length;
  if (others) tabs.push([OTHER, others]);
  if (installed.length) tabs.push([INSTALLED, installed.length]);
  const query = q.trim().toLowerCase();
  const shown = entries
    .filter((e) => (tab === ALL ? true : tab === INSTALLED ? !!e.installed : tab === OTHER ? !e.category : e.category === tab))
    .filter((e) => !query || [e.name, e.description, e.author, e.category ?? ""].some((t) => t.toLowerCase().includes(query)));
  return (
    <Frame icon="storefrontOutline" title="widget store" actions={<IconButton icon="refresh" label="refresh" onClick={() => act("store", "refresh")} />}>
      <Field value={q} onInput={setQ} placeholder={`search ${entries.length} widgets`} />
      <div class="scr-chips scroll">
        {tabs.map(([name, n]) => (
          <button type="button" key={name} class={`scr-chip ${tab === name ? "on" : ""}`} onClick={() => setTab(name)}>
            {name} {n}
            {name === INSTALLED && updates > 0 ? ` · ${updates}↑` : ""}
          </button>
        ))}
      </div>
      {s && tab === ALL && !query && (
        <Section icon="console" title="built in">
          <button type="button" class="scr-card tile scr-builtin" onClick={() => act("store", "terminal").then(() => closeScreen("store"))}>
            <div class="scr-row">
              <Icon name="console" size={22} class="scr-row-icon" />
              <div class="scr-row-text">
                <div>terminal</div>
                <div class="scr-sub muted">6x4 · a shell in ~ · add as many as you like; tap one to type</div>
              </div>
              <Icon name="plus" size={20} class="accent" />
            </div>
          </button>
          {s.builtIn.map((a) => (
            <button type="button" key={a.bin} class="scr-card tile scr-builtin" disabled={a.added} onClick={() => act("store", "agent", a.bin).then(() => closeScreen("store"))}>
              <div class="scr-row">
                <Icon name="robotOutline" size={22} class="scr-row-icon" />
                <div class="scr-row-text">
                  <div>{a.name}</div>
                  <div class="scr-sub muted">6x6 · runs {a.bin} in ~ · {a.description}</div>
                </div>
                {a.added ? <span class="scr-sub muted">on home</span> : <Icon name="plus" size={20} class="accent" />}
              </div>
            </button>
          ))}
        </Section>
      )}
      <div class="scr-note muted">reviewed widgets from github.com/{s?.repo ?? ""}</div>
      {!s || (s.loading && !entries.length) ? (
        <Loading />
      ) : s.error && !entries.length ? (
        <div class="scr-note danger">{s.error}</div>
      ) : !entries.length ? (
        <div class="scr-note muted">no widgets yet</div>
      ) : (
        !shown.length && <div class="scr-note muted">nothing matches "{q.trim()}"</div>
      )}
      <div class="scr-cards">
        {shown.map((e) => {
          const [status, tone] = widgetStatus(e, s!.linux);
          return (
            <button type="button" key={e.id} class="scr-card-pick tile" onClick={() => setOpen(e.id)}>
              {e.preview ? <img src={e.preview} alt="" loading="lazy" class="scr-widget" /> : <span class="scr-widget empty muted">{e.name}</span>}
              <span class="scr-card-name scr-ellipsis">{e.name}</span>
              <span class={`scr-sub ${tone} scr-ellipsis`}>{status}</span>
            </button>
          );
        })}
      </div>
    </Frame>
  );
}

// --- linux

function LinuxProgress({ s }: { s: LinuxScreenState }) {
  const l = s.linux;
  const failed = l.state === "failed";
  const current = l.stage ?? 0;
  return (
    <>
      <div class={`scr-big ${failed ? "danger" : ""}`}>{failed ? "setup stopped" : "setting up linux"}</div>
      <div class="scr-stages">
        {s.stages.map((label, i) => {
          // The agents stage is left out of [stages] without agents to install; it's the last either way.
          const status = i < current ? "done" : i > current ? "pending" : failed ? "failed" : "running";
          return (
            <div key={label} class={`scr-stage ${status}`}>
              <Icon name={status === "done" ? "check" : status === "failed" ? "alertCircleOutline" : status === "running" ? "refresh" : "minusCircleOutline"} size={18} />
              <div>
                <div>{label}</div>
                {i === current && l.step && <div class="scr-sub muted">{l.step}</div>}
                {i === current && l.progress != null && (
                  <div class="scr-bar">
                    <i style={{ width: `${Math.round(l.progress * 100)}%` }} />
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
      {failed && <Action icon="refresh" label="try again" tone="primary" onClick={() => act("linux", "retry")} />}
      <JobLog job={{ state: failed ? "failed" : "working", action: "", log: l.log ?? [] }} lines={6} />
      {!failed && <div class="scr-note muted">You can close this; setup keeps going in the background.</div>}
    </>
  );
}

function LinuxOffer({ s }: { s: LinuxScreenState }) {
  const [picked, setPicked] = useState<string[]>(s.agents.length ? [s.agents[0].bin] : []);
  const toggle = (bin: string) => setPicked(picked.includes(bin) ? picked.filter((b) => b !== bin) : [...picked, bin]);
  return (
    <>
      <div class="scr-big">arch linux, optional</div>
      <div class="scr-text muted">
        {s.powos ? "PowOS's own Linux runs your PowOS apps already. This is a separate Arch inside the app: " : ""}
        Linux apps, terminal widgets, coding agents, pacman and Files. About 1 GB to download; installs in the background.
      </div>
      <Action icon="trayArrowDown" label={picked.length ? `install linux and ${plural(picked.length, "agent")}` : "install linux"} tone="primary" onClick={() => act("linux", "install", picked)} />
      <Section icon="robotOutline" title="coding agents to install with it">
        {s.agents.map((a) => (
          <button type="button" key={a.bin} class={`scr-card tile scr-pick ${picked.includes(a.bin) ? "on" : ""}`} onClick={() => toggle(a.bin)}>
            <div class="scr-row">
              <Icon name={picked.includes(a.bin) ? "checkCircleOutline" : "minusCircleOutline"} size={20} class="scr-row-icon" />
              <div class="scr-row-text">
                <div>{a.name}</div>
                <div class="scr-sub muted">{a.description}</div>
              </div>
            </div>
          </button>
        ))}
      </Section>
    </>
  );
}

function LinuxScreen() {
  const s = useScreen<LinuxScreenState>("linux");
  const [confirm, setConfirm] = useState(false);
  let body: ComponentChildren;
  switch (s?.linux.state) {
    case undefined:
    case "checking":
      body = <Loading />;
      break;
    case "none":
      body = <LinuxOffer s={s} />;
      break;
    case "installing":
    case "failed":
      body = <LinuxProgress s={s} />;
      break;
    case "removing":
      body = <div class="scr-note accent">removing linux…</div>;
      break;
    case "installed": {
      const gpu = s.gpu;
      const gpuJob = gpu?.job;
      body = (
        <>
          <div class="scr-card tile">
            <div class="scr-row">
              <Icon name="penguin" size={22} class="scr-row-icon" />
              <div class="scr-row-text">
                <div>arch linux</div>
                <div class="scr-sub muted">installed · {s.size != null ? size(s.size) : "measuring…"}</div>
              </div>
            </div>
          </div>
          {gpu && (
            <div class="scr-card tile">
              <div class="scr-row">
                <Icon name="chip" size={22} class="scr-row-icon" />
                <div class="scr-row-text">
                  <div>gpu acceleration</div>
                  <div class={`scr-sub ${gpu.active ? "green" : "muted"}`}>
                    {gpuJob?.state === "working"
                      ? `${gpuJob.action}…`
                      : gpu.active
                        ? `on · ${gpu.device ?? "GPU"} · for apps opened from now on`
                        : gpu.wanted && gpuJob?.state === "failed"
                          ? "off: the GPU failed its check after a system update"
                          : gpu.wanted
                            ? "on · waiting for its check"
                            : gpuJob?.state === "failed"
                              ? "the GPU failed its check; apps stay in software"
                              : "experimental · faster OpenGL and Vulkan apps and games; terminal apps don't change"}
                  </div>
                </div>
                {gpuJob?.state !== "working" &&
                  (gpu.wanted ? (
                    <>
                      {gpuJob?.state === "failed" && <IconButton icon="refresh" label="retry" onClick={() => act("linux", "gpu", true)} />}
                      <Action icon="close" label="turn off" tone="danger" onClick={() => act("linux", "gpu", false)} />
                    </>
                  ) : (
                    <Action icon="play" label="turn on" onClick={() => act("linux", "gpu", true)} />
                  ))}
              </div>
              <JobLog job={gpuJob ?? null} />
            </div>
          )}
          <Action icon="deleteOutline" label="remove linux" tone="danger" onClick={() => setConfirm(true)} />
        </>
      );
      break;
    }
  }
  return (
    <Frame icon="penguin" title="linux">
      {body}
      {confirm && (
        <Confirm
          title="remove linux?"
          text="Deletes Linux apps, coding agents, packages and everything in /root, like Downloads. Themes, wallpapers, widgets and your home screen stay."
          yes="remove"
          icon="deleteOutline"
          danger
          onNo={() => setConfirm(false)}
          onYes={() => {
            setConfirm(false);
            act("linux", "remove");
          }}
        />
      )}
    </Frame>
  );
}

// --- coding agents

function AgentRow({ a, isDefault }: { a: CodingAgent; isDefault: boolean }) {
  const working = a.job?.state === "working";
  return (
    <div class="scr-card tile">
      <div class="scr-row">
        <Icon name="robotOutline" size={22} class="scr-row-icon" />
        <div class="scr-row-text">
          <div>
            {a.name}
            {isDefault && <span class="accent"> · default</span>}
          </div>
          <div class="scr-sub muted">{a.description}</div>
        </div>
        {working ? (
          <span class="accent scr-sub">{(a.job as { action: string }).action}…</span>
        ) : a.installed ? (
          <>
            <IconButton icon={isDefault ? "star" : "starOutline"} label="make default" onClick={() => act("coding", "choose", a.bin)} />
            <IconButton icon="deleteOutline" label="remove" tone="danger" onClick={() => act("coding", "remove", a.bin)} />
            <Action
              icon="play"
              label="open"
              tone="primary"
              onClick={() => {
                act("coding", "open", a.bin);
                closeScreen("coding");
              }}
            />
          </>
        ) : (
          <Action icon="trayArrowDown" label="install" onClick={() => act("coding", "install", a.bin)} />
        )}
      </div>
      <JobLog job={a.job} />
    </div>
  );
}

/** For a screen that needs Linux, without it: what it needs, and the way there. */
function NeedsLinux({ l }: { l: LinuxStatus }) {
  return (
    <div class="scr-card tile">
      <div class="scr-row">
        <Icon name="penguin" size={22} class="scr-row-icon" />
        <div class="scr-row-text scr-sub">this needs Linux (the app's Arch): {linuxLine(l, false)}</div>
        <Action icon="chevronRight" label="linux" onClick={() => openScreen("linux")} />
      </div>
    </div>
  );
}

function CodingScreen() {
  const s = useScreen<CodingState>("coding");
  return (
    <Frame icon="robotOutline" title="coding agents">
      <div class="scr-note muted">Installed with mise, like Omarchy. Logins open in your browser; paste keys with the keyboard's clipboard.</div>
      {!s ? <Loading /> : s.linux.state !== "installed" && <NeedsLinux l={s.linux} />}
      {s?.agents.map((a) => (
        <AgentRow key={a.bin} a={a} isDefault={s.default === a.bin} />
      ))}
    </Frame>
  );
}

// --- packages

function PackagesScreen() {
  const s = useScreen<PackagesState>("aur");
  const [q, setQ] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const query = q ?? s?.query ?? "";
  const list = s?.packages ?? [];
  const status = !s || s.searching ? (query.trim() ? "searching…" : "loading…") : !query.trim() ? `installed (${list.length})` : !list.length ? "no packages match" : plural(list.length, "result");
  return (
    <Frame icon="packageVariant" title="packages">
      <Field
        value={query}
        onInput={(v) => {
          setQ(v);
          act("aur", "query", v);
        }}
        placeholder="search packages"
      />
      <div class="scr-note muted">
        Arch Linux ARM packages via pacman, and the AUR via yay. Installing also updates the system, so it can take a while. AUR packages are user-submitted and built on the device: check
        their PKGBUILD on aur.archlinux.org first.
      </div>
      {s && s.linux.state !== "installed" && <NeedsLinux l={s.linux} />}
      <div class="scr-note muted">{status}</div>
      {list.map((p) => {
        const working = p.job?.state === "working";
        return (
          <div key={`${p.repo}/${p.name}`} class="scr-card tile">
            <div class="scr-row">
              <Icon name="packageVariant" size={20} class="scr-row-icon" />
              <div class="scr-row-text">
                <div>
                  {p.name} <span class="scr-sub muted">{[p.repo, p.version].filter(Boolean).join(" ")}</span>
                </div>
                {p.description && <div class="scr-sub muted scr-clamp">{p.description}</div>}
              </div>
              {working ? (
                <span class="accent scr-sub">{(p.job as { action: string }).action}…</span>
              ) : p.installed && p.core ? (
                <span class="muted scr-sub">required</span>
              ) : p.installed && confirming === p.name ? (
                <Action
                  icon="deleteOutline"
                  label="confirm"
                  tone="danger"
                  onClick={() => {
                    setConfirming(null);
                    act("aur", "remove", p.name);
                  }}
                />
              ) : p.installed ? (
                <IconButton icon="deleteOutline" label="remove (it also removes dependencies nothing else uses)" tone="danger" onClick={() => setConfirming(p.name)} />
              ) : (
                <Action icon="trayArrowDown" label="install" onClick={() => act("aur", "install", p.name)} />
              )}
            </div>
            <JobLog job={p.job} />
          </div>
        );
      })}
    </Frame>
  );
}

// --- licenses

function License({ c }: { c: LicensesState["components"][number] }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState<string | null>(null);
  useEffect(() => {
    if (open && text == null && c.license !== "public-domain") act("licenses", "text", c.license).then((t) => setText((t as string) ?? ""));
  }, [open]);
  return (
    <div class="scr-card tile">
      <button type="button" class="scr-row" onClick={() => setOpen(!open)}>
        <Icon name="scaleBalance" size={20} class="scr-row-icon" />
        <div class="scr-row-text">
          <div>{c.name}</div>
          <div class="scr-sub muted">
            {c.license} · {c.use}
          </div>
        </div>
        <Icon name={open ? "chevronLeft" : "chevronRight"} size={20} class={`accent ${open ? "scr-rot" : ""}`} />
      </button>
      {open && (
        <div class="scr-license">
          <div class="scr-sub">{c.notice}</div>
          <div class="scr-row">
            <Action icon="openInNew" label="website" onClick={() => act("licenses", "open", c.url)} />
            {c.source && <Action icon="github" label="source code" onClick={() => act("licenses", "open", c.source)} />}
          </div>
          {text && <pre class="scr-code muted">{text}</pre>}
        </div>
      )}
    </div>
  );
}

// --- storage

/** A pack's line under its name: the live state while something happens, else installed-or-not and its size. */
function packLine(p: Pack, st: PackStatus) {
  const tone = st.failed ? "danger" : st.busy ? "accent" : p.installed ? "green" : "muted";
  return <div class={`scr-sub ${tone}`}>{st.busy || st.failed ? st.text : `${st.text} · ${packSize(p)}`}</div>;
}

/** Add (or try again) / remove; cancel while it downloads or unpacks, none while it's removed. */
function PackButton({ p, st, onRemove }: { p: Pack; st: PackStatus; onRemove: () => void }) {
  if (packCancellable(p)) return <Action icon="close" label="cancel" tone="muted" onClick={() => packAction(p.name, "cancel")} />;
  if (st.busy) return null;
  if (p.installed) return <Action icon="deleteOutline" label="remove" tone="danger" onClick={onRemove} />;
  return <Action icon={st.failed ? "refresh" : "trayArrowDown"} label={st.failed ? "try again" : "add"} tone="primary" onClick={() => packAction(p.name, "add")} />;
}

/** One pack: what it is, its size, its live state, add / remove. */
function PackRow({ p }: { p: Pack }) {
  const [title, what] = PACK_INFO[p.name] ?? [p.name, ""];
  const st = packStatus(p);
  const [confirm, setConfirm] = useState(false);
  return (
    <div class="scr-card tile">
      <div class="scr-row">
        <Icon name={p.name === "gaming" ? "gamepad" : "harddisk"} size={22} class="scr-row-icon" />
        <div class="scr-row-text">
          <div>{title}</div>
          <div class="scr-sub muted">{what}</div>
          {packLine(p, st)}
          {st.busy && <PackBar progress={st.progress} />}
        </div>
        <PackButton p={p} st={st} onRemove={() => setConfirm(true)} />
      </div>
      {confirm && (
        <Confirm
          title={`remove ${title}?`}
          text={`Frees about ${packFrees(p)}. You can add it again here.`}
          yes="remove"
          icon="deleteOutline"
          danger
          onYes={() => {
            setConfirm(false);
            packAction(p.name, "remove");
          }}
          onNo={() => setConfirm(false)}
        />
      )}
    </div>
  );
}

function StorageScreen() {
  const packs = usePacks();
  return (
    <Frame icon="harddisk" title="storage">
      {packs == null ? (
        <Loading />
      ) : packs.length ? (
        <>
          <div class="scr-note muted">PowOS starts small; add the parts you want. Each one downloads once and can be removed again.</div>
          {packs.map((p) => (
            <PackRow key={p.name} p={p} />
          ))}
        </>
      ) : (
        <div class="scr-note muted">Everything of PowOS is installed on this phone.</div>
      )}
    </Frame>
  );
}

function LicensesScreen() {
  const s = useScreen<LicensesState>("licenses");
  return (
    <Frame icon="scaleBalance" title="licenses">
      {!s ? (
        <Loading />
      ) : (
        <>
          <div class="scr-note muted">PowOS {s.version}, built on Omalauncher (© 2026 Simon Schubert). It includes the open source software below.</div>
          {s.components.map((c) => (
            <License key={c.name} c={c} />
          ))}
        </>
      )}
    </Frame>
  );
}

// --- gestures: edge gestures (EdgeGestures.kt reads what this keeps: the store's edgeGestures, EdgeConfig.kt's shape)

type EdgeSide = { on: boolean; top: number; bottom: number; width: number; actions: Record<string, string> };
type EdgeSettings = { on: boolean; handles: boolean; sensitivity: "low" | "normal" | "high"; left: EdgeSide; right: EdgeSide };

const EDGE_KEYS = ["short.straight", "short.up", "short.down", "long.straight", "long.up", "long.down"] as const;
const EDGE_GESTURES: Record<(typeof EDGE_KEYS)[number], [string, IconName]> = {
  "short.straight": ["swipe in", "arrowLeft"],
  "short.up": ["swipe in and up", "arrowUp"],
  "short.down": ["swipe in and down", "arrowDown"],
  "long.straight": ["swipe in and hold", "arrowLeft"],
  "long.up": ["in and up, hold", "arrowUp"],
  "long.down": ["in and down, hold", "arrowDown"],
};
/** The actions, as EdgeGestures.kt runs them; "app:<package>" opens that app. */
const EDGE_ACTIONS: [string, string][] = [
  ["quicktools", "quick tools"],
  ["back", "back"],
  ["home", "home"],
  ["recents", "recent apps"],
  ["previous", "previous app"],
  ["notifications", "notifications"],
  ["control", "control center"],
  ["assistant", "assistant"],
  ["drawer", "app drawer"],
  ["playpause", "play / pause"],
  ["app", "an app"],
  ["none", "nothing"],
];
// The defaults EdgeConfig.kt has: the right edge on (in and up: Quick Tools, straight in still Back), the left off.
const EDGE_DEFAULTS: EdgeSettings = {
  on: true,
  handles: true,
  sensitivity: "normal",
  right: {
    on: true,
    top: 0.5,
    bottom: 1,
    width: 18,
    actions: { "short.straight": "back", "short.up": "quicktools", "short.down": "notifications", "long.straight": "previous", "long.up": "quicktools", "long.down": "control" },
  },
  left: {
    on: false,
    top: 0.5,
    bottom: 1,
    width: 18,
    actions: { "short.straight": "back", "short.up": "back", "short.down": "back", "long.straight": "previous", "long.up": "home", "long.down": "recents" },
  },
};
const EDGE_SPANS: [string, number][] = [
  ["lower third", 0.67],
  ["lower half", 0.5],
  ["lower ⅔", 0.33],
  ["whole edge", 0.08],
];
const EDGE_WIDTHS: [string, number][] = [
  ["thin", 12],
  ["normal", 18],
  ["wide", 28],
];

function edgeMerged(saved: Partial<EdgeSettings> | null): EdgeSettings {
  const side = (d: EdgeSide, s?: Partial<EdgeSide>): EdgeSide => ({ ...d, ...s, actions: { ...d.actions, ...s?.actions } });
  return { ...EDGE_DEFAULTS, ...saved, left: side(EDGE_DEFAULTS.left, saved?.left), right: side(EDGE_DEFAULTS.right, saved?.right) };
}

function edgeActionLabel(a: string) {
  if (a.startsWith("app:")) {
    const pkg = a.slice(4);
    return apps.value.find((x) => x.kind === "android" && x.key.slice(2).split("/")[0] === pkg)?.label ?? pkg;
  }
  return EDGE_ACTIONS.find(([k]) => k === a)?.[1] ?? a;
}

function EdgeSideSection({ name, s, set }: { name: "left" | "right"; s: EdgeSide; set: (s: EdgeSide) => void }) {
  const [open, setOpen] = useState<string | null>(null);
  const [picking, setPicking] = useState<string | null>(null);
  const span = EDGE_SPANS.reduce((best, x) => (Math.abs(x[1] - s.top) < Math.abs(best[1] - s.top) ? x : best));
  const width = EDGE_WIDTHS.reduce((best, x) => (Math.abs(x[1] - s.width) < Math.abs(best[1] - s.width) ? x : best));
  const androidApps = apps.value.filter((a) => a.kind === "android" && !a.work && !a.clone);
  return (
    <Section icon={name === "right" ? "arrowLeft" : "arrowRight"} title={`${name} edge`}>
      <Option label="handle">
        <Segmented options={["on", "off"]} picked={s.on ? 0 : 1} onPick={(i) => set({ ...s, on: i === 0 })} />
      </Option>
      {s.on && (
        <>
          <Option label="where">
            <span class="scr-chips">
              {EDGE_SPANS.map(([label, top]) => (
                <button type="button" key={label} class={`scr-chip ${span[0] === label ? "on" : ""}`} onClick={() => set({ ...s, top, bottom: 1 })}>
                  {label}
                </button>
              ))}
            </span>
          </Option>
          <Option label="width">
            <Segmented options={EDGE_WIDTHS.map(([l]) => l)} picked={EDGE_WIDTHS.indexOf(width)} onPick={(i) => set({ ...s, width: EDGE_WIDTHS[i][1] })} />
          </Option>
          {EDGE_KEYS.map((k) => {
            const [label, icon] = EDGE_GESTURES[k];
            const action = s.actions[k] ?? "none";
            return (
              <div key={k} class="scr-edge-gesture">
                <button type="button" class="scr-row" data-setting={label} onClick={() => (setOpen(open === k ? null : k), setPicking(null))}>
                  <Icon name={icon} size={18} class={`scr-row-icon ${name === "left" && icon === "arrowLeft" ? "flip" : ""}`} />
                  <span class="scr-row-text">{label}</span>
                  <span class="scr-edge-action">{edgeActionLabel(action)}</span>
                </button>
                {open === k && (
                  <span class="scr-chips scr-edge-picks">
                    {EDGE_ACTIONS.map(([a, l]) => (
                      <button
                        type="button"
                        key={a}
                        class={`scr-chip ${(a === "app" ? action.startsWith("app:") : action === a) ? "on" : ""}`}
                        onClick={() => {
                          if (a === "app") return setPicking(k);
                          set({ ...s, actions: { ...s.actions, [k]: a } });
                          setOpen(null);
                        }}
                      >
                        {l}
                      </button>
                    ))}
                  </span>
                )}
                {open === k && picking === k && (
                  <span class="scr-chips scr-edge-picks">
                    {androidApps.map((app) => {
                      const pkg = app.key.slice(2).split("/")[0];
                      return (
                        <button
                          type="button"
                          key={app.key}
                          class={`scr-chip ${action === `app:${pkg}` ? "on" : ""}`}
                          onClick={() => {
                            set({ ...s, actions: { ...s.actions, [k]: `app:${pkg}` } });
                            setOpen(null);
                            setPicking(null);
                          }}
                        >
                          {app.label}
                        </button>
                      );
                    })}
                  </span>
                )}
              </div>
            );
          })}
        </>
      )}
    </Section>
  );
}

function GesturesScreen() {
  const [c, setC] = useState<EdgeSettings | null>(null);
  useEffect(() => {
    powos.store.get<Partial<EdgeSettings>>("edgeGestures").then(
      (saved) => setC(edgeMerged(saved)),
      () => setC(edgeMerged(null)),
    );
  }, []);
  if (!c) return <Frame icon="arrowLeft" title="gestures"><Loading /></Frame>;
  const save = (next: EdgeSettings) => {
    setC(next);
    powos.store.set("edgeGestures", next);
  };
  return (
    <Frame icon="arrowLeft" title="gestures">
      <Section icon="arrowLeft" title="edge gestures">
        <div class="scr-note muted">Swipe in from a handle on the screen's edge: a short swipe, or one held still at its end, straight in or diagonally up or down. Above the handles the edges stay Android's back swipe.</div>
        <Option label="edge gestures">
          <Segmented options={["on", "off"]} picked={c.on ? 0 : 1} onPick={(i) => save({ ...c, on: i === 0 })} />
        </Option>
        {c.on && (
          <>
            <Option label="show handles">
              <Segmented options={["on", "off"]} picked={c.handles ? 0 : 1} onPick={(i) => save({ ...c, handles: i === 0 })} />
            </Option>
            <Option label="sensitivity">
              <Segmented options={["low", "normal", "high"]} picked={["low", "normal", "high"].indexOf(c.sensitivity)} onPick={(i) => save({ ...c, sensitivity: (["low", "normal", "high"] as const)[i] })} />
            </Option>
          </>
        )}
      </Section>
      {c.on && (
        <>
          <EdgeSideSection name="right" s={c.right} set={(right) => save({ ...c, right })} />
          <EdgeSideSection name="left" s={c.left} set={(left) => save({ ...c, left })} />
        </>
      )}
    </Frame>
  );
}

// --- lock screen: the face's edit (lockedit.tsx), with its clock as a preview

function LockScreenSettings() {
  useEffect(loadLockFace, []);
  const now = new Date();
  return (
    <Frame icon="lockOutline" title="lock screen">
      <div class="scr-note muted">
        Also from the lock screen itself: once your fingerprint or face has unlocked the phone, touch and hold the lock
        screen. The clock style is the always-on display's and StandBy's too.
      </div>
      <div class="lock-preview" data-lockwall={lockFace.value.wall}>
        <div class="lock-time" style={clockVars(lockFace.value)}>
          {String(now.getHours()).padStart(2, "0")}:{String(now.getMinutes()).padStart(2, "0")}
        </div>
      </div>
      <LockEditor />
    </Frame>
  );
}

// --- focus: the modes (ui/focus.ts) and the apps each lets through

/** Android's apps by package (a work profile's twin once). */
function appsByPkg(): Map<string, App> {
  const byPkg = new Map<string, App>();
  for (const a of apps.value) {
    const p = a.kind === "android" ? pkgOfKey(a.key) : null;
    if (p && !byPkg.has(p)) byPkg.set(p, a);
  }
  return byPkg;
}

function FocusScreen() {
  const [adding, setAdding] = useState<string | null>(null);
  const byPkg = appsByPkg();
  return (
    <Frame icon="minusCircleOutline" title="focus">
      <div class="scr-note muted">
        A focus mode turns on Do not disturb and lets only its apps through (alarms and calls always). The others are held: no
        sound, no banner, one digest card at the top of your notifications - shown when you want, and still there when the
        mode ends. Turn one on from the control center's focus tile (a long press picks the mode).
      </div>
      {focusModes.value.map((m) => (
        <FocusModeSection key={m.id} m={m} byPkg={byPkg} adding={adding === m.id} setAdding={(a) => setAdding(a ? m.id : null)} />
      ))}
    </Frame>
  );
}

/** One mode: on/off, its allowed apps (a tap lets one wait again), "allow an app" opening the installed ones. */
function FocusModeSection({ m, byPkg, adding, setAdding }: { m: FocusMode; byPkg: Map<string, App>; adding: boolean; setAdding: (a: boolean) => void }) {
  const isOn = focusOn.value?.id === m.id;
  const known = byPkg.size > 0;
  const allowed = m.allow.filter((p) => !known || byPkg.has(p));
  const setAllow = (allow: string[]) => (focusModes.value = focusModes.value.map((x) => (x.id === m.id ? { ...x, allow } : x)));
  const sorted = [...byPkg.entries()].filter(([p]) => !m.allow.includes(p)).sort((a, b) => a[1].label.localeCompare(b[1].label));
  const toggle = <Action icon={isOn ? "close" : "check"} label={isOn ? "turn off" : "turn on"} tone={isOn ? "primary" : undefined} onClick={() => (isOn ? endFocus() : startFocus(m.id))} />;
  return (
    <Section icon={m.icon} title={m.label.toLowerCase()} actions={toggle}>
      <div class="scr-focus-apps">
        {allowed.length === 0 && <span class="muted scr-note">nothing gets through</span>}
        {allowed.map((p) => {
          const a = byPkg.get(p);
          return (
            <button type="button" key={p} class="scr-focus-app" aria-label={`let ${a?.label ?? p} wait too`} onClick={() => setAllow(m.allow.filter((x) => x !== p))}>
              {a && <img src={a.icon} alt="" />}
              <span>{a?.label ?? p}</span>
              <Icon name="close" size={14} />
            </button>
          );
        })}
        {known && (
          <button type="button" class={`scr-focus-app add ${adding ? "on" : ""}`} onClick={() => setAdding(!adding)}>
            <Icon name="plus" size={16} />
            <span>allow an app</span>
          </button>
        )}
      </div>
      {adding && (
        <div class="scr-focus-pick">
          {sorted.map(([p, a]) => (
            <button type="button" key={p} class="scr-focus-app" onClick={() => setAllow([...m.allow, p])}>
              <img src={a.icon} alt="" />
              <span>{a.label}</span>
            </button>
          ))}
        </div>
      )}
    </Section>
  );
}

// --- automations: "when X, do Y" (ui/automations.ts; the phone's app runs them, Automations.kt)

function AutomationsScreen() {
  const [editing, setEditing] = useState<Automation | null>(null);
  const [err, setErr] = useState("");
  useEffect(() => void loadAutomations(), []);
  const byPkg = appsByPkg();
  const appName = (p: string) => byPkg.get(p)?.label ?? p;
  if (!automationsHere)
    return (
      <Frame icon="robotOutline" title="automations">
        <div class="scr-note muted">Automations run in PowOS's phone app. This device's PowOS can't run them yet.</div>
      </Frame>
    );
  const save = (list: Automation[]) => saveAutomations(list).then(() => setErr(""), (e) => setErr(String(e?.message ?? e)));
  if (editing)
    return (
      <AutomationEditor
        a={editing}
        byPkg={byPkg}
        onBack={() => setEditing(null)}
        onSave={(a) => {
          const list = automations.value.some((x) => x.id === a.id) ? automations.value.map((x) => (x.id === a.id ? a : x)) : [...automations.value, a];
          void save(list);
          setEditing(null);
        }}
        onDelete={() => {
          void save(automations.value.filter((x) => x.id !== editing.id));
          setEditing(null);
        }}
      />
    );
  return (
    <Frame icon="robotOutline" title="automations" actions={<Action icon="plus" label="new" onClick={() => setEditing(blankAutomation())} />}>
      <div class="scr-note muted">
        When something happens - a time, a place, an app, the charger, a Bluetooth device - your actions run, with PowOS closed and after a restart.
      </div>
      {err && <div class="scr-note danger">{err}</div>}
      {automations.value.length === 0 && <div class="scr-note muted">none yet</div>}
      {automations.value.map((a) => (
        <div key={a.id} class={`scr-auto ${a.on ? "" : "off"}`} data-automation={a.id}>
          <button type="button" class="scr-auto-body" onClick={() => setEditing(a)}>
            <span class="scr-auto-name">{a.name || triggerWords(a.trigger, appName)}</span>
            <span class="muted">
              {triggerWords(a.trigger, appName)} → {a.actions.map((x) => actionWords(x, appName)).join(", ") || "nothing"}
            </span>
            <span class="muted scr-auto-last" data-last-ran={a.lastRan ?? ""}>{lastRanLine(a)}</span>
          </button>
          <Segmented options={["off", "on"]} picked={a.on ? 1 : 0} onPick={(i) => void save(automations.value.map((x) => (x.id === a.id ? { ...x, on: i === 1 } : x)))} />
        </div>
      ))}
    </Frame>
  );
}

const TRIGGER_KINDS: AutomationTrigger["kind"][] = ["time", "place", "app", "charger", "bluetooth"];
const ACTION_KINDS: { kind: AutomationAction["kind"]; label: string; make: () => AutomationAction }[] = [
  { kind: "notify", label: "notify", make: () => ({ kind: "notify", title: "Automation", text: "" }) },
  { kind: "open", label: "open", make: () => ({ kind: "open", target: "" }) },
  { kind: "toggle", label: "switch", make: () => ({ kind: "toggle", what: "dnd", on: true }) },
  { kind: "focus", label: "focus", make: () => ({ kind: "focus", mode: "dnd" }) },
  { kind: "appapi", label: "App API", make: () => ({ kind: "appapi", app: "", action: "" }) },
];

function newTrigger(kind: AutomationTrigger["kind"]): AutomationTrigger {
  switch (kind) {
    case "time":
      return { kind, at: "08:00", days: [] };
    case "place":
      return { kind, when: "arrive", lat: 0, lng: 0, radius: 100, label: "" }; // one of the radius choices (PlaceTrigger)
    case "app":
      return { kind, pkg: "" };
    case "charger":
      return { kind, when: "connected" };
    case "bluetooth":
      return { kind, when: "connected", device: "" };
  }
}

/** A plain text / time input in the settings' field look. */
function Input({ value, onInput, placeholder, type = "text" }: { value: string; onInput: (v: string) => void; placeholder?: string; type?: string }) {
  return (
    <input
      class="scr-auto-input"
      type={type}
      value={value}
      placeholder={placeholder}
      autocomplete="off"
      onInput={(e) => onInput((e.currentTarget as HTMLInputElement).value)}
      onFocus={() => powos.keyboard.show()}
    />
  );
}

function DayPicker({ days, onPick }: { days: number[]; onPick: (d: number[]) => void }) {
  return (
    <span class="scr-seg">
      {DAYS.map((d, i) => (
        <button type="button" key={i} class={days.includes(i) ? "on" : ""} onClick={() => onPick(days.includes(i) ? days.filter((x) => x !== i) : [...days, i].sort())}>
          {d}
        </button>
      ))}
    </span>
  );
}

function AppSelect({ value, byPkg, onPick }: { value: string; byPkg: Map<string, App>; onPick: (p: string) => void }) {
  const sorted = [...byPkg.entries()].sort((a, b) => a[1].label.localeCompare(b[1].label));
  return (
    <select class="scr-auto-input" value={value} onChange={(e) => onPick((e.currentTarget as HTMLSelectElement).value)}>
      <option value="">pick an app</option>
      {sorted.map(([p, a]) => (
        <option key={p} value={p}>
          {a.label}
        </option>
      ))}
    </select>
  );
}

type SetTrigger = (x: Partial<AutomationTrigger>) => void;

function TimeTrigger({ t, setT }: { t: Extract<AutomationTrigger, { kind: "time" }>; setT: SetTrigger }) {
  return (
    <>
      <Option label="at">
        <Input type="time" value={t.at} onInput={(at) => setT({ at })} />
      </Option>
      <Option label="on">
        <DayPicker days={t.days ?? []} onPick={(days) => setT({ days })} />
      </Option>
    </>
  );
}

function PlaceTrigger({ t, setT, setNote }: { t: Extract<AutomationTrigger, { kind: "place" }>; setT: SetTrigger; setNote: (n: string) => void }) {
  const here = () =>
    powos.automations!.here().then(
      (h) => (h ? (setT({ lat: h.lat, lng: h.lng }), setNote(`within ${Math.round(h.accuracy)} m`)) : setNote("no location yet: turn location on, then try again")),
      (e) => setNote(String(e?.message ?? e)),
    );
  return (
    <>
      <Option label="when">
        <Segmented options={["arriving", "leaving"]} picked={t.when === "leave" ? 1 : 0} onPick={(i) => setT({ when: i ? "leave" : "arrive" })} />
      </Option>
      <Option label="name">
        <Input value={t.label ?? ""} onInput={(label) => setT({ label })} placeholder="Home" />
      </Option>
      <Option label="place">
        <Action icon="mapMarker" label={t.lat || t.lng ? `${t.lat.toFixed(4)}, ${t.lng.toFixed(4)}` : "use where I am"} onClick={here} />
      </Option>
      <Option label="radius">
        <Segmented options={["100 m", "250 m", "500 m"]} picked={[100, 250, 500].indexOf(t.radius)} onPick={(i) => setT({ radius: [100, 250, 500][i] })} />
      </Option>
    </>
  );
}

function DeviceTrigger({ t, setT }: { t: Extract<AutomationTrigger, { kind: "charger" | "bluetooth" }>; setT: SetTrigger }) {
  return (
    <>
      <Option label="when">
        <Segmented options={["connected", "disconnected"]} picked={t.when === "disconnected" ? 1 : 0} onPick={(i) => setT({ when: i ? "disconnected" : "connected" })} />
      </Option>
      {t.kind === "bluetooth" && (
        <Option label="device">
          <Input value={t.device ?? ""} onInput={(device) => setT({ device })} placeholder="any (or its name)" />
        </Option>
      )}
    </>
  );
}

function TriggerFields({ t, setT, byPkg, setNote }: { t: AutomationTrigger; setT: SetTrigger; byPkg: Map<string, App>; setNote: (n: string) => void }) {
  if (t.kind === "time") return <TimeTrigger t={t} setT={setT} />;
  if (t.kind === "place") return <PlaceTrigger t={t} setT={setT} setNote={setNote} />;
  if (t.kind === "app")
    return (
      <Option label="app">
        <AppSelect value={t.pkg} byPkg={byPkg} onPick={(pkg) => setT({ pkg })} />
      </Option>
    );
  return <DeviceTrigger t={t} setT={setT} />;
}

function ConditionsSection({ a, setA }: { a: Automation; setA: (a: Automation) => void }) {
  const cond = a.conditions ?? {};
  const set = (x: Partial<NonNullable<Automation["conditions"]>>) => setA({ ...a, conditions: { ...cond, ...x } });
  return (
    <Section icon="cogOutline" title="only if (optional)">
      {a.trigger.kind !== "time" && (
        <Option label="days">
          <DayPicker days={cond.days ?? []} onPick={(days) => set({ days })} />
        </Option>
      )}
      <Option label="between">
        <Input type="time" value={cond.from ?? ""} onInput={(from) => set({ from })} />
        <Input type="time" value={cond.to ?? ""} onInput={(to) => set({ to })} />
      </Option>
    </Section>
  );
}

function ActionsSection({ a, setA, byPkg }: { a: Automation; setA: (a: Automation) => void; byPkg: Map<string, App> }) {
  const [api, setApi] = useState<ApiActionRef[] | null>(null);
  const setAct = (i: number, x: AutomationAction | null) => setA({ ...a, actions: x ? a.actions.map((y, j) => (j === i ? x : y)) : a.actions.filter((_, j) => j !== i) });
  useEffect(() => {
    if (api == null && a.actions.some((x) => x.kind === "appapi")) powos.automations!.actions().then(setApi, () => setApi([]));
  }, [a.actions]);
  return (
    <Section icon="play" title="do">
      {a.actions.map((x, i) => (
        <div key={i} class="scr-auto-act">
          <ActionEditor x={x} byPkg={byPkg} api={api} onChange={(y) => setAct(i, y)} />
          <IconButton icon="deleteOutline" label="remove" tone="muted" onClick={() => setAct(i, null)} />
        </div>
      ))}
      <div class="scr-focus-apps">
        {ACTION_KINDS.map((k) => (
          <button type="button" key={k.kind} class="scr-focus-app" onClick={() => setA({ ...a, actions: [...a.actions, k.make()] })}>
            <Icon name="plus" size={14} />
            <span>{k.label}</span>
          </button>
        ))}
      </div>
    </Section>
  );
}

function AutomationEditor({ a: start, byPkg, onBack, onSave, onDelete }: { a: Automation; byPkg: Map<string, App>; onBack: () => void; onSave: (a: Automation) => void; onDelete: () => void }) {
  const [a, setA] = useState<Automation>(start);
  const [note, setNote] = useState("");
  const setT: SetTrigger = (x) => setA({ ...a, trigger: { ...a.trigger, ...x } as AutomationTrigger });
  const stored = automations.value.find((x) => x.id === a.id);
  return (
    <Frame icon="robotOutline" title={a.name || "new automation"} onBack={onBack} actions={<Action icon="check" label="save" tone="primary" onClick={() => onSave({ ...a, name: a.name.trim() })} />}>
      <Section icon="pencilOutline" title="name">
        <Input value={a.name} onInput={(name) => setA({ ...a, name })} placeholder="e.g. Morning" />
      </Section>
      <Section icon="clockOutline" title="when">
        <div class="scr-auto-kinds">
          <Segmented options={TRIGGER_KINDS} picked={TRIGGER_KINDS.indexOf(a.trigger.kind)} onPick={(i) => setA({ ...a, trigger: newTrigger(TRIGGER_KINDS[i]) })} />
        </div>
        <TriggerFields t={a.trigger} setT={setT} byPkg={byPkg} setNote={setNote} />
        {note && <div class="scr-note muted">{note}</div>}
      </Section>
      <ConditionsSection a={a} setA={setA} />
      <ActionsSection a={a} setA={setA} byPkg={byPkg} />
      {stored && (
        <Section icon="robotOutline" title="this automation">
          <div class="scr-note muted">{lastRanLine(stored)}</div>
          <span class="scr-heading-actions">
            <Action icon="play" label="run now" onClick={() => void powos.automations!.run(a.id)} />
            <Action icon="deleteOutline" label="delete" tone="danger" onClick={onDelete} />
          </span>
        </Section>
      )}
    </Frame>
  );
}

const isLink = (t: string) => t.includes("://");
const TOGGLES = ["wifi", "bt", "dnd"] as const;

function ApiActionPick({ x, api, onChange }: { x: Extract<AutomationAction, { kind: "appapi" }>; api: ApiActionRef[] | null; onChange: (x: AutomationAction) => void }) {
  if (api == null) return <span class="muted">App API's actions...</span>;
  if (api.length === 0) return <span class="muted">App API isn't running here, or none of your apps has an action on.</span>;
  const pick = (v: string) => {
    const [app, action] = v.split("/");
    onChange({ ...x, app, action });
  };
  return (
    <select class="scr-auto-input" value={`${x.app}/${x.action}`} onChange={(e) => pick((e.currentTarget as HTMLSelectElement).value)}>
      <option value="/">pick an action</option>
      {api.map((r) => (
        <option key={`${r.app}/${r.action}`} value={`${r.app}/${r.action}`}>
          {r.appName}: {r.summary || r.action} ({r.safety})
        </option>
      ))}
    </select>
  );
}

function ActionFields({ x, byPkg, api, onChange }: { x: AutomationAction; byPkg: Map<string, App>; api: ApiActionRef[] | null; onChange: (x: AutomationAction) => void }) {
  if (x.kind === "notify")
    return (
      <>
        <Input value={x.title} onInput={(title) => onChange({ ...x, title })} placeholder="title" />
        <Input value={x.text} onInput={(text) => onChange({ ...x, text })} placeholder="text" />
      </>
    );
  if (x.kind === "open")
    return (
      <>
        <AppSelect value={isLink(x.target) ? "" : x.target} byPkg={byPkg} onPick={(target) => onChange({ ...x, target })} />
        <Input value={isLink(x.target) ? x.target : ""} onInput={(target) => onChange({ ...x, target })} placeholder="or a link: https://..." />
      </>
    );
  if (x.kind === "toggle")
    return (
      <>
        <Segmented options={["Wi-Fi", "Bluetooth", "DND"]} picked={TOGGLES.indexOf(x.what)} onPick={(i) => onChange({ ...x, what: TOGGLES[i] })} />
        <Segmented options={["off", "on"]} picked={x.on ? 1 : 0} onPick={(i) => onChange({ ...x, on: i === 1 })} />
      </>
    );
  if (x.kind === "focus") {
    const ids = ["", ...focusModes.value.map((m) => m.id)];
    return <Segmented options={["off", ...focusModes.value.map((m) => m.label)]} picked={Math.max(0, ids.indexOf(x.mode))} onPick={(i) => onChange({ ...x, mode: ids[i] })} />;
  }
  return <ApiActionPick x={x} api={api} onChange={onChange} />;
}

function ActionEditor(p: { x: AutomationAction; byPkg: Map<string, App>; api: ApiActionRef[] | null; onChange: (x: AutomationAction) => void }) {
  return (
    <div class="scr-auto-fields">
      <ActionFields {...p} />
    </div>
  );
}

// --- join: "Use PowOS on its own" or "Join your PowStation" (first run, then Settings' PowStation tile)

/** Settings' PowStation tile line. */
function joinLine(j?: JoinState) {
  if (!j) return "your PowStation";
  if (j.phase === "joined" || j.phase === "leaving") return partOf(j);
  if (j.phase === "code") return `waiting for approval · ${j.code}`;
  return "on its own · join your PowStation";
}

/**
 * The setup step after the image installs and Settings' PowStation (PowStation.kt; the user, 11-09: "proper device
 * management and onboarding so I can use all of my devices", "we just need to give it a tenant URL"). LAN/VPN only:
 * the hub's name is powstation.pow, prefilled when it answers here. Optimistic: each tap shows its next step at once,
 * the host's phase replaces it (a refusal comes back in the hub's words on the address step).
 */
function JoinScreen() {
  const host = useScreen<JoinState>("join");
  const [shown, setShown] = useState<JoinState["phase"] | null>(null);
  const [typed, setTyped] = useState<string | null>(null);
  useEffect(() => setShown(null), [host?.phase, host?.error]);
  if (!host) return <Frame icon="vpn" title="your powstation"><div class="scr-note muted">…</div></Frame>;
  const j = { ...host, phase: shown ?? host.phase };
  const go = (phase: JoinState["phase"], action: string, arg?: unknown) => (setShown(phase), act("join", action, arg));
  return (
    <Frame icon="vpn" title={j.phase === "joined" || j.phase === "leaving" ? "your powstation" : "set up PowOS"}>
      <div class="scr-join" data-join-phase={j.phase}>
        <JoinBody j={j} go={go} address={typed ?? j.address} setAddress={setTyped} />
      </div>
    </Frame>
  );
}

type Go = (phase: JoinState["phase"], action: string, arg?: unknown) => void;

function JoinBody({ j, go, address, setAddress }: { j: JoinState; go: Go; address: string; setAddress: (v: string) => void }) {
  if (j.phase === "joined" || j.phase === "leaving") return <JoinedCard j={j} go={go} />;
  if (j.phase === "code") return <JoinCode j={j} go={go} />;
  if (j.phase === "ready" || j.phase === "finding" || j.phase === "asking")
    return <JoinAddress j={j} go={go} address={address} setAddress={setAddress} />;
  return <JoinChoice j={j} go={go} />;
}

function JoinChoice({ j, go }: { j: JoinState; go: Go }) {
  return (
    <>
      <div class="scr-big">How will you use this {j.name ? `device (${j.name})` : "device"}?</div>
      <button type="button" class="scr-card tile" data-join-choice="join" onClick={() => go("finding", "start")}>
        <div class="scr-row">
          <Icon name="vpn" size={22} class="scr-row-icon" />
          <div class="scr-row-text">
            <span>Join your PowStation</span>
            <span class="scr-sub muted">your own hub on this network: its AI, boards and devices. Sign in with your Pow account, or approve it from a device you already use.</span>
          </div>
        </div>
      </button>
      <button type="button" class={`scr-card tile${j.phase === "standalone" ? " on" : ""}`} data-join-choice="standalone" onClick={() => go("standalone", "standalone")}>
        <div class="scr-row">
          <Icon name="cellphoneCog" size={22} class="scr-row-icon" />
          <div class="scr-row-text">
            <span>Use PowOS on its own</span>
            <span class="scr-sub muted">{j.phase === "standalone" ? "this is how it runs now · join any time from Settings" : "everything stays on this device; join later from Settings"}</span>
          </div>
        </div>
      </button>
      {j.phase === "standalone" && <Action icon="check" label="done" tone="primary" onClick={() => closeScreen("join")} />}
    </>
  );
}

function JoinAddress({ j, go, address, setAddress }: { j: JoinState; go: Go; address: string; setAddress: (v: string) => void }) {
  const finding = j.phase === "finding";
  return (
    <>
      <div class="scr-big">Your PowStation</div>
      <div class="scr-sub muted" data-join-found={j.found ? "yes" : "no"}>
        {finding ? "looking for it on this network…" : j.found ? `found on this network${j.owner ? ` · ${j.owner}'s` : ""}` : "not found on this network - type its address (on your Wi-Fi or VPN)"}
      </div>
      <Field value={address} onInput={setAddress} placeholder="powstation.pow" icon="vpn" />
      {j.error && <div class="scr-note danger" data-join-error>{j.error}</div>}
      <div class="scr-inline">
        <Action icon="arrowRight" label={j.phase === "asking" ? "asking…" : "ask to join"} tone="primary" disabled={j.phase === "asking" || !address.trim()} onClick={() => go("asking", "ask", address)} />
        <Action icon="arrowLeft" label="back" tone="muted" onClick={() => go("choose", "cancel")} />
      </div>
    </>
  );
}

function JoinCode({ j, go }: { j: JoinState; go: Go }) {
  return (
    <>
      <div class="scr-big">Sign in with your Pow account</div>
      <div class="scr-sub muted">The owner's account at auth.powback.com, in the browser. That sign-in lets {j.name} in - nothing else to approve.</div>
      <PowSignIn j={j} go={go} label="sign in" />
      <div class="scr-sub muted">Or approve it on a device you already use: Devices there shows "New device wants to join" with this code.</div>
      <div class="scr-join-code" data-join-code>{j.code}</div>
      <Action icon="close" label="cancel" tone="muted" onClick={() => go("choose", "cancel")} />
    </>
  );
}

/** The Pow account sign-in button and its live state (PowStation.kt signIn); optimistic: "opening…" at once. */
function PowSignIn({ j, go, label }: { j: JoinState; go: Go; label: string }) {
  const [tapped, setTapped] = useState(false);
  useEffect(() => setTapped(false), [j.signin, j.signinNote]);
  const s = tapped ? "signing" : j.signin ?? "";
  const busy = s === "signing" || s === "checking";
  const words = s === "signing" ? "finish signing in in the browser…" : s === "checking" ? "checking with your PowStation…" : j.signinNote;
  return (
    <>
      <Action icon="accountCircleOutline" label={busy ? "signing in…" : label} tone="primary" disabled={busy} onClick={() => (setTapped(true), go(j.phase, "signin"))} />
      {words && <div class={`scr-note ${s === "error" ? "danger" : "muted"}`} data-join-signin={s}>{words}</div>}
    </>
  );
}

/** Joined, but PowOS AI doesn't work here (the S25, 11-23): fix it in place - sign in, or ask an approver. */
function AiFix({ j, go }: { j: JoinState; go: Go }) {
  if (!j.ai || j.ai === "ok" || j.signin === "done") return j.signin === "done" && j.signinNote ? <div class="scr-note muted">{j.signinNote}</div> : null;
  return (
    <div class="scr-card tile" data-join-aifix>
      <div class="scr-row">
        <Icon name="alertCircleOutline" size={22} class="scr-row-icon" />
        <div class="scr-row-text">
          <span>PowOS AI doesn't work on this device yet</span>
          <span class="scr-sub muted">Sign in with your Pow account to give it your Claude, or ask an approver.</span>
        </div>
      </div>
      <PowSignIn j={j} go={go} label="sign in to PowStation" />
      {j.signin !== "asked" && <Action icon="arrowRight" label="ask an approver" tone="muted" onClick={() => go(j.phase, "askai")} />}
    </div>
  );
}

function JoinedCard({ j, go }: { j: JoinState; go: Go }) {
  const [sure, setSure] = useState(false);
  return (
    <>
      <div class="scr-card tile" data-join-joined>
        <div class="scr-row">
          <Icon name="checkCircleOutline" size={22} class="scr-row-icon" />
          <div class="scr-row-text">
            <span>{partOf(j)}</span>
            <span class="scr-sub muted">{[j.hub || "Your PowStation", j.address, j.tenant ? `Claude: ${j.tenant} (the hub's)` : "no Claude from the hub"].filter(Boolean).join(" · ")}</span>
          </div>
        </div>
        {j.linux && <div class="scr-note muted">{j.linux}</div>}
      </div>
      <AiFix j={j} go={go} />
      <div class="scr-sub muted">Make it feel like your other devices:</div>
      <div class="scr-inline">
        <Action icon="cellphoneScreenshot" label="import home and dock" onClick={() => (closeScreens(), openApp("local.devices"))} />
        <Action icon="palette" label="pick a theme" onClick={() => openScreen("style")} />
      </div>
      {j.error && <div class="scr-note danger">{j.error}</div>}
      <Action
        icon="close"
        label={j.phase === "leaving" ? "leaving…" : sure ? "tap again to leave" : "leave"}
        tone="danger"
        disabled={j.phase === "leaving"}
        onClick={() => (sure ? (setSure(false), go("leaving", "leave")) : setSure(true))}
      />
    </>
  );
}

/** First run: the setup step shows once, until a choice is made (the host says "choose"). */
let joinAsked = false;
function askJoinOnFirstRun() {
  if (joinAsked) return;
  joinAsked = true;
  powos.screens.watch("join").then(
    (s) => {
      powos.screens.unwatch("join");
      if ((s as JoinState | null)?.phase === "choose") openScreen("join");
    },
    () => {},
  );
}

const SCREENS: Record<ScreenName, FunctionComponent> = {
  settings: SettingsScreen,
  style: StyleScreen,
  themes: ThemesScreen,
  store: StoreScreen,
  linux: LinuxScreen,
  coding: CodingScreen,
  aur: PackagesScreen,
  licenses: LicensesScreen,
  gestures: GesturesScreen,
  storage: StorageScreen,
  join: JoinScreen,
  focus: FocusScreen,
  automations: AutomationsScreen,
  lockscreen: LockScreenSettings,
};

/** The top screen, over home; those under it wait (unwatched) until it closes. */
export function Screens() {
  useEffect(askJoinOnFirstRun, []);
  const top = screens.value[screens.value.length - 1];
  if (!top) return null;
  const Screen = SCREENS[top];
  return <Screen key={top} />;
}
