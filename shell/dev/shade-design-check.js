/**
 * The shade against docs/DESIGN-LANGUAGE.md (design wave 4; design-audit/gaps.md §3 notifications, §4 control center):
 * gate.mjs's shade-design-{folded,unfolded} cases, in the shade's page (mode=shade).
 * SD1 (§2 THE backdrop): the notification panel names no blur of its own (no backdrop-filter; the host blurs the
 *      window at --shade-blur-native = --backdrop-blur-native) and no tint of its own over the scrim's; its corners on
 *      the radius scale.
 * SD2 (§6 no pop-ins): a notification's big picture is in the card (loaded) while it's folded, hidden; opened, it is
 *      shown with its fade running - it used to be mounted on open, 0 tall until it loaded.
 * SD3 (§6): a category opened in place (the eight-tile layout; unfolded, the whole view's members) - its members fade in, each with an
 *      animation, not just the row growing round them.
 * SD4 (§7): a long press on a control that opens its page fires one haptic tick.
 * SD5: every open says the shade's full blur radius again (a stale 0 left home showing through, 11-30).
 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SCALE = new Set(["0px", "8px", "12px", "20px", "999px", "50%"]);
const PICTURE = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="#4285f4"/></svg>')}`;

/** [el]'s material against THE backdrop: no blur or tint of its own, its corners on the scale. */
function material(el, what, at) {
  const cs = getComputedStyle(el);
  const fails = [];
  const bf = cs.backdropFilter || cs.webkitBackdropFilter;
  if (bf && bf !== "none") fails.push(`${at}: SD1: ${what} has its own backdrop-filter ${bf} (§2: the host's blur is THE backdrop)`);
  if (cs.backgroundColor !== "rgba(0, 0, 0, 0)" || cs.backgroundImage !== "none") fails.push(`${at}: SD1: ${what} paints a tint of its own (${cs.backgroundColor}) over the scrim's`);
  const corners = ["borderTopLeftRadius", "borderTopRightRadius", "borderBottomLeftRadius", "borderBottomRightRadius"];
  return [...fails, ...corners.filter((c) => !SCALE.has(cs[c])).map((c) => `${at}: SD1: ${what}'s ${c} ${cs[c]} is off the radius scale`)];
}

export async function panelMaterial(at) {
  const S = await importShim("./state.ts");
  S.panel.value = "notifications";
  S.notif.value = true;
  await sleep(500);
  const p = document.querySelector(".notif-panel");
  if (!p) return [`${at}: SD1: no .notif-panel`];
  // The base rule, whatever layout overrides it: a probe panel outside the shade's body.
  const probe = document.createElement("div");
  probe.className = "notif-panel";
  probe.style.visibility = "hidden";
  document.body.append(probe);
  const fails = [...material(p, "the panel", at), ...material(probe, "the panel's own rule", at)];
  probe.remove();
  const root = getComputedStyle(document.documentElement);
  const blur = root.getPropertyValue("--shade-blur-native").trim();
  const want = root.getPropertyValue("--backdrop-blur-native").trim();
  if (blur !== want) fails.push(`${at}: SD1: --shade-blur-native ${blur} is not THE backdrop's ${want}`);
  return fails;
}

/**
 * SD5 (the user 11-30: "Shade has no background on the cover screen: home shows through and overlaps it"): the page
 * lives across opens and the host keeps the radius said last - a shade.blur(0) (glass-cost.sh's css mode) left every
 * later pull with no blur behind the thin tint. Each open says the full radius (--shade-blur-native) again.
 */
export async function radiusOnOpen(at) {
  const S = await importShim("./state.ts");
  const { powos } = await importShim("./bridge.ts");
  S.notif.value = false;
  await sleep(500);
  const own = powos.shade.blur;
  const sent = [];
  powos.shade.blur = async (dp) => void sent.push(dp);
  try {
    await powos.shade.blur(0);
    sent.length = 0;
    S.panel.value = "notifications";
    S.notif.value = true;
    await sleep(400);
  } finally {
    powos.shade.blur = own;
  }
  const want = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--shade-blur-native"));
  return sent.at(-1) === want ? [] : [`${at}: SD5: an open after shade.blur(0) sent ${JSON.stringify(sent)}, not the full radius ${want} - the shade stays unblurred`];
}

/** A tap on [card]'s body, as a finger's (notifications.tsx openCards). */
function tapBody(card) {
  const body = card.querySelector(".notif-text");
  const o = { bubbles: true, clientX: 60, clientY: 60, pointerId: 3, isPrimary: true };
  body.dispatchEvent(new PointerEvent("pointerdown", o));
  body.dispatchEvent(new PointerEvent("pointerup", o));
  body.click();
}

/** The opened card's picture: shown, fading in, its height there. */
function pictureShown(img, at) {
  if (getComputedStyle(img).display === "none") return [`${at}: SD2: the opened card's picture isn't shown`];
  if (!img.getAnimations().some((a) => a.animationName === "notif-picture-in")) return [`${at}: SD2: the picture appears with no fade (a pop-in)`];
  const h = img.getBoundingClientRect().height;
  return h < 20 ? [`${at}: SD2: the picture is ${h} px tall on open (not loaded)`] : [];
}

