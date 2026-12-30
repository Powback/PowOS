/**
 * docs/WEB_WINDOWS.md §3.2 T2b (kwin 0078/0079): a web window's dialogs, page side. Three parts, mock host:
 * (1) size - a dialog offered with KWin's own size ("size", CSS px of its body) is framed at that size (+ the bar),
 *     centred over its parent, clamped into the work area when larger than it;
 * (2) modal - a press on the parent's body while its modal dialog is up raises the dialog at once (no KWin reply
 *     waited for), focuses it, and sends the parent's app nothing; without a modal the press is the app's;
 * (3) chain - a dialog of the dialog is placed over its DIRECT parent (the dialog), the whole chain rises together
 *     in order, a press on the root reaches the innermost modal, and closing the root closes every descendant;
 * (4) modal parent - while its modal dialog is up the parent is dimmed (.ww-modal-scrim over its frame, none on the
 *     dialog), has no resize edges, its close button and a pinch raise the dialog instead, a drag of its bar moves
 *     the dialog with it by the same step (desktop convention); the modal gone (non-modal, or closed) the scrim goes
 *     and a closed modal's parent gets the focus back.
 */
const ROOT = 880;
const DIALOG = 881;
const INNER = 882;
const mods = async () => Promise.all(["./state.ts", "./ui/webwindows.tsx", "./bridge.ts", "./hosts/wide.ts"].map((m) => window.__gw.mod(m)));
const settle = async () => (await window.__gw.settled(), await new Promise((ok) => setTimeout(ok, 40)));

/** A mock host giving [ids] in order; [log] collects inputs, focuses and closes. */
function mockHost(W, ids, log) {
  return {
    enabled: async () => true,
    open: async () => ids.shift() ?? -1,
    close: async (id) => (log.closed.push(id), (W.webWins.value = W.webWins.value.filter((w) => w.id !== id)), true),
    input: async (id, action) => (log.input.push(`${id}:${action}`), true),
    focus: async (id) => (log.focus.push(id), true),
  };
}

/** Root (Dolphin) on the page on screen, an unrelated window above it. */
async function putRoot(S, W) {
  S.page.value = 0;
  await settle();
  const p0 = S.pages.value[0];
  W.tilings.value = {};
  const a = W.workArea();
  const root = { id: ROOT, key: "l:org.kde.dolphin", label: "Dolphin", page: p0, x: 30, y: 50, w: 500, h: 420, live: true };
  const other = { id: 889, key: "a:gate.other/.Main", label: "Other", page: p0, x: 10, y: 10, w: 200, h: 200, live: true };
  W.webWins.value = [root, other];
  await settle();
  return { root, a };
}

const centre = (w) => [w.x + w.w / 2, w.y + w.h / 2];
const off = (a, b) => Math.abs(a[0] - b[0]) > 2 || Math.abs(a[1] - b[1]) > 2;

/** (1) the dialog at KWin's size over the root; a second, larger than the work area, clamped into it. */
function sizeFails(W, root, dialog, a) {
  const o = W.pageOrigin();
  const bar = dialog.h - 260;
  return [
    dialog.w !== 340 && `the dialog is ${dialog.w} wide, not KWin's 340`,
    (bar < 0 || bar > 60) && `the dialog's frame (${dialog.h} high) is not KWin's body 260 plus a bar`,
    off(centre(root), centre(dialog)) && `the dialog is not centred over its parent: ${centre(root)} vs ${centre(dialog)}`,
    (dialog.x + o.x < a.left - 1 || dialog.y + o.y < a.top - 1 || dialog.x + o.x + dialog.w > a.right + 1 || dialog.y + o.y + dialog.h > a.bottom + 1) && "the dialog is outside the work area",
    !dialog.modal && "the modal dialog is not marked modal",
  ];
}

/** Dispatches a press (down + up) on window [id]'s body. */
async function press(id) {
  const body = document.querySelector(`.webwindow[data-wwid="${id}"] .webwindow-body`);
  if (!body) return false;
  const r = body.getBoundingClientRect();
  const at = { clientX: r.left + 8, clientY: r.top + r.height - 8, pointerId: 7, isPrimary: true, bubbles: true };
  body.dispatchEvent(new PointerEvent("pointerdown", at));
  body.dispatchEvent(new PointerEvent("pointerup", at));
  await settle();
  return true;
}

