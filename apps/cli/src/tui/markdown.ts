import {
  displayWidth,
  padAnsiEnd,
  padPlainEnd,
  sanitizeTerminalText,
  style,
  truncatePlain,
  wrapPlainText,
} from "../terminal-safety";

const CODE_KEYWORDS = new Set([
  "async",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "def",
  "default",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "fn",
  "for",
  "from",
  "func",
  "function",
  "if",
  "impl",
  "import",
  "in",
  "interface",
  "let",
  "match",
  "mut",
  "new",
  "null",
  "pub",
  "return",
  "Select",
  "select",
  "struct",
  "switch",
  "throw",
  "true",
  "try",
  "type",
  "undefined",
  "use",
  "var",
  "void",
  "where",
  "while",
  "yield",
]);

export function formatInlineMarkdown(text: string, color: boolean): string {
  if (!color || text.length === 0) {
    return text
      .replaceAll(/`([^`]+)`/gu, "$1")
      .replaceAll(/\*\*([^*]+)\*\*/gu, "$1")
      .replaceAll(/\*([^*\s][^*]*)\*/gu, "$1")
      .replaceAll(/\[([^\]]+)\]\(([^)]+)\)/gu, "$1 ($2)");
  }

  let out = "";
  let idx = 0;
  while (idx < text.length) {
    if (text[idx] === "`") {
      const end = text.indexOf("`", idx + 1);
      if (end > idx + 1) {
        const codeSpan = text.slice(idx + 1, end);
        out += style.bgDark(style.cyan(` ${codeSpan} `, true), true);
        idx = end + 1;
        continue;
      }
    }

    if (text.startsWith("**", idx)) {
      const end = text.indexOf("**", idx + 2);
      if (end > idx + 2) {
        out += style.bold(text.slice(idx + 2, end), true);
        idx = end + 2;
        continue;
      }
    }

    if (text[idx] === "*" && text[idx + 1] !== undefined && text[idx + 1] !== " ") {
      const end = text.indexOf("*", idx + 1);
      if (end > idx + 1) {
        out += style.italic(text.slice(idx + 1, end), true);
        idx = end + 1;
        continue;
      }
    }

    if (text[idx] === "[") {
      const closeBracket = text.indexOf("](", idx + 1);
      if (closeBracket > idx + 1) {
        const closeParen = text.indexOf(")", closeBracket + 2);
        if (closeParen > closeBracket + 2) {
          const label = text.slice(idx + 1, closeBracket);
          const href = text.slice(closeBracket + 2, closeParen);
          out += `${style.bold(style.cyan(label, true), true)} ${style.dim(`(${href})`, true)}`;
          idx = closeParen + 1;
          continue;
        }
      }
    }

    out += text[idx] ?? "";
    idx += 1;
  }

  return out;
}

function highlightCodeLine(line: string, lang: string, color: boolean): string {
  if (!color || line.length === 0) return line;
  const lowerLang = lang.toLowerCase();
  if (lowerLang === "diff" || lowerLang === "patch") {
    if (line.startsWith("+")) return style.green(line, true);
    if (line.startsWith("-")) return style.red(line, true);
    if (line.startsWith("@@")) return style.cyan(line, true);
    return line;
  }

  let out = "";
  let idx = 0;
  while (idx < line.length) {
    const ch = line[idx];
    if (ch === undefined) break;

    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      let end = idx + 1;
      while (end < line.length) {
        if (line[end] === "\\") {
          end += 2;
          continue;
        }
        if (line[end] === quote) {
          end += 1;
          break;
        }
        end += 1;
      }
      out += style.green(line.slice(idx, end), true);
      idx = end;
      continue;
    }

    if (/[A-Za-z_]/u.test(ch)) {
      let end = idx + 1;
      while (end < line.length && /[A-Za-z0-9_]/u.test(line[end] ?? "")) end += 1;
      const word = line.slice(idx, end);
      out += CODE_KEYWORDS.has(word) ? style.magenta(word, true) : word;
      idx = end;
      continue;
    }

    if (/[0-9]/u.test(ch)) {
      let end = idx + 1;
      while (end < line.length && /[0-9._xXa-fA-F]/u.test(line[end] ?? "")) end += 1;
      out += style.yellow(line.slice(idx, end), true);
      idx = end;
      continue;
    }

    out += ch;
    idx += 1;
  }
  return out;
}

function isTableDividerRow(cells: readonly string[]): boolean {
  return cells.length > 0 && cells.every((cell) => /^:?-{2,}:?$/u.test(cell.trim()));
}

