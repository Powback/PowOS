/**
 * Where the sound goes, in the control center (the desktop's answer to the phone's silent / vibrate / ring cycle).
 * A PC has several outputs at once - speakers, a headset, the monitor over HDMI, a capture card - and switching
 * between them is the control a desktop user reaches for most; a phone has one and picks it inside the media card
 * (media.output), so there is no phone component to reuse here. This is the one genuinely desktop-only piece of the
 * control center.
 *
 * It is NOT new chrome: the list is the `cc-pick` card the remote-input and focus pickers already spring open
 * (control.tsx RemotePick / FocusPick), and the button that opens it sits in the volume slider's end slot - the slot
 * the phone's auto-brightness "A" uses - so the Slider component takes it with no change at all.
 *
 * Shown only where the host says there is more than one output (qs.caps().outputs, ui/controldesk.ts): hide, don't
 * fake. Per-app volume belongs here too and is not built: powos-shell serves audio.outputs / audio.setOutput and no
 * per-stream area yet, so there is no row for it rather than a dead one.
 */
import { signal } from "@preact/signals";
import { useEffect } from "preact/hooks";
import { powos } from "../bridge.ts";
import type { AudioOutput } from "../types.ts";
import { Icon, type IconName } from "./icons.tsx";
import { tick } from "./haptics.ts";

/** The outputs as the host last listed them ("audio.changed" says they moved). */
export const outputs = signal<AudioOutput[]>([]);
/** The picker is open under the volume slider. */
export const audioPicking = signal(false);

let warned = false;
export function askOutputs() {
  if (!powos.audio) return;
  powos.audio.outputs().then(
    (o) => (outputs.value = o),
    (e) => {
      if (warned) return;
      warned = true;
      console.warn("[cc] audio.outputs rejected:", e);
    },
  );
}
powos.on("audio.changed", askOutputs);

export const activeOutput = () => outputs.value.find((o) => o.active) ?? null;

/**
 * An output's name as a line of a control center, not as PipeWire writes it: "G935 Gaming Headset Analog Stereo" is
 * the headset, and the profile it is on is not what the user is choosing between.
 */
export const shortOutput = (label: string) => label.replace(/\s+(analog|digital)\s+stereo.*$/i, "").trim() || label;

const iconOf = (o: AudioOutput): IconName => (/hdmi|displayport|\bdp\b|monitor/i.test(o.label) ? "monitor" : /head|bluetooth|wireless/i.test(o.label) ? "speakerWireless" : "volumeHigh");

/** The button in the volume slider's end slot: the active output, and a tap opens the list. */
export function OutputButton() {
  const o = activeOutput();
  return (
    <button
      type="button"
      class={`cc-auto ${audioPicking.value ? "on" : ""}`}
      aria-label={o ? `sound out: ${shortOutput(o.label)}` : "sound out"}
      aria-expanded={audioPicking.value}
      onClick={() => (tick(), (audioPicking.value = !audioPicking.value))}
    >
      <Icon name={audioPicking.value ? "chevronUp" : "chevronDown"} />
    </button>
  );
}

/** The outputs, one chip each, the active one marked; a click moves the sound there. */
export function AudioPanel() {
  const open = audioPicking.value;
  useEffect(() => {
    if (open) askOutputs();
  }, [open]);
  if (!open || !outputs.value.length) return null;
  const pick = (o: AudioOutput) => {
    tick();
    powos.audio?.setOutput(o.id).then(askOutputs, askOutputs);
  };
  return (
    <div class="cc-pick cc-outputs">
      <span class="cc-pick-head muted">sound out</span>
      <span class="cc-pick-row">
        {outputs.value.map((o) => (
          <button type="button" key={o.id} class={`cc-chip ${o.active ? "on" : ""}`} onClick={() => pick(o)}>
            <Icon name={iconOf(o)} />
            <span>{shortOutput(o.label)}</span>
          </button>
        ))}
      </span>
    </div>
  );
}