/** (2) a press on the root while its modal is up: the dialog on top at once, focused; the root's app got nothing. */
async function modalFails(W, log, top) {
  W.raise(889); // another window covers the pair
  log.input.length = 0;
  log.focus.length = 0;
  const z = () => W.webWins.value.map((w) => w.id);
  if (!(await press(ROOT))) return [`the parent's body (.webwindow[data-wwid=${ROOT}] .webwindow-body) is not in the page`];
  return [
    z().slice(-1)[0] !== top && `a press on the parent did not raise its modal dialog ${top} on top: z ${z()}`,
    z().indexOf(ROOT) < z().indexOf(889) && `the parent did not come up with its dialog: z ${z()}`,
    log.focus.slice(-1)[0] !== top && `the modal dialog did not get the focus (host focus calls ${log.focus})`,
    log.input.some((i) => i.startsWith(`${ROOT}:`)) && `the parent's app got the press while its modal dialog is up: ${log.input}`,
  ];
}

const frameOf = (id) => document.querySelector(`.webwindow[data-wwid="${id}"]`);
const scrimOn = (id) => !!frameOf(id)?.querySelector(":scope > .ww-modal-scrim");

/** Pointer events on [el] at its centre, then moved by [dx], [dy] in [steps]. */
async function drag(el, dx, dy, steps = 4) {
  const r = el.getBoundingClientRect();
  const x = r.left + 60;
  const y = r.top + r.height / 2;
  const ev = (type, mx, my) => el.dispatchEvent(new PointerEvent(type, { clientX: x + mx, clientY: y + my, pointerId: 9, isPrimary: true, bubbles: true }));
  ev("pointerdown", 0, 0);
  for (let i = 1; i <= steps; i++) ev("pointermove", (dx * i) / steps, (dy * i) / steps);
  ev("pointerup", dx, dy);
  await settle();
}

/**
 * (5) the parent's scrim is cut in the dialog's own shape (square holes left its app's bright layer round the dialog's
 * corners), and the chain is minimised, brought back and moved to a page with its root.
 */
async function togetherFails(W, ids) {
  const mask = frameOf(ROOT)?.style.maskImage ?? "";
  const of = (id) => W.webWins.value.find((w) => w.id === id);
  const page = of(ROOT).page;
  W.minimise(ROOT);
  await settle();
  const left = ids.filter((id) => !of(id)?.minimised);
  W.update(ROOT, { minimised: false });
  await settle();
  const gone = ids.filter((id) => of(id)?.minimised);
  W.update(ROOT, { page: page + 1 });
  const stayed = ids.filter((id) => of(id)?.page !== page + 1);
  W.update(ROOT, { page });
  await settle();
  return [
    !mask.includes("radial-gradient") && `the dimmed parent's mask has square holes under its dialog: ${mask.slice(0, 80)}`,
    left.length && `dialogs ${left} stayed on the page without their minimised window`,
    gone.length && `dialogs ${gone} did not come back with their window`,
    stayed.length && `dialogs ${stayed} did not follow their window to its page`,
  ];
}

/** (4) the parent of an up modal: dimmed, no edges (the dialog itself undimmed). */
function scrimFails(top) {
  return [
    !scrimOn(ROOT) && `the parent waiting on its modal dialog is not dimmed (no .ww-modal-scrim in .webwindow[data-wwid=${ROOT}])`,
    scrimOn(top) && "the modal dialog itself is dimmed",
    !!frameOf(ROOT)?.querySelector(".ww-edge") && "the parent waiting on its modal dialog still has resize edges",
  ];
}

/** (4) the parent's close while its modal is up raises and focuses the dialog; the parent stays. */
async function closeRaisesFails(W, log, top) {
  W.raise(889);
  log.focus.length = 0;
  const btn = frameOf(ROOT)?.querySelector(".ww-close");
  if (!btn) return ["the parent has no close button (.ww-close)"];
  btn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 8, isPrimary: true }));
  btn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  await settle();
  const z = W.webWins.value.map((w) => w.id);
  return [
    (log.closed.includes(ROOT) || !z.includes(ROOT)) && "the parent's close closed it while its modal dialog is up",
    z.slice(-1)[0] !== top && `the parent's close did not raise its modal dialog: z ${z}`,
    log.focus.slice(-1)[0] !== top && `the parent's close did not focus its modal dialog (focus calls ${log.focus})`,
  ];
}

