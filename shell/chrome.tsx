/** Dedicated entry for the small host windows: no home, registry or widget boot. */
import { render } from "preact";
import { powos } from "./bridge.ts";
import { WindowBar, WindowGrip, StatusBar } from "./ui/chrome.tsx";
import { loadTheme } from "./ui/theme.ts";
import "./ui/uifont.ts";
import type { ChromeState } from "./types.ts";
import "./hot.ts";
import "./ui/glass.ts";

const mode = new URLSearchParams(location.search).get("mode") ?? "windowbar";
document.documentElement.dataset.mode = mode;
const css = document.createElement("link");
css.rel = "stylesheet";
css.href = "./ui/chrome.css";
css.dataset.hot = "";
const styled = new Promise<void>((resolve, reject) => { css.onload = () => resolve(); css.onerror = () => reject(new Error("chrome stylesheet failed")); });
document.head.append(css);
await Promise.all([loadTheme(), styled]);
// A host with no chrome.* takes no actions either (the desktop's: its strip's taps still need a host route to the
// shade and the control center - docs/DESKTOP-SHELL.md). Say so in the log instead of throwing into the host's.
const action = (name: string) => { void powos.chrome.action(name).catch((e) => console.warn("chrome.action", name, e)); };
function draw(state: ChromeState) {
  render(state.kind === "status" ? <StatusBar state={state} action={action} /> : state.kind === "grip" ? <WindowGrip /> : <WindowBar state={state} action={action} />, document.body);
}
// The recording ring (a [data-action] fixed on the cutout) comes and goes without resizing the body: its region is
// re-sent once it's drawn, so the strip takes its tap (StatusChrome.regions).
let lastRecording: ChromeState["recording"];
powos.on("chrome.changed", (state: ChromeState) => {
  draw(state);
  if ((state.recording ?? null) === (lastRecording ?? null)) return;
  lastRecording = state.recording;
  requestAnimationFrame(() => { void regions().catch(console.error); });
});
// The live pill (ui/chrome.tsx LiveIsland) says when it came, went or changed size.
addEventListener("chrome-regions", () => { void regions().catch(console.error); });
/**
 * The host's state - or, on a host whose bridge has no chrome.* at all (powos-shell's desktop: Bridge::dispatch serves
 * none), this mode's own empty state. The bar then draws from what it can read itself (ui/chrome.tsx's useDeskChrome,
 * useFocusedWindow): the desktop's strip needs a SURFACE from the host, not a chrome.* API. Without this the page's
 * first await rejected and the surface stayed blank.
 */
const KINDS: Record<string, ChromeState["kind"]> = { statusbar: "status", windowgrip: "grip", windowbar: "window" };
const hosted = await powos.chrome.state().then((s) => s, (e) => (console.warn("chrome.state", e), null));
draw(hosted ?? { kind: KINDS[mode] ?? "window" });
function regions() {
  return powos.chrome.regions([...document.querySelectorAll<HTMLElement>("[data-action]")].map((e) => {
    const r = e.getBoundingClientRect();
    return { action: e.dataset.action!, x: r.x, y: r.y, width: r.width, height: r.height };
  }));
}
// Only a host that answered chrome.state has regions to take and a paint to wait for; the rest just drew.
if (hosted) {
  const observer = new ResizeObserver(() => { void regions().catch(console.error); });
  observer.observe(document.body);
  window.addEventListener("fps-layout", () => { requestAnimationFrame(() => { void regions().catch(console.error); }); });
}
await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
if (hosted) await regions();
(window as unknown as { __powosAlive?: boolean }).__powosAlive = true;
if (hosted) await powos.chrome.ready();
