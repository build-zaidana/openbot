const ESC = "\u001b";
const PASTE_START = `${ESC}[200~`;
const PASTE_END = `${ESC}[201~`;
const SGR_MOUSE_PATTERN = new RegExp(`^${ESC}\\[<(\\d+);(\\d+);(\\d+)([Mm])`, "u");

export const SCREEN = {
  enterAlt: `${ESC}[?1049h`,
  exitAlt: `${ESC}[?1049l`,
  hideCursor: `${ESC}[?25l`,
  showCursor: `${ESC}[?25h`,
  clearAll: `${ESC}[2J${ESC}[H`,
  beginSync: `${ESC}[?2026h`,
  endSync: `${ESC}[?2026l`,
  enableBracketedPaste: `${ESC}[?2004h`,
  disableBracketedPaste: `${ESC}[?2004l`,
  enableMouse: `${ESC}[?1000h${ESC}[?1006h`,
  disableMouse: `${ESC}[?1006l${ESC}[?1000l`,
  clearLine: `${ESC}[2K`,
  moveTo: (row1: number, col1: number) => `${ESC}[${Math.max(1, row1)};${Math.max(1, col1)}H`,
};

export type KeyInput =
  | { kind: "char"; value: string }
  | { kind: "paste"; text: string }
  | { kind: "enter" }
  | { kind: "newline" }
  | { kind: "tab" }
  | { kind: "shift-tab" }
  | { kind: "backspace" }
  | { kind: "delete" }
  | { kind: "escape" }
  | { kind: "up" }
  | { kind: "down" }
  | { kind: "left" }
  | { kind: "right" }
  | { kind: "home" }
  | { kind: "end" }
  | { kind: "page-up" }
  | { kind: "page-down" }
  | { kind: "ctrl"; key: string }
  | { kind: "mouse-wheel"; direction: "up" | "down"; col1: number; row1: number }
  | { kind: "mouse-click"; button: "left" | "middle" | "right"; col1: number; row1: number };

function parseNonPasteSegment(text: string): KeyInput[] {
  const events: KeyInput[] = [];
  let index = 0;

  while (index < text.length) {
    const ch = text[index];
    if (ch === undefined) break;
    const code = ch.charCodeAt(0);

    if (ch === ESC) {
      const next = text[index + 1];
      if (next === "\r" || next === "\n") {
        events.push({ kind: "newline" });
        index += next === "\r" && text[index + 2] === "\n" ? 3 : 2;
        continue;
      }

      if (next === "[" || next === "O") {
        const rest = text.slice(index);
        const mouseMatch = SGR_MOUSE_PATTERN.exec(rest);
        if (mouseMatch) {
          const btn = Number.parseInt(mouseMatch[1] ?? "0", 10);
          const col1 = Number.parseInt(mouseMatch[2] ?? "1", 10);
          const row1 = Number.parseInt(mouseMatch[3] ?? "1", 10);
          const state = mouseMatch[4] ?? "M";
          if (btn === 64) {
            events.push({ kind: "mouse-wheel", direction: "up", col1, row1 });
          } else if (btn === 65) {
            events.push({ kind: "mouse-wheel", direction: "down", col1, row1 });
          } else if (state === "M" && (btn & 32) === 0) {
            const base = btn & 3;
            const button = base === 0 ? "left" : base === 1 ? "middle" : "right";
            events.push({ kind: "mouse-click", button, col1, row1 });
          }
          index += mouseMatch[0].length;
          continue;
        }

        const prefix = rest.slice(0, 14);
        if (prefix.startsWith(`${ESC}[13;2u`) || prefix.startsWith(`${ESC}[13;3u`)) {
          events.push({ kind: "newline" });
          index += 7;
          continue;
        }
        if (prefix.startsWith(`${ESC}[27;2;13~`) || prefix.startsWith(`${ESC}[27;3;13~`)) {
          events.push({ kind: "newline" });
          index += 10;
          continue;
        }
        if (prefix.startsWith(`${ESC}[A`) || prefix.startsWith(`${ESC}OA`)) {
          events.push({ kind: "up" });
          index += 3;
          continue;
        }
        if (prefix.startsWith(`${ESC}[B`) || prefix.startsWith(`${ESC}OB`)) {
          events.push({ kind: "down" });
          index += 3;
          continue;
        }
        if (prefix.startsWith(`${ESC}[C`) || prefix.startsWith(`${ESC}OC`)) {
          events.push({ kind: "right" });
          index += 3;
          continue;
        }
        if (prefix.startsWith(`${ESC}[D`) || prefix.startsWith(`${ESC}OD`)) {
          events.push({ kind: "left" });
          index += 3;
          continue;
        }
        if (prefix.startsWith(`${ESC}[H`) || prefix.startsWith(`${ESC}OH`)) {
          events.push({ kind: "home" });
          index += 3;
          continue;
        }
        if (prefix.startsWith(`${ESC}[F`) || prefix.startsWith(`${ESC}OF`)) {
          events.push({ kind: "end" });
          index += 3;
          continue;
        }
        if (prefix.startsWith(`${ESC}[Z`)) {
          events.push({ kind: "shift-tab" });
          index += 3;
          continue;
        }
        if (prefix.startsWith(`${ESC}[3~`)) {
          events.push({ kind: "delete" });
          index += 4;
          continue;
        }
        if (prefix.startsWith(`${ESC}[5~`)) {
          events.push({ kind: "page-up" });
          index += 4;
          continue;
        }
        if (prefix.startsWith(`${ESC}[6~`)) {
          events.push({ kind: "page-down" });
          index += 4;
          continue;
        }
        if (prefix.startsWith(`${ESC}[1~`) || prefix.startsWith(`${ESC}[7~`)) {
          events.push({ kind: "home" });
          index += 4;
          continue;
        }
        if (prefix.startsWith(`${ESC}[4~`) || prefix.startsWith(`${ESC}[8~`)) {
          events.push({ kind: "end" });
          index += 4;
          continue;
        }

        let end = index + 2;
        while (end < text.length) {
          const byte = text.charCodeAt(end);
          end += 1;
          if (byte >= 0x40 && byte <= 0x7e) break;
        }
        index = end;
        continue;
      }

      events.push({ kind: "escape" });
      index += 1;
      continue;
    }

    if (ch === "\r") {
      events.push({ kind: "enter" });
      index += text[index + 1] === "\n" ? 2 : 1;
      continue;
    }

    if (ch === "\n") {
      events.push({ kind: "newline" });
      index += 1;
      continue;
    }

    if (ch === "\t") {
      events.push({ kind: "tab" });
      index += 1;
      continue;
    }

    if (code === 0x7f || code === 0x08) {
      events.push({ kind: "backspace" });
      index += 1;
      continue;
    }

    if (code >= 1 && code <= 26) {
      const letter = String.fromCharCode(code + 96);
      events.push({ kind: "ctrl", key: letter });
      index += 1;
      continue;
    }

    if (code < 0x20) {
      index += 1;
      continue;
    }

    const fullPoint = text.codePointAt(index) ?? code;
    const glyph = String.fromCodePoint(fullPoint);
    events.push({ kind: "char", value: glyph });
    index += glyph.length;
  }

  return events;
}