/** (4) a drag of the parent's bar moves its modal dialog by the same step; the dialog stays on top. */
async function dragTogetherFails(W, top) {
  const at = (id) => ({ ...W.webWins.value.find((w) => w.id === id) });
  const [r0, d0] = [at(ROOT), at(top)];
  const bar = frameOf(ROOT)?.querySelector(".webwindow-title");
  if (!bar) return ["the parent has no title bar"];
  await drag(bar, 40, 30);
  const [r1, d1] = [at(ROOT), at(top)];
  const moved = [r1.x - r0.x, r1.y - r0.y];
  const went = [d1.x - d0.x, d1.y - d0.y];
  return [
    !moved[0] && !moved[1] && `a drag of the parent's bar did not move it: ${JSON.stringify(r0)} -> ${JSON.stringify(r1)}`,
    went.join() !== moved.join() && `the modal dialog did not move with its parent: parent by ${moved}, dialog by ${went}`,
    W.webWins.value.map((w) => w.id).slice(-1)[0] !== top && "after the bar drag the modal dialog is not on top",
  ];
}

/**
 * (4) a two-finger pinch on the parent's bar (the chrome pinch that scales a window) while its modal is up: the parent
 * keeps its scale, the dialog comes up on top and focused, the parent's app gets nothing.
 */
async function pinchFails(W, log, top) {
  const bar = frameOf(ROOT)?.querySelector(".webwindow-title");
  if (!bar) return ["the parent has no title bar"];
  W.raise(889);
  log.focus.length = 0;
  log.input.length = 0;
  const s0 = W.webWins.value.find((w) => w.id === ROOT).scale ?? 1;
  const r = bar.getBoundingClientRect();
  const y = r.top + r.height / 2;
  const ev = (type, id, x, primary) => bar.dispatchEvent(new PointerEvent(type, { clientX: x, clientY: y, pointerId: id, isPrimary: primary, bubbles: true }));
  ev("pointerdown", 21, r.left + 80, true);
  ev("pointerdown", 22, r.left + 140, false);
  for (let i = 1; i <= 4; i++) (ev("pointermove", 21, r.left + 80 - i * 15, true), ev("pointermove", 22, r.left + 140 + i * 15, false));
  ev("pointerup", 22, r.left + 200, false);
  ev("pointerup", 21, r.left + 20, true);
  await settle();
  const s1 = W.webWins.value.find((w) => w.id === ROOT).scale ?? 1;
  const z = W.webWins.value.map((w) => w.id);
  return [
    s1 !== s0 && `a pinch on the parent scaled it (${s0} -> ${s1}) while its modal dialog is up`,
    z.slice(-1)[0] !== top && `a pinch on the parent did not raise its modal dialog: z ${z}`,
    log.focus.slice(-1)[0] !== top && `a pinch on the parent did not focus its modal dialog (focus calls ${log.focus})`,
    log.input.some((i) => i.startsWith(`${ROOT}:`)) && `the parent's app got a pinch's fingers while its modal dialog is up: ${log.input}`,
  ];
}

async function modalParentFails(W, log, top) {
  return [...scrimFails(top), ...(await closeRaisesFails(W, log, top)), ...(await dragTogetherFails(W, top)), ...(await pinchFails(W, log, top))];
}

/** Without a modal (the dialog made non-modal), a press on the root is its app's. */
async function nonModalFails(W, log) {
  W.webWins.value = W.webWins.value.map((w) => (w.parent != null ? { ...w, modal: undefined } : w));
  await settle();
  log.input.length = 0;
  await press(ROOT);
  const fails = [
    !log.input.includes(`${ROOT}:down`) && `with no modal up the parent's app did not get the press: ${log.input}`,
    scrimOn(ROOT) && "with no modal up the parent is still dimmed",
    !frameOf(ROOT)?.querySelector(".ww-edge") && "with no modal up the parent has no resize edges",
  ];
  W.webWins.value = W.webWins.value.map((w) => (w.parent != null ? { ...w, modal: true } : w));
  await settle();
  return fails;
}