function parseTableRow(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("|") || !trimmed.endsWith("|") || trimmed.length < 3) return null;
  return trimmed
    .slice(1, -1)
    .split("|")
    .map((cell) => cell.trim());
}

function renderMarkdownTable(rows: ReadonlyArray<readonly string[]>, maxColumns: number, color: boolean): string[] {
  const header = rows[0];
  if (!header || header.length === 0) return [];
  const colCount = header.length;
  const bodyRows = rows.slice(1).filter((r) => !isTableDividerRow(r));

  const naturalWidths = Array.from({ length: colCount }, (_, col) => {
    let max = displayWidth(header[col] ?? "");
    for (const row of bodyRows) {
      const w = displayWidth(row[col] ?? "");
      if (w > max) max = w;
    }
    return Math.max(3, Math.min(28, max));
  });

  const borderOverhead = colCount * 3 + 1;
  const availableContent = Math.max(colCount * 3, maxColumns - borderOverhead);
  const sumWidths = naturalWidths.reduce((acc, w) => acc + w, 0);
  const widths =
    sumWidths <= availableContent
      ? naturalWidths
      : naturalWidths.map((w) => Math.max(3, Math.floor((w * availableContent) / sumWidths)));

  const drawBorder = (left: string, mid: string, right: string) =>
    style.dim(`${left}${widths.map((w) => "─".repeat(w + 2)).join(mid)}${right}`, color);

  const out: string[] = [drawBorder("┌", "┬", "┐")];
  const headerCells = widths.map((w, idx) => ` ${style.bold(padPlainEnd(header[idx] ?? "", w), color)} `);
  out.push(`${style.dim("│", color)}${headerCells.join(style.dim("│", color))}${style.dim("│", color)}`);
  out.push(drawBorder("├", "┼", "┤"));

  for (const row of bodyRows) {
    const cells = widths.map((w, idx) => ` ${padPlainEnd(row[idx] ?? "", w)} `);
    out.push(`${style.dim("│", color)}${cells.join(style.dim("│", color))}${style.dim("│", color)}`);
  }
  out.push(drawBorder("└", "┴", "┘"));
  return out;
}