export class TerminalInputParser {
  #inPaste = false;
  #pasteBuffer = "";

  feed(chunk: Buffer | string): KeyInput[] {
    let remaining = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    const events: KeyInput[] = [];

    while (remaining.length > 0) {
      if (this.#inPaste) {
        const endIdx = remaining.indexOf(PASTE_END);
        if (endIdx === -1) {
          this.#pasteBuffer += remaining;
          break;
        }
        this.#pasteBuffer += remaining.slice(0, endIdx);
        const normalized = this.#pasteBuffer.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
        events.push({ kind: "paste", text: normalized });
        this.#pasteBuffer = "";
        this.#inPaste = false;
        remaining = remaining.slice(endIdx + PASTE_END.length);
        continue;
      }

      const startIdx = remaining.indexOf(PASTE_START);
      if (startIdx === -1) {
        events.push(...parseNonPasteSegment(remaining));
        break;
      }

      if (startIdx > 0) {
        events.push(...parseNonPasteSegment(remaining.slice(0, startIdx)));
      }
      this.#inPaste = true;
      this.#pasteBuffer = "";
      remaining = remaining.slice(startIdx + PASTE_START.length);
    }

    return events;
  }
}

export function parseKeyInputs(chunk: Buffer | string): KeyInput[] {
  const parser = new TerminalInputParser();
  return parser.feed(chunk);
}

export class DifferentialScreenRenderer {
  readonly #write: (text: string) => void;
  #previousLines: string[] = [];
  #lastCols = 0;
  #lastRows = 0;
  #entered = false;
  #mouseEnabled = true;

  constructor(write: (text: string) => void) {
    this.#write = write;
  }

  get mouseEnabled(): boolean {
    return this.#mouseEnabled;
  }

  enter(enableMouse = true): void {
    if (this.#entered) return;
    this.#entered = true;
    this.#mouseEnabled = enableMouse;
    this.#previousLines = [];
    const mouseSeq = enableMouse ? SCREEN.enableMouse : "";
    this.#write(`${SCREEN.enterAlt}${SCREEN.enableBracketedPaste}${mouseSeq}${SCREEN.hideCursor}${SCREEN.clearAll}`);
  }

  setMouseTracking(enabled: boolean): void {
    this.#mouseEnabled = enabled;
    if (!this.#entered) return;
    this.#write(enabled ? SCREEN.enableMouse : SCREEN.disableMouse);
  }

  leave(): void {
    if (!this.#entered) return;
    this.#entered = false;
    this.#previousLines = [];
    this.#write(`${SCREEN.disableMouse}${SCREEN.disableBracketedPaste}${SCREEN.showCursor}${SCREEN.exitAlt}`);
  }

  render(lines: readonly string[], cols: number, rows: number, cursor: { row1: number; col1: number } | null): void {
    const sizeChanged = cols !== this.#lastCols || rows !== this.#lastRows;
    this.#lastCols = cols;
    this.#lastRows = rows;

    let buffer = SCREEN.beginSync;
    if (sizeChanged) {
      buffer += SCREEN.clearAll;
      this.#previousLines = [];
    }

    for (let row = 0; row < rows; row += 1) {
      const line = lines[row] ?? "";
      if (!sizeChanged && this.#previousLines[row] === line) continue;
      buffer += `${SCREEN.moveTo(row + 1, 1)}${SCREEN.clearLine}${line}`;
    }

    if (cursor) {
      buffer += `${SCREEN.moveTo(cursor.row1, cursor.col1)}${SCREEN.showCursor}`;
    } else {
      buffer += SCREEN.hideCursor;
    }
    buffer += SCREEN.endSync;
    this.#previousLines = lines.slice(0, rows);
    this.#write(buffer);
  }
}
