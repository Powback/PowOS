/**
 * tmux's control mode (tmux -C, `powos terms attach --control`): the lines a control client reads, parsed, and the
 * commands it writes, each matched to its reply.
 *
 * The stream is bytes, split at LF only (the far end's terminal is raw: lib/apps/powos-terms raw_stdin). A line is
 * either a reply's body (between %begin and %end/%error) or a notification (%output, %layout-change, ...). %output's
 * data has every byte below space and the backslash written as \ooo (octal); bytes from 0x80 come as they are, so an
 * escape sequence or a UTF-8 character can be split over two %output lines - the bytes go to the terminal in order and
 * it joins them. A line can also arrive in two chunks: the rest is kept until its LF.
 *
 * Replies: tmux answers commands in the order it gets them; a block whose flags have bit 1 is an answer to this
 * client's command (the block tmux sends for the attach itself has flags 0 and answers nothing).
 */

export interface Reply {
  ok: boolean;
  /** The reply's lines as bytes (capture-pane -e's escapes included: replies aren't octal-escaped). */
  raw: Uint8Array[];
  /** The same lines as text (UTF-8). */
  lines: string[];
}

export interface TmuxControlEvents {
  /** A pane's output (%output, %extended-output), unescaped. */
  output?(pane: string, data: Uint8Array): void;
  /** %layout-change @window layout visible-layout flags. */
  layout?(window: string, layout: string): void;
  /** %window-pane-changed @window %pane: the window's active pane. */
  paneChanged?(window: string, pane: string): void;
  /** %exit [reason]: the client is gone (detached, the session ended, the server died). */
  exit?(reason: string): void;
  /** Any other notification: its name without the % and the rest of the line. */
  notify?(name: string, rest: string): void;
}

const LF = 0x0a;
const BACKSLASH = 0x5c;
const latin1 = new TextDecoder("latin1");
const utf8 = new TextDecoder();

/** %output's data: \ooo back to its byte, every other byte as it is. */
export function unescapeOctal(bytes: Uint8Array): Uint8Array {
  if (!bytes.includes(BACKSLASH)) return bytes;
  const out = new Uint8Array(bytes.length);
  let n = 0;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b === BACKSLASH && i + 3 < bytes.length && isOct(bytes[i + 1]) && isOct(bytes[i + 2]) && isOct(bytes[i + 3])) {
      out[n++] = ((bytes[i + 1] - 48) << 6) | ((bytes[i + 2] - 48) << 3) | (bytes[i + 3] - 48);
      i += 3;
    } else out[n++] = b;
  }
  return out.subarray(0, n);
}
const isOct = (b: number | undefined) => b != null && b >= 48 && b <= 55;

/** The bytes of a key or a paste as send-keys -H's hex arguments, in commands of at most [per] bytes each. */
export function sendKeysCommands(bytes: Uint8Array, per = 512): string[] {
  const cmds: string[] = [];
  for (let i = 0; i < bytes.length; i += per) {
    const hex = Array.from(bytes.subarray(i, i + per), (b) => b.toString(16).padStart(2, "0")).join(" ");
    cmds.push(`send-keys -H ${hex}`);
  }
  return cmds;
}

