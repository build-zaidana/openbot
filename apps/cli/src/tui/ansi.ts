const ESC = "\u001b";

export const SCREEN = {
  enterAlt: `${ESC}[?1049h`,
  exitAlt: `${ESC}[?1049l`,
  hideCursor: `${ESC}[?25l`,
  showCursor: `${ESC}[?25h`,
  clearAll: `${ESC}[2J${ESC}[H`,
  beginSync: `${ESC}[?2026h`,
  endSync: `${ESC}[?2026l`,
  clearLine: `${ESC}[2K`,
  moveTo: (row1: number, col1: number) => `${ESC}[${Math.max(1, row1)};${Math.max(1, col1)}H`,
};

export type KeyInput =
  | { kind: "char"; value: string }
  | { kind: "enter" }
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
  | { kind: "ctrl"; key: string };

export function parseKeyInputs(chunk: Buffer | string): KeyInput[] {
  const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
  const events: KeyInput[] = [];
  let index = 0;

  while (index < text.length) {
    const ch = text[index];
    if (ch === undefined) break;
    const code = ch.charCodeAt(0);

    if (ch === ESC) {
      const next = text[index + 1];
      if (next === "[" || next === "O") {
        const prefix = text.slice(index, index + 6);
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

    if (ch === "\r" || ch === "\n") {
      events.push({ kind: "enter" });
      if (ch === "\r" && text[index + 1] === "\n") index += 2;
      else index += 1;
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

export class DifferentialScreenRenderer {
  readonly #write: (text: string) => void;
  #previousLines: string[] = [];
  #lastCols = 0;
  #lastRows = 0;
  #entered = false;

  constructor(write: (text: string) => void) {
    this.#write = write;
  }

  enter(): void {
    if (this.#entered) return;
    this.#entered = true;
    this.#previousLines = [];
    this.#write(`${SCREEN.enterAlt}${SCREEN.hideCursor}${SCREEN.clearAll}`);
  }

  leave(): void {
    if (!this.#entered) return;
    this.#entered = false;
    this.#previousLines = [];
    this.#write(`${SCREEN.showCursor}${SCREEN.exitAlt}`);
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
