/**
 * The bar clock's calendar (ui/panelstatus.tsx): a month at a time, today marked, the months steppable - the one
 * thing nobody gives up a desktop panel without.
 *
 * This is NEW code on purpose, and the only piece of the bar that is: the phone's shell has no calendar anywhere
 * (its clock is a status strip and a lock face, ui/chrome.tsx and ui/lock.tsx - neither has a month grid), so there
 * was nothing to reuse. Everything else the bar shows is the phone's own component. It is written to be the shell's
 * calendar, not the panel's: it takes no panel state, so home or a widget can render it as it is.
 *
 * The weekday names and the month name come from the user's locale (Intl), never a list of English in the source;
 * the week starts on the locale's own first day where the browser says (Intl.Locale weekInfo), else Monday.
 */
import { useState } from "preact/hooks";
import { useMinuteClock } from "./time.ts";

/** The locale's first day of the week, 0 = Sunday (Intl.Locale weekInfo; without it Monday, as most of the world). */
function firstDay(): number {
  const locale = new Intl.Locale(navigator.language) as Intl.Locale & { weekInfo?: { firstDay: number }; getWeekInfo?: () => { firstDay: number } };
  const info = locale.getWeekInfo?.() ?? locale.weekInfo;
  // weekInfo counts 1 = Monday .. 7 = Sunday; Date counts 0 = Sunday.
  return info ? info.firstDay % 7 : 1;
}

/** The days of the grid: the whole month, with the days before it that fill its first week (null: an empty cell). */
function monthDays(year: number, month: number): (number | null)[] {
  const lead = (new Date(year, month, 1).getDay() - firstDay() + 7) % 7;
  const days = new Date(year, month + 1, 0).getDate();
  return [...Array(lead).fill(null), ...Array.from({ length: days }, (_, i) => i + 1)];
}

/** The weekday initials in the locale's order, starting at its own first day. */
function weekdays(): string[] {
  const fmt = new Intl.DateTimeFormat([], { weekday: "narrow" });
  // 2024-01-07 was a Sunday: day 0 of Date's week, whatever the locale starts on.
  return Array.from({ length: 7 }, (_, i) => fmt.format(new Date(2024, 0, 7 + ((firstDay() + i) % 7))));
}

export function Calendar() {
  const today = useMinuteClock();
  const [shift, setShift] = useState(0);
  const at = new Date(today.getFullYear(), today.getMonth() + shift, 1);
  const days = monthDays(at.getFullYear(), at.getMonth());
  const isToday = (d: number) => shift === 0 && d === today.getDate();
  return (
    <div class="cal">
      <div class="cal-head">
        <button type="button" class="cal-step" aria-label="previous month" onClick={() => setShift(shift - 1)}>‹</button>
        <span class="cal-month">{at.toLocaleDateString([], { month: "long", year: "numeric" })}</span>
        <button type="button" class="cal-step" aria-label="next month" onClick={() => setShift(shift + 1)}>›</button>
        {shift !== 0 && (
          <button type="button" class="cal-today" onClick={() => setShift(0)}>
            today
          </button>
        )}
      </div>
      <div class="cal-grid">
        {weekdays().map((d, i) => (
          <span key={`w${i}`} class="cal-weekday">
            {d}
          </span>
        ))}
        {days.map((d, i) => (
          <span key={i} class={`cal-day${d == null ? " cal-blank" : ""}${d != null && isToday(d) ? " cal-today-day" : ""}`}>
            {d ?? ""}
          </span>
        ))}
      </div>
    </div>
  );
}
