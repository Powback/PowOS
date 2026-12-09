/**
 * docs/WEB_WINDOWS.md §3.2 T2b (kwin 0078/0079): a web window's dialogs, page side. Three parts, mock host:
 * (1) size - a dialog offered with KWin's own size ("size", CSS px of its body) is framed at that size (+ the bar),
 *     centred over its parent, clamped into the work area when larger than it;
 * (2) modal - a press on the parent's body while its modal dialog is up raises the dialog at once (no KWin reply
 *     waited for), focuses it, and sends the parent's app nothing; without a modal the press is the app's;
 * (3) chain - a dialog of the dialog is placed over its DIRECT parent (the dialog), the whole chain rises together
 *     in order, a press on the root reaches the innermost modal, and closing the root closes every descendant.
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

/** Without a modal (the dialog made non-modal), a press on the root is its app's. */
async function nonModalFails(W, log) {
  W.webWins.value = W.webWins.value.map((w) => (w.parent != null ? { ...w, modal: undefined } : w));
  await settle();
  log.input.length = 0;
  await press(ROOT);
  const fails = [!log.input.includes(`${ROOT}:down`) && `with no modal up the parent's app did not get the press: ${log.input}`];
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

/** Closing the root closes the dialog and its dialog. */
async function closeFails(W, log) {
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
    const fails = [...sizeFails(W, root, dialog, a), ...(await modalFails(W, log, DIALOG)), ...(await nonModalFails(W, log))];
    await adopt(W, 42, DIALOG, { width: 200, height: 120 });
    const inner = W.webWins.value.find((w) => w.id === INNER);
    if (!inner) return [...fails, "the dialog's dialog made no web window"].filter(Boolean);
    fails.push(...chainFails(W, W.webWins.value.find((w) => w.id === DIALOG), inner), ...(await modalFails(W, log, INNER)));
    // A dialog larger than the work area: clamped into it, still centred where it can be.
    await adopt(W, 43, INNER, { width: 5000, height: 5000 });
    const big = W.webWins.value.find((w) => w.id === 883);
    const o = W.pageOrigin();
    if (!big) fails.push("the oversized dialog made no web window");
    else if (big.w > a.right - a.left + 1 || big.h > a.bottom - a.top + 1 || big.x + o.x < a.left - 1 || big.y + o.y < a.top - 1)
      fails.push(`an oversized dialog is not clamped into the work area: ${JSON.stringify(big)} in ${JSON.stringify(a)}`);
    fails.push(...(await closeFails(W, log)));
    return fails.filter(Boolean);
  } finally {
    B.powos.webwindows = was;
    W.webWins.value = [];
    S.page.value = 0;
  }
}
