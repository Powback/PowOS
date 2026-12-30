/**
 * WS1-WS3 (docs/WEB_WINDOWS.md 3.3): a window has the size of what is in it, and a launch keeps its placeholder until
 * the app is up. Runs in the page over a mock host; the sizes and gaps are Steam's own (window-log 12-28 20:31: logo
 * 1.4 s, updater, a 1575x990 px sign-in window, all framed 1135x1364). The fold is the node side's (gate.mjs).
 */
const mods = async () => Promise.all(["./state.ts", "./ui/webwindows.tsx", "./bridge.ts"].map((m) => window.__gw.mod(m)));
const near = (a, b) => Math.abs(a - b) <= 1.5;
const body = (id) => document.querySelector(`.webwindow[data-wwid="${id}"] .webwindow-body`)?.getBoundingClientRect();
const settle = async () => (await window.__gw.settled(), await new Promise((ok) => setTimeout(ok, 60)));

function mockHost(opened) {
  let next = 700;
  return { enabled: async () => true, open: async (key, rect) => (opened.push({ key, rect }), next++), close: async () => true, input: async () => true };
}

/** An app's body measures [size] (its placeholder included), all of it inside the work area. */
function sized(W, id, size, what) {
  const b = body(id);
  const a = W.workArea();
  if (!b) return [`${what}: window ${id} is not shown`];
  return [
    (!near(b.width, size.width) || !near(b.height, size.height)) && `${what}: the app is ${size.width}x${size.height}, its window's body ${Math.round(b.width)}x${Math.round(b.height)}`,
    (b.left < a.left - 1 || b.right > a.right + 1 || b.bottom > a.bottom + 1) && `${what}: outside the work area (${Math.round(b.left)}..${Math.round(b.right)}, bottom ${Math.round(b.bottom)})`,
  ];
}

const LOGO = { width: 300, height: 190 };
const LOGIN = { width: 570.4, height: 358.5 };
const OWN = { width: 410, height: 505 };
const emit = (e, d) => window.__mockEvents.emit(e, d);

/** The run's helpers: Steam's window now, an offer of its next one, its body against [size]. */
function rig(S, W) {
  const page = S.pages.value[S.page.value];
  const now = () => W.webWins.value.find((w) => w.key === "l:steam");
  return {
    now,
    start: () => W.openWebWindow("l:steam", "Steam", page),
    offer: (kwin, size) => W.adoptWebWindow({ kwin, key: "l:steam", label: "Steam", ownFrame: true, own: size }, page),
    is: (size, what) => sized(W, now()?.id, size, what),
  };
}

/** The tap, then Steam's logo window: it takes the placeholder at its own size; its first frame ends the indicator. */
async function logoStep(W, r, opened) {
  await r.start();
  await settle();
  await r.offer(1, LOGO);
  await settle();
  const line = document.querySelector(".ww-phase")?.textContent ?? "";
  const at = opened[0]?.rect;
  const fails = [
    ...r.is(LOGO, "Steam's logo window"),
    !(near(at?.width, LOGO.width) && near(at?.height, LOGO.height)) && `the host opened it at ${JSON.stringify(at)}, not at its own size`,
    !line.startsWith("Starting") && "the launch's line went before the app's first frame",
  ];
  emit("webwindows.live", r.now().id);
  await settle();
  return [...fails, document.querySelector(".ww-placeholder") && "the loading indicator stayed after the first frame"];
}

/** The logo closes itself: the launch goes on in the same frame, and the sign-in window takes it. */
async function nextWindowStep(W, r) {
  const el = document.querySelector(".webwindow");
  emit("webwindows.closed", r.now().id);
  await settle();
  const between = r.now()?.pending && el.isConnected && el.querySelector(".ww-progress");
  await r.offer(2, LOGIN);
  await settle();
  const fails = [
    !between && "between Steam's windows nothing shows it is starting",
    W.webWins.value.length !== 1 && `${W.webWins.value.length} windows, not one (the next one did not take the placeholder)`,
    ...r.is(LOGIN, "Steam's sign-in window"),
  ];
  emit("webwindows.live", r.now().id);
  return fails;
}

/** The app resizes itself; one larger than the screen that takes no other size keeps its shape; maximised stays. */
async function ownSizeStep(W, r) {
  const id = r.now()?.id;
  emit("webwindows.ownsize", { id, ...OWN, refused: false });
  await settle();
  const fails = r.is(OWN, "an app that resized itself");
  emit("webwindows.ownsize", { id, width: 1600, height: 960, refused: true });
  await settle();
  const b = body(id);
  fails.push(Math.abs(b.width / b.height - 1600 / 960) > 0.02 && `a fixed-size app larger than the screen lost its shape: ${Math.round(b.width)}x${Math.round(b.height)}`);
  W.toggleMaximise(id);
  const max = r.now().w;
  emit("webwindows.ownsize", { id, ...OWN, refused: false });
  fails.push(r.now().w !== max && "a maximised window left its place for its app's size");
  W.toggleMaximise(id);
  await settle();
  return fails;
}

/** Closed under the user's finger in the app: gone, no placeholder. No next window at all: the placeholder goes. */
async function endStep(W, r) {
  const finger = { bubbles: true, pointerId: 5, isPrimary: true, clientX: 200, clientY: 300 };
  const el = document.querySelector(".webwindow-body");
  for (const type of ["pointerdown", "pointerup"]) el.dispatchEvent(new PointerEvent(type, finger));
  emit("webwindows.closed", r.now().id);
  await settle();
  const back = r.now() && "a window the user closed in its app came back as a placeholder";
  W.LINUX_START.ms = 150;
  await r.start();
  await r.offer(3, LOGO);
  emit("webwindows.closed", r.now().id);
  const none = !r.now()?.pending && "a splash that closed left no placeholder";
  await new Promise((ok) => setTimeout(ok, 300));
  return [back, none, r.now() && "a launch with no next window kept its placeholder"];
}

export async function wwSizeCheck() {
  const [S, W, B] = await mods();
  const opened = [];
  const was = { ww: B.powos.webwindows, launch: B.powos.apps.launch, ms: W.LINUX_START.ms };
  B.powos.webwindows = mockHost(opened);
  B.powos.apps.launch = async () => true;
  W.webWins.value = [];
  W.tilings.value = {};
  const r = rig(S, W);
  try {
    return [...(await logoStep(W, r, opened)), ...(await nextWindowStep(W, r)), ...(await ownSizeStep(W, r)), ...(await endStep(W, r))].filter(Boolean);
  } finally {
    W.LINUX_START.ms = was.ms;
    W.webWins.value = [];
    B.powos.webwindows = was.ww;
    B.powos.apps.launch = was.launch;
  }
}

/** WS3: a floating window put at the unfolded screen's right; [foldState] tells it after each screen change. */
export async function foldPut() {
  const [S, W] = await mods();
  W.tilings.value = {};
  W.webWins.value = [{ id: 720, key: "a:gate.term/.Main", label: "Term", page: S.pages.value[0], x: 145, y: 90, w: 411, h: 530, live: true }];
  await settle();
  return foldState();
}
export async function foldState() {
  const [, W] = await mods();
  await settle();
  const r = document.querySelector('.webwindow[data-wwid="720"]')?.getBoundingClientRect();
  const a = W.workArea();
  return { l: r?.left, r: r?.right, b: r?.bottom, w: r?.width, h: r?.height, area: a, model: W.webWins.value.find((w) => w.id === 720) };
}
export async function foldDone() {
  (await mods())[1].webWins.value = [];
}
