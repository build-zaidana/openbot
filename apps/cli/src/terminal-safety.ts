const ESC = "\u001b";
const SGR_SEQUENCE = new RegExp(`${ESC}\\[[0-9;]*m`, "gu");

export function colorsEnabled(env: NodeJS.ProcessEnv = process.env, isTty = Boolean(process.stdout.isTTY)): boolean {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return false;
  if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== "0") return true;
  if (env.TERM === "dumb") return false;
  return isTty;
}

function wrapAnsi(open: string, close: string, text: string, enabled = colorsEnabled()): string {
  if (!enabled || text.length === 0) return text;
  return `${ESC}[${open}m${text}${ESC}[${close}m`;
}

export const style = {
  bold: (text: string, enabled?: boolean) => wrapAnsi("1", "22", text, enabled),
  dim: (text: string, enabled?: boolean) => wrapAnsi("2", "22", text, enabled),
  italic: (text: string, enabled?: boolean) => wrapAnsi("3", "23", text, enabled),
  inverse: (text: string, enabled?: boolean) => wrapAnsi("7", "27", text, enabled),
  red: (text: string, enabled?: boolean) => wrapAnsi("31", "39", text, enabled),
  green: (text: string, enabled?: boolean) => wrapAnsi("32", "39", text, enabled),
  yellow: (text: string, enabled?: boolean) => wrapAnsi("33", "39", text, enabled),
  blue: (text: string, enabled?: boolean) => wrapAnsi("34", "39", text, enabled),
  magenta: (text: string, enabled?: boolean) => wrapAnsi("35", "39", text, enabled),
  cyan: (text: string, enabled?: boolean) => wrapAnsi("36", "39", text, enabled),
  gray: (text: string, enabled?: boolean) => wrapAnsi("90", "39", text, enabled),
  bgDark: (text: string, enabled?: boolean) => wrapAnsi("48;5;236", "49", text, enabled),
  bgAccent: (text: string, enabled?: boolean) => wrapAnsi("48;5;24", "49", text, enabled),
};

export function sanitizeTerminalText(input: string, allowNewlines = false): string {
  const normalized = allowNewlines ? input.replaceAll("\r\n", "\n").replaceAll("\r", "\n") : input;
  let output = "";
  for (const character of normalized) {
    const code = character.codePointAt(0) ?? 0;
    if (allowNewlines && code === 0x0a) {
      output += "\n";
      continue;
    }
    if (code === 0x09) {
      output += allowNewlines ? "  " : " ";
      continue;
    }
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      output += "?";
      continue;
    }
    output += character;
  }
  return output;
}

export function stripAnsi(text: string): string {
  return text.replaceAll(SGR_SEQUENCE, "");
}

function isZeroWidthCodePoint(code: number): boolean {
  return (
    code === 0x200b ||
    code === 0x200c ||
    code === 0x200d ||
    code === 0xfeff ||
    (code >= 0x0300 && code <= 0x036f) ||
    (code >= 0x1ab0 && code <= 0x1aff) ||
    (code >= 0x1dc0 && code <= 0x1dff) ||
    (code >= 0x20d0 && code <= 0x20ff) ||
    (code >= 0xfe00 && code <= 0xfe0f) ||
    (code >= 0xfe20 && code <= 0xfe2f)
  );
}

function isWideCodePoint(code: number): boolean {
  return (
    code >= 0x1100 &&
    (code <= 0x115f ||
      code === 0x2329 ||
      code === 0x232a ||
      (code >= 0x2e80 && code <= 0x3247 && code !== 0x303f) ||
      (code >= 0x3250 && code <= 0x4dbf) ||
      (code >= 0x4e00 && code <= 0xa4c6) ||
      (code >= 0xa960 && code <= 0xa97c) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe10 && code <= 0xfe19) ||
      (code >= 0xfe30 && code <= 0xfe6b) ||
      (code >= 0xff01 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6) ||
      (code >= 0x1f300 && code <= 0x1faff) ||
      (code >= 0x20000 && code <= 0x3fffd))
  );
}

export function charDisplayWidth(character: string): 0 | 1 | 2 {
  const code = character.codePointAt(0);
  if (code === undefined || code < 0x20 || (code >= 0x7f && code <= 0x9f)) return 0;
  if (isZeroWidthCodePoint(code)) return 0;
  return isWideCodePoint(code) ? 2 : 1;
}

export function displayWidth(text: string) {
  let width = 0;
  for (const character of stripAnsi(text)) {
    width += charDisplayWidth(character);
  }
  return width;
}

export function truncatePlain(text: string, maxColumns: number, ellipsis = "…"): string {
  const clean = sanitizeTerminalText(text, false);
  if (maxColumns <= 0) return "";
  if (displayWidth(clean) <= maxColumns) return clean;
  const suffixWidth = displayWidth(ellipsis);
  if (maxColumns <= suffixWidth) return ellipsis.slice(0, maxColumns);
  const budget = maxColumns - suffixWidth;
  let used = 0;
  let result = "";
  for (const character of clean) {
    const width = charDisplayWidth(character);
    if (used + width > budget) break;
    result += character;
    used += width;
  }
  return `${result}${ellipsis}`;
}

export function padPlainEnd(text: string, width: number): string {
  const clipped = truncatePlain(text, width);
  const gap = Math.max(0, width - displayWidth(clipped));
  return `${clipped}${" ".repeat(gap)}`;
}

export function padAnsiEnd(styledText: string, width: number): string {
  const current = displayWidth(styledText);
  if (current >= width) return styledText;
  return `${styledText}${" ".repeat(width - current)}`;
}

export function wrapPlainText(text: string, maxColumns: number): string[] {
  const safeWidth = Math.max(4, maxColumns);
  const cleaned = sanitizeTerminalText(text, true);
  const paragraphs = cleaned.split("\n");
  const lines: string[] = [];

  for (const paragraph of paragraphs) {
    if (paragraph.length === 0) {
      lines.push("");
      continue;
    }
    let current = "";
    let currentWidth = 0;
    const tokens = paragraph.split(/(\s+)/u);
    for (const token of tokens) {
      if (token.length === 0) continue;
      const tokenWidth = displayWidth(token);
      if (currentWidth + tokenWidth <= safeWidth) {
        current += token;
        currentWidth += tokenWidth;
        continue;
      }
      if (/^\s+$/u.test(token)) {
        lines.push(current);
        current = "";
        currentWidth = 0;
        continue;
      }
      if (currentWidth > 0) {
        lines.push(current.trimEnd());
        current = "";
        currentWidth = 0;
      }
      if (tokenWidth <= safeWidth) {
        current = token;
        currentWidth = tokenWidth;
        continue;
      }
      for (const character of token) {
        const width = charDisplayWidth(character);
        if (currentWidth + width > safeWidth && currentWidth > 0) {
          lines.push(current);
          current = character;
          currentWidth = width;
        } else {
          current += character;
          currentWidth += width;
        }
      }
    }
    lines.push(current);
  }

  return lines.length > 0 ? lines : [""];
}