/** A value inside a command line: single-quoted for tmux's parser. */
export const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export class TmuxControl {
  /** The start of a line whose LF hasn't come yet. */
  private partial: Uint8Array = new Uint8Array(0);
  /** The reply being read (between %begin and %end), and whether it answers one of ours. */
  private block: { raw: Uint8Array[]; ours: boolean } | null = null;
  /** Our commands' replies still to come, oldest first. */
  private waiting: ((r: Reply) => void)[] = [];
  exited = false;

  constructor(
    /** Writes a command line (its LF added here) to the client's stdin. */
    private readonly write: (line: string) => void,
    readonly on: TmuxControlEvents = {},
  ) {}

  /**
   * Runs [cmd]; its reply. A command line can't hold a LF (tmux would take the rest as a second command). [atReply]
   * runs as the reply's %end is read, before any line after it: what came before it is older than the reply, what
   * comes after newer (the promise resolves a microtask later, after the rest of the chunk is parsed).
   */
  command(cmd: string, atReply?: (r: Reply) => void): Promise<Reply> {
    if (/[\r\n]/.test(cmd)) return Promise.reject(new Error("tmux command with a line break"));
    if (this.exited) return Promise.resolve({ ok: false, raw: [], lines: ["client exited"] });
    return new Promise((resolve) => {
      this.waiting.push((r) => (atReply?.(r), resolve(r)));
      this.write(cmd + "\n");
    });
  }

  /** The client's output, in any chunks. */
  feed(chunk: Uint8Array) {
    let start = 0;
    let data = chunk;
    if (this.partial.length) {
      data = new Uint8Array(this.partial.length + chunk.length);
      data.set(this.partial);
      data.set(chunk, this.partial.length);
      this.partial = new Uint8Array(0);
    }
    for (let i = data.indexOf(LF); i >= 0; i = data.indexOf(LF, start)) {
      this.line(data.subarray(start, i));
      start = i + 1;
    }
    if (start < data.length) this.partial = data.slice(start);
  }

  private line(raw: Uint8Array) {
    // A CR before the LF: a far end whose terminal wasn't raw after all.
    if (raw.length && raw[raw.length - 1] === 0x0d) raw = raw.subarray(0, raw.length - 1);
    const head = latin1.decode(raw.subarray(0, Math.min(raw.length, 24)));
    if (this.block) return this.blockLine(raw, head);
    if (head.startsWith("%begin ")) {
      const flags = Number(latin1.decode(raw).split(" ")[3] ?? 0);
      this.block = { raw: [], ours: (flags & 1) === 1 };
      return;
    }
    // Not a notification: an echo of what was typed (a far end that wasn't raw), dropped.
    if (raw[0] !== 0x25) return;
    if (head.startsWith("%output ") || head.startsWith("%extended-output ")) return this.output(raw, head);
    this.notification(utf8.decode(raw));
  }

  /** A reply's line, or its %end / %error. */
  private blockLine(raw: Uint8Array, head: string) {
    if (head.startsWith("%end ") || head.startsWith("%error ")) return this.endBlock(head.startsWith("%end "));
    this.block!.raw.push(raw.slice());
  }

  /** %output %pane data, or %extended-output %pane age ... : data. */
  private output(raw: Uint8Array, head: string) {
    if (head.startsWith("%output ")) {
      const sp = raw.indexOf(0x20, 8);
      if (sp >= 0) this.on.output?.(latin1.decode(raw.subarray(8, sp)), unescapeOctal(raw.subarray(sp + 1)));
      return;
    }
    const sep = indexOfSeq(raw, [0x20, 0x3a, 0x20]);
    if (sep < 0) return;
    this.on.output?.(latin1.decode(raw.subarray(17, sep)).split(" ")[0], unescapeOctal(raw.subarray(sep + 3)));
  }

  private notification(text: string) {
    const sp = text.indexOf(" ");
    const name = (sp < 0 ? text : text.slice(0, sp)).slice(1);
    const rest = sp < 0 ? "" : text.slice(sp + 1);
    const [first, second = ""] = rest.split(" ");
    const known: Record<string, () => void> = {
      "layout-change": () => this.on.layout?.(first, second),
      "window-pane-changed": () => this.on.paneChanged?.(first, second),
      exit: () => this.exit(rest),
    };
    (known[name] ?? (() => this.on.notify?.(name, rest)))();
  }

  private exit(reason: string) {
    this.exited = true;
    // Nothing will answer now.
    for (const w of this.waiting.splice(0)) w({ ok: false, raw: [], lines: ["client exited"] });
    this.on.exit?.(reason);
  }

  private endBlock(ok: boolean) {
    const b = this.block!;
    this.block = null;
    if (!b.ours) return;
    this.waiting.shift()?.({ ok, raw: b.raw, lines: b.raw.map((l) => utf8.decode(l)) });
  }
}

function indexOfSeq(a: Uint8Array, seq: number[]) {
  outer: for (let i = a.indexOf(seq[0]); i >= 0 && i + seq.length <= a.length; i = a.indexOf(seq[0], i + 1)) {
    for (let j = 1; j < seq.length; j++) if (a[i + j] !== seq[j]) continue outer;
    return i;
  }
  return -1;
}