export async function picture(at) {
  const now = Math.floor(Date.now() / 1000);
  window.__mockEvents.emit("notifications.changed", {
    available: true,
    items: [{ key: "pic-0", app: "Photos", pkg: "test.photos", title: "Shared album", text: "3 new photos", time: now - 60, icon: null, clearable: true, profile: null, conversation: false, picture: PICTURE }],
  });
  await sleep(600);
  const card = [...document.querySelectorAll(".notif-panel.shown .notif.tile")].find((c) => c.textContent.includes("Shared album"));
  if (!card) return [`${at}: SD2: the picture's card isn't in the shade`];
  const img = card.querySelector(".notif-picture");
  if (!img) return [`${at}: SD2: the folded card has no (hidden) picture: it would mount, unloaded, on open`];
  const fails = getComputedStyle(img).display === "none" ? [] : [`${at}: SD2: the picture shows on a folded card`];
  for (let i = 0; i < 50 && !img.complete; i++) await sleep(20);
  if (!img.naturalWidth) fails.push(`${at}: SD2: the hidden picture isn't loaded before the card opens`);
  tapBody(card);
  await sleep(30);
  if (!card.classList.contains("expanded")) return [...fails, `${at}: SD2: a tap didn't open the card`];
  return [...fails, ...pictureShown(img, at)];
}

export async function members(at) {
  const S = await importShim("./state.ts");
  const X = await importShim("./ui/ccexpand.ts");
  const was = S.ccV3.value, whole = X.ccExpanded.value;
  S.ccV3.value = "tiles";
  // Unfolded the whole view is the default (every member already shown): a category opens in place only folded up.
  X.ccExpanded.value = false;
  await sleep(500);
  const fails = [];
  try {
    const more = document.querySelector(".notif-panel .cc-tile .cc-more");
    if (!more) {
      // The whole view (unfolded's default, ccexpand.ts): every category's members already under it - they arrive
      // with their own fade (.cc-cell-subs cc-subs-in), nothing to open in place.
      const cells = [...document.querySelectorAll(".cc-cell.all > .cc-cell-subs")];
      if (!cells.length) return [`${at}: SD3: no category with members (no .cc-more, no whole view)`];
      const bare = cells.filter((c) => getComputedStyle(c).animationName !== "cc-subs-in").length;
      return bare ? [`${at}: SD3: ${bare} of ${cells.length} categories' members appear without their fade`] : [];
    }
    more.click();
    await sleep(40);
    const subs = [...document.querySelectorAll(".cc-unfold.open .cc-subs > .cc-sub")];
    if (!subs.length) fails.push(`${at}: SD3: the opened category shows no members`);
    else if (!subs.every((s) => s.getAnimations().some((a) => a.playState === "running" || a.playState === "pending")))
      fails.push(`${at}: SD3: ${subs.filter((s) => !s.getAnimations().length).length} of ${subs.length} members appear without their own animation (a pop-in inside the growing row)`);
    more.click();
    await sleep(40);
    const row = document.querySelector(".cc-unfold:not(.open) .cc-subs");
    if (row && getComputedStyle(row).transitionProperty.indexOf("opacity") < 0) fails.push(`${at}: SD3: folding, the members don't fade (no opacity transition)`);
  } finally {
    S.ccV3.value = was;
    X.ccExpanded.value = whole;
    await sleep(300);
  }
  return fails;
}

export async function longPressHaptic(at) {
  if (!window.__hapticsMock) return [`${at}: SD4: no mock haptics`];
  const S = await importShim("./state.ts");
  S.ccV3.value = "v3";
  await sleep(400);
  const { powos } = await importShim("./bridge.ts");
  // A control with a page of its own: Wi-Fi's opens a quick page, the others the host's (stubbed: no page leaves).
  const btn = [...document.querySelectorAll(".notif-panel .cc3-cell[data-key] > .cc3-t")].find((b) => !["lockscreen", "screenshot"].includes(b.parentElement.dataset.key) && !/tests|fps/i.test(b.parentElement.dataset.key));
  if (!btn) return [`${at}: SD4: no control to hold`];
  const open = powos.qs.open;
  powos.qs.open = () => Promise.resolve();
  const t0 = window.__hapticsMock.tick;
  const b = btn.getBoundingClientRect();
  const ev = (type) => btn.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX: b.left + 4, clientY: b.top + 4, pointerId: 4, isPrimary: true, pointerType: "touch" }));
  try {
    ev("pointerdown");
    await sleep(700);
    ev("pointerup");
  } finally {
    powos.qs.open = open;
  }
  const n = window.__hapticsMock.tick - t0;
  return n === 1 ? [] : [`${at}: SD4: a long press opening ${btn.parentElement.dataset.key}'s page fired ${n} haptic ticks, not 1 (§7)`];
}