/** (3) the inner dialog over its direct parent (the dialog), the chain's order, a raise of the root keeps it. */
function chainFails(W, dialog, inner) {
  const z = () => W.webWins.value.map((w) => w.id);
  W.raise(889);
  W.raise(ROOT);
  return [
    inner.parent !== DIALOG && `the dialog's dialog's parent is ${inner.parent}, not the dialog ${DIALOG}`,
    off(centre(dialog), centre(inner)) && `the dialog's dialog is not centred over the dialog: ${centre(dialog)} vs ${centre(inner)}`,
    z().slice(-3).join() !== `${ROOT},${DIALOG},${INNER}` && `raising the root did not bring its chain up in order: z ${z()}`,
  ];
}

/** (4) a modal closed restores its parent: the oversized one (INNER's) closed, INNER undimmed and focused again. */
async function restoreFails(W, log) {
  const was = scrimOn(INNER);
  log.focus.length = 0;
  window.__mockEvents.emit("webwindows.closed", 883);
  await settle();
  return [
    !was && "the dialog waiting on its own modal dialog was not dimmed",
    scrimOn(INNER) && "the modal dialog closed but its parent is still dimmed",
    !log.focus.includes(INNER) && `the modal dialog closed but its parent did not get the focus back (focus calls ${log.focus})`,
    !scrimOn(ROOT) && "the root is not dimmed while the dialog chain's modal (the inner dialog) is still up",
  ];
}

/** The user closing the root (no modal up any more) closes the dialog and its dialog. */
async function closeFails(W, log) {
  W.webWins.value = W.webWins.value.map((w) => (w.parent != null ? { ...w, modal: undefined } : w));
  await settle();
  W.userCloses(ROOT);
  await settle();
  window.__mockEvents.emit("webwindows.closed", ROOT);
  await settle();
  return [
    !(log.closed.includes(DIALOG) && log.closed.includes(INNER)) && `closing the root did not close its whole chain (host closes: ${log.closed})`,
    W.webWins.value.some((w) => w.id === DIALOG || w.id === INNER) && "a dialog outlived its root on the page",
  ];
}

async function adopt(W, kwin, parent, size) {
  window.__mockEvents.emit("webwindows.adopt", { kwin, key: "l:org.kde.dolphin", label: "Dolphin", parent, size, modal: true });
  await settle();
}

export async function wwDialogsCheck() {
  const [S, W, B, H] = await mods();
  const was = B.powos.webwindows;
  const log = { input: [], focus: [], closed: [] };
  H.wideHome.value = true;
  B.powos.webwindows = mockHost(W, [DIALOG, INNER, 883], log);
  try {
    const { root, a } = await putRoot(S, W);
    await adopt(W, 41, ROOT, { width: 340, height: 260 });
    const dialog = W.webWins.value.find((w) => w.id === DIALOG);
    if (!dialog) return [`the sized dialog made no web window: ${JSON.stringify(W.webWins.value)}`];
    const fails = [...sizeFails(W, root, dialog, a), ...(await modalFails(W, log, DIALOG)), ...(await modalParentFails(W, log, DIALOG)), ...(await nonModalFails(W, log))];
    await adopt(W, 42, DIALOG, { width: 200, height: 120 });
    const inner = W.webWins.value.find((w) => w.id === INNER);
    if (!inner) return [...fails, "the dialog's dialog made no web window"].filter(Boolean);
    fails.push(...chainFails(W, W.webWins.value.find((w) => w.id === DIALOG), inner), ...(await modalFails(W, log, INNER)), ...(await togetherFails(W, [DIALOG, INNER])));
    // A dialog larger than the work area: clamped into it, still centred where it can be.
    await adopt(W, 43, INNER, { width: 5000, height: 5000 });
    const big = W.webWins.value.find((w) => w.id === 883);
    const o = W.pageOrigin();
    if (!big) fails.push("the oversized dialog made no web window");
    else if (big.w > a.right - a.left + 1 || big.h > a.bottom - a.top + 1 || big.x + o.x < a.left - 1 || big.y + o.y < a.top - 1)
      fails.push(`an oversized dialog is not clamped into the work area: ${JSON.stringify(big)} in ${JSON.stringify(a)}`);
    if (big) fails.push(...(await restoreFails(W, log)));
    fails.push(...(await closeFails(W, log)));
    return fails.filter(Boolean);
  } finally {
    B.powos.webwindows = was;
    W.webWins.value = [];
    S.page.value = 0;
  }
}