export function renderMarkdownLines(rawText: string, maxColumns: number, color: boolean): string[] {
  const safeWidth = Math.max(12, maxColumns);
  const cleaned = sanitizeTerminalText(rawText, true);
  const rawLines = cleaned.split("\n");
  const output: string[] = [];

  let inFence = false;
  let fenceLang = "";
  let fenceLines: string[] = [];

  const flushFence = () => {
    const innerWidth = Math.max(8, safeWidth - 4);
    const label = fenceLang ? ` ${truncatePlain(fenceLang, 18)} ` : " code ";
    const topDashCount = Math.max(1, innerWidth + 2 - displayWidth(label));
    output.push(style.dim(`╭─${label}${"─".repeat(topDashCount - 1)}╮`, color));
    if (fenceLines.length === 0) {
      output.push(`${style.dim("│", color)} ${" ".repeat(innerWidth)} ${style.dim("│", color)}`);
    } else {
      for (const codeLine of fenceLines) {
        const wrapped = wrapPlainText(codeLine, innerWidth);
        for (const segment of wrapped) {
          const highlighted = highlightCodeLine(segment, fenceLang, color);
          const padded = padAnsiEnd(highlighted, innerWidth);
          output.push(`${style.dim("│", color)} ${padded} ${style.dim("│", color)}`);
        }
      }
    }
    output.push(style.dim(`╰${"─".repeat(innerWidth + 2)}╯`, color));
    fenceLines = [];
    fenceLang = "";
  };

  let lineIndex = 0;
  while (lineIndex < rawLines.length) {
    const line = rawLines[lineIndex] ?? "";
    const trimmed = line.trim();

    if (trimmed.startsWith("```")) {
      if (!inFence) {
        inFence = true;
        fenceLang = trimmed.slice(3).trim();
        fenceLines = [];
      } else {
        inFence = false;
        flushFence();
      }
      lineIndex += 1;
      continue;
    }

    if (inFence) {
      fenceLines.push(line);
      lineIndex += 1;
      continue;
    }

    const tableFirst = parseTableRow(line);
    if (tableFirst) {
      const nextLine = rawLines[lineIndex + 1];
      const tableSecond = nextLine !== undefined ? parseTableRow(nextLine) : null;
      if (tableSecond && isTableDividerRow(tableSecond)) {
        const collected: string[][] = [tableFirst, tableSecond];
        let probe = lineIndex + 2;
        while (probe < rawLines.length) {
          const row = parseTableRow(rawLines[probe] ?? "");
          if (!row) break;
          collected.push(row);
          probe += 1;
        }
        output.push(...renderMarkdownTable(collected, safeWidth, color));
        lineIndex = probe;
        continue;
      }
    }

    if (trimmed.length === 0) {
      output.push("");
      lineIndex += 1;
      continue;
    }

    if (/^(?:-{3,}|\*{3,}|_{3,})$/u.test(trimmed)) {
      output.push(style.dim("─".repeat(Math.min(safeWidth, 48)), color));
      lineIndex += 1;
      continue;
    }

    const headingMatch = /^(#{1,4})\s+(.+)$/u.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1]?.length ?? 1;
      const headingBody = headingMatch[2] ?? "";
      const wrapped = wrapPlainText(headingBody, Math.max(8, safeWidth - 3));
      for (const segment of wrapped) {
        const formatted = formatInlineMarkdown(segment, color);
        if (level === 1) {
          output.push(style.bold(style.cyan(`▍ ${formatted}`, color), color));
        } else if (level === 2) {
          output.push(style.bold(style.blue(`▎ ${formatted}`, color), color));
        } else {
          output.push(style.bold(formatted, color));
        }
      }
      lineIndex += 1;
      continue;
    }

    if (trimmed.startsWith(">")) {
      const quoteContent = trimmed.replace(/^>\s?/u, "");
      const wrapped = wrapPlainText(quoteContent, Math.max(8, safeWidth - 3));
      for (const segment of wrapped) {
        output.push(`${style.dim("▎", color)} ${style.italic(formatInlineMarkdown(segment, color), color)}`);
      }
      lineIndex += 1;
      continue;
    }

    const taskMatch = /^(\s*)[-*+]\s+\[([ xX])\]\s+(.+)$/u.exec(line);
    if (taskMatch) {
      const indent = " ".repeat(Math.min(6, (taskMatch[1] ?? "").length));
      const checked = (taskMatch[2] ?? " ").toLowerCase() === "x";
      const mark = checked ? style.green("✓", color) : style.dim("☐", color);
      const body = taskMatch[3] ?? "";
      const prefixWidth = indent.length + 2;
      const wrapped = wrapPlainText(body, Math.max(8, safeWidth - prefixWidth));
      wrapped.forEach((segment, segIdx) => {
        const lead = segIdx === 0 ? `${indent}${mark} ` : `${" ".repeat(prefixWidth)}`;
        output.push(`${lead}${formatInlineMarkdown(segment, color)}`);
      });
      lineIndex += 1;
      continue;
    }

    const bulletMatch = /^(\s*)[-*+]\s+(.+)$/u.exec(line);
    if (bulletMatch) {
      const indent = " ".repeat(Math.min(6, (bulletMatch[1] ?? "").length));
      const body = bulletMatch[2] ?? "";
      const prefixWidth = indent.length + 2;
      const wrapped = wrapPlainText(body, Math.max(8, safeWidth - prefixWidth));
      wrapped.forEach((segment, segIdx) => {
        const lead = segIdx === 0 ? `${indent}${style.cyan("•", color)} ` : `${" ".repeat(prefixWidth)}`;
        output.push(`${lead}${formatInlineMarkdown(segment, color)}`);
      });
      lineIndex += 1;
      continue;
    }

    const orderedMatch = /^(\s*)(\d+)\.\s+(.+)$/u.exec(line);
    if (orderedMatch) {
      const indent = " ".repeat(Math.min(6, (orderedMatch[1] ?? "").length));
      const num = orderedMatch[2] ?? "1";
      const body = orderedMatch[3] ?? "";
      const leadPlain = `${indent}${num}. `;
      const wrapped = wrapPlainText(body, Math.max(8, safeWidth - leadPlain.length));
      wrapped.forEach((segment, segIdx) => {
        const lead = segIdx === 0 ? `${indent}${style.cyan(`${num}.`, color)} ` : `${" ".repeat(leadPlain.length)}`;
        output.push(`${lead}${formatInlineMarkdown(segment, color)}`);
      });
      lineIndex += 1;
      continue;
    }

    const wrapped = wrapPlainText(line, safeWidth);
    for (const segment of wrapped) {
      output.push(formatInlineMarkdown(segment, color));
    }
    lineIndex += 1;
  }

  if (inFence) {
    flushFence();
  }

  return output.length > 0 ? output : [""];
}
