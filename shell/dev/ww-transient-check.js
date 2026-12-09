/**
 * docs/WEB_WINDOWS.md §3.2 transients, first slice ("Windows: flawless and native"): a Linux window KWin ties to another
 * ("parent", kwin 0044 - Dolphin's Properties, Steam's "Steam Dialog") arrives in "webwindows.adopt" with its parent's
 * web window id. The page opens it as that window's child: on its parent's page (not the page on screen), centred over
 * the parent, above it in z (list order = z), never taking a launch's placeholder of the same app; raising the parent
 * brings the dialog up with it (just above); closing the parent closes the dialog. Runs in the page, mock host.
 */
const PARENT = 870;
const CHILD = 871;
const KWIN_CHILD = 36;
const mods = async () => Promise.all(["./state.ts", "./ui/webwindows.tsx", "./bridge.ts", "./hosts/wide.ts"].map((m) => window.__gw.mod(m)));

/** A mock web-windows host: [closed] collects the windows it was asked to close. */
function mockHost(W, closed) {
  return {
    enabled: async () => true,
    open: async () => CHILD,
    close: async (id) => (closed.push(id), (W.webWins.value = W.webWins.value.filter((w) => w.id !== id)), true),
    input: async () => true,
  };
}

/** Dolphin on page [p0], an unrelated window above it, a placeholder of Dolphin's key (a second launch); the user on another page. */
async function putWindows(S, W) {
  S.page.value = 0;
  await window.__gw.settled();
  const p0 = S.pages.value[0];
  W.tilings.value = {};
  const a = W.workArea();
  const parent = { id: PARENT, key: "l:org.kde.dolphin", label: "Dolphin", page: p0, x: 40, y: 60, w: Math.round((a.right - a.left) * 0.7), h: Math.round((a.bottom - a.top) * 0.7), live: true };
  const other = { id: 872, key: "a:gate.other/.Main", label: "Other", page: p0, x: 10, y: 10, w: 300, h: 300, live: true };
  const ph = { id: -5, key: "l:org.kde.dolphin", label: "Dolphin", page: p0, x: 0, y: 0, w: 300, h: 300, pending: true };
  W.webWins.value = [parent, other, ph];
  // The user is on another page when the dialog comes (Dolphin's file operation asking): it opens on Dolphin's.
  if (S.pages.value.length > 1) S.page.value = 1;
  await window.__gw.settled();
  return { parent, p0, a };
}

/** The dialog's model: its parent, its page (home went there), the placeholder left alone. */
function modelFails(S, W, child, p0) {
  return [
    child.parent !== PARENT && `the dialog's parent is ${child.parent}, not its parent web window ${PARENT}`,
    child.page !== p0 && `the dialog opened on page ${child.page}, not its parent's ${p0}`,
    S.pages.value[S.page.value] !== p0 && `home did not go to the dialog's page (${p0}): on ${S.pages.value[S.page.value]}`,
    !W.webWins.value.find((w) => w.id === -5)?.pending && "the dialog took a Dolphin launch's placeholder: a dialog is never a launch's window",
    W.webWins.value.some((w) => w.id !== CHILD && w.parent != null) && "a window with no KWin parent got one",
  ];
}

/** Centred over its parent (page frame centres within 2 px), no larger, inside the work area. */
function placeFails(W, child, parent, a) {
  const o = W.pageOrigin();
  const pc = [parent.x + parent.w / 2, parent.y + parent.h / 2];
  const cc = [child.x + child.w / 2, child.y + child.h / 2];
  return [
    (Math.abs(pc[0] - cc[0]) > 2 || Math.abs(pc[1] - cc[1]) > 2) && `the dialog is not centred over its parent: parent centre ${pc}, dialog ${cc} (frame ${JSON.stringify(child)})`,
    (child.w > parent.w || child.h > parent.h) && `the dialog (${child.w}x${child.h}) is larger than its parent (${parent.w}x${parent.h})`,
    (child.x + o.x < a.left - 1 || child.y + o.y < a.top - 1) && "the dialog is outside the work area",
  ];
}

/** On top when it opens; the parent raised over another window brings it up just above; raising it keeps the order. */
function zFails(W) {
  const z = () => W.webWins.value.map((w) => w.id);
  const fails = [z().slice(-1)[0] !== CHILD && `the dialog is not on top: z ${z()}`];
  W.raise(872);
  W.raise(PARENT);
  fails.push(z().slice(-2).join() !== `${PARENT},${CHILD}` && `raising the parent left its dialog behind: z ${z()} (want ...${PARENT},${CHILD})`);
  W.raise(CHILD);
  fails.push(z().slice(-2).join() !== `${PARENT},${CHILD}` && `raising the dialog changed its group's order: z ${z()}`);
  return fails;
}

/** The parent closed (KWin's close, the host's "webwindows.closed"): its dialog closes with it. */
async function closeFails(W, closed) {
  window.__mockEvents.emit("webwindows.closed", PARENT);
  await window.__gw.settled();
  await new Promise((ok) => setTimeout(ok, 20));
  return [
    !closed.includes(CHILD) && `closing the parent did not close its dialog (host closes: ${closed})`,
    W.webWins.value.some((w) => w.id === CHILD) && "the dialog outlived its parent on the page",
  ];
}

export async function wwTransientCheck() {
  const [S, W, B, H] = await mods();
  const was = B.powos.webwindows;
  const closed = [];
  H.wideHome.value = true;
  B.powos.webwindows = mockHost(W, closed);
  try {
    const { parent, p0, a } = await putWindows(S, W);
    window.__mockEvents.emit("webwindows.adopt", { kwin: KWIN_CHILD, key: "l:org.kde.dolphin", label: "Dolphin", parent: PARENT });
    await window.__gw.settled();
    await new Promise((ok) => setTimeout(ok, 50));
    const child = W.webWins.value.find((w) => w.id === CHILD);
    if (!child) return [`the dialog (KWin ${KWIN_CHILD}, parent ${PARENT}) made no web window: ${JSON.stringify(W.webWins.value)}`];
    const fails = [...modelFails(S, W, child, p0), ...placeFails(W, child, parent, a), ...zFails(W), ...(await closeFails(W, closed))];
    return fails.filter(Boolean);
  } finally {
    B.powos.webwindows = was;
    W.webWins.value = [];
    S.page.value = 0;
  }
}
