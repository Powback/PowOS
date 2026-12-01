/**
 * The settings screens' parts (screens.tsx and the screens in their own files, e.g. voicesettings.tsx): the frame with
 * its back arrow and search highlight, sections, option rows, segmented controls and action pills.
 */
import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useRef } from "preact/hooks";
import { closeScreen, screenTarget } from "../screens.ts";
import { Icon, type IconName } from "./icons.tsx";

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
export function Frame({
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

/** An icon and a word, as a pill: an action on a row. */
export function Action({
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

export function Section({ icon, title, actions, children }: { icon: IconName; title: string; actions?: ComponentChildren; children: ComponentChildren }) {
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

/** An on/off choice as a segmented control: the picked half fills with the accent. */
export function Segmented({ options, picked, onPick }: { options: string[]; picked: number; onPick: (i: number) => void }) {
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

/** A labeled option row: the label, then its control. */
export function Option({ label, children }: { label: string; children: ComponentChildren }) {
  return (
    <div class="scr-option" data-setting={label}>
      <span class="scr-option-label muted">{label}</span>
      <div class="scr-option-control">{children}</div>
    </div>
  );
}
