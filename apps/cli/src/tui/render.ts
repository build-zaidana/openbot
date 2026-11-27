import type { ConversationMessage } from "@openbot/contracts/ipc";
import {
  displayWidth,
  padAnsiEnd,
  padPlainEnd,
  sanitizeTerminalText,
  style,
  truncatePlain,
  wrapPlainText,
} from "../terminal-safety";
import { type CliWorkspaceState, isVisibleConversationMessage } from "../workspace-session";

export type SidebarTab = "agents" | "threads" | "channels" | "attention";
export type FocusArea = "sidebar" | "viewport" | "composer";

export interface TuiViewState {
  sidebarOpen: boolean;
  sidebarTab: SidebarTab;
  focus: FocusArea;
  sidebarIndex: number;
  scrollOffsetFromBottom: number;
  composerText: string;
  composerCursor: number;
  showHelp: boolean;
  selectedAgentId: string | null;
}

export interface RenderedFrame {
  lines: string[];
  cursor: { row1: number; col1: number } | null;
}

function formatShortTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function renderHeaderBar(
  workspace: CliWorkspaceState,
  protocol: number,
  memberUsername: string,
  memberRole: string,
  cols: number,
  color: boolean,
): string {
  const badge =
    workspace.connectionState === "online"
      ? style.green("● online", color)
      : workspace.connectionState === "connecting"
        ? style.yellow("◌ connecting", color)
        : style.red("○ offline", color);
  const attentionCount = workspace.approvals.length + workspace.prompts.length;
  const attentionText = attentionCount > 0 ? `  ${style.yellow(`! ${attentionCount} attention`, color)}` : "";
  const activeTurnCount = Object.keys(workspace.activeTurnsByAgent).length;
  const workingText = activeTurnCount > 0 ? `  ${style.cyan(`⟳ ${activeTurnCount} active`, color)}` : "";

  const left = `${style.bold(style.cyan(" OpenBot ", color), color)} ${style.bold(truncatePlain(workspace.serverName, 26), color)} ${badge} ${style.dim(`v${protocol}`, color)}${workingText}${attentionText}`;
  const rightPlain = `${sanitizeTerminalText(memberUsername)} (${memberRole}) `;
  const gap = Math.max(1, cols - displayWidth(left) - displayWidth(rightPlain));
  const combined = `${left}${" ".repeat(gap)}${style.dim(rightPlain, color)}`;
  return style.bgDark(padAnsiEnd(combined, cols), color);
}

function renderSidebarLines(
  workspace: CliWorkspaceState,
  ui: TuiViewState,
  width: number,
  height: number,
  color: boolean,
): string[] {
  const tabs: Array<{ id: SidebarTab; label: string }> = [
    { id: "agents", label: "1:Agents" },
    { id: "threads", label: "2:Threads" },
    { id: "channels", label: "3:Chans" },
    {
      id: "attention",
      label: `4:Attn${workspace.approvals.length + workspace.prompts.length > 0 ? `(${workspace.approvals.length + workspace.prompts.length})` : ""}`,
    },
  ];
  const tabRow = tabs
    .map((tab) =>
      tab.id === ui.sidebarTab ? style.bold(style.cyan(tab.label, color), color) : style.dim(tab.label, color),
    )
    .join(" ");
  const lines: string[] = [padAnsiEnd(` ${tabRow}`, width), style.dim("─".repeat(width), color)];

  const rowsAvailable = Math.max(1, height - lines.length);
  const items: Array<{ id: string; primary: string; secondary: string; active: boolean; alert: boolean }> = [];

  if (ui.sidebarTab === "agents") {
    for (const agent of workspace.agents) {
      const unread = workspace.unreadByAgent[agent.id] ?? 0;
      const busy = workspace.activeTurnsByAgent[agent.id] !== undefined;
      const hasAttn =
        workspace.approvals.some((a) => a.agentId === agent.id) ||
        workspace.prompts.some((p) => p.agentId === agent.id);
      const prefix = hasAttn ? "!" : busy ? "⟳" : unread > 0 ? "•" : " ";
      const unreadSuffix = unread > 0 ? ` [${unread}]` : "";
      items.push({
        id: agent.id,
        primary: `${prefix} ${agent.name}${unreadSuffix}`,
        secondary: `  ${agent.provider}/${agent.model}`,
        active: workspace.activeView?.kind === "agent" && workspace.activeView.agentId === agent.id,
        alert: hasAttn || busy,
      });
    }
  } else if (ui.sidebarTab === "threads") {
    const agentId = ui.selectedAgentId ?? workspace.agents[0]?.id ?? null;
    if (agentId) {
      items.push({
        id: "__main__",
        primary: "★ Main Conversation",
        secondary: "  Primary agent thread",
        active:
          workspace.activeView?.kind === "agent" &&
          workspace.activeView.agentId === agentId &&
          workspace.activeView.taskId === null,
        alert: false,
      });
      const threads = workspace.threadsByAgent[agentId] ?? [];
      for (const task of threads) {
        items.push({
          id: task.id,
          primary: `↳ ${task.title || "Untitled thread"}`,
          secondary: `  ${task.state}`,
          active: workspace.activeView?.kind === "agent" && workspace.activeView.taskId === task.id,
          alert: task.state === "running",
        });
      }
    }
  } else if (ui.sidebarTab === "channels") {
    for (const channel of workspace.channels) {
      const badge = channel.unreadCount > 0 ? ` [${channel.unreadCount}]` : "";
      items.push({
        id: channel.id,
        primary: `# ${channel.name}${badge}`,
        secondary: `  ${channel.members.length} agents · ${channel.activeTasks} active`,
        active: workspace.activeView?.kind === "channel" && workspace.activeView.channelId === channel.id,
        alert: channel.activeTasks > 0,
      });
    }
  } else {
    for (const approval of workspace.approvals) {
      const agentName = workspace.agents.find((a) => a.id === approval.agentId)?.name ?? approval.agentId;
      items.push({
        id: `approval:${approval.requestId}`,
        primary: `! [${approval.kind}] ${agentName}`,
        secondary: `  ${approval.command ?? approval.reason ?? String(approval.requestId)}`,
        active: false,
        alert: true,
      });
    }
    for (const prompt of workspace.prompts) {
      const agentName = workspace.agents.find((a) => a.id === prompt.agentId)?.name ?? prompt.agentId;
      const firstQ = prompt.questions[0]?.question ?? "Question waiting";
      items.push({
        id: `prompt:${prompt.requestId}`,
        primary: `? [prompt] ${agentName}`,
        secondary: `  ${firstQ}`,
        active: false,
        alert: true,
      });
    }
  }

  if (items.length === 0) {
    lines.push(padAnsiEnd(style.dim(truncatePlain("  (empty)", width), color), width));
    while (lines.length < height) lines.push(" ".repeat(width));
    return lines;
  }

  const maxVisibleItems = Math.max(1, Math.floor(rowsAvailable / 2));
  const clampedIndex = Math.max(0, Math.min(items.length - 1, ui.sidebarIndex));
  const windowStart = Math.max(
    0,
    Math.min(clampedIndex - Math.floor(maxVisibleItems / 2), items.length - maxVisibleItems),
  );

  for (let idx = windowStart; idx < items.length && lines.length + 1 < height; idx += 1) {
    const item = items[idx];
    if (!item) continue;
    const isCursor = ui.focus === "sidebar" && idx === clampedIndex;
    const line1Plain = padPlainEnd(item.primary, width);
    const line2Plain = padPlainEnd(item.secondary, width);

    if (isCursor) {
      lines.push(style.bgAccent(style.bold(line1Plain, color), color));
      lines.push(style.bgAccent(line2Plain, color));
    } else if (item.active) {
      lines.push(style.bold(style.cyan(line1Plain, color), color));
      lines.push(style.dim(line2Plain, color));
    } else if (item.alert) {
      lines.push(style.yellow(line1Plain, color));
      lines.push(style.dim(line2Plain, color));
    } else {
      lines.push(line1Plain);
      lines.push(style.dim(line2Plain, color));
    }
  }

  while (lines.length < height) {
    lines.push(" ".repeat(width));
  }
  return lines.slice(0, height);
}

function formatConversationLines(
  workspace: CliWorkspaceState,
  messages: readonly ConversationMessage[],
  agentName: string,
  width: number,
  color: boolean,
): string[] {
  const rendered: string[] = [];
  const contentWidth = Math.max(10, width - 4);
  const visible = messages.filter(isVisibleConversationMessage);

  if (visible.length === 0) {
    rendered.push("");
    rendered.push(style.dim("  No messages yet. Type a message below and press Enter.", color));
    return rendered;
  }

  for (const message of visible) {
    const time = formatShortTime(message.createdAt);
    const senderLabel =
      message.author === "user"
        ? style.bold(style.green("You", color), color)
        : message.author === "system"
          ? style.bold(style.yellow("System", color), color)
          : style.bold(style.cyan(sanitizeTerminalText(agentName), color), color);
    const statusSuffix =
      message.status === "streaming"
        ? ` ${style.cyan("● streaming", color)}`
        : message.status === "failed"
          ? ` ${style.red("✗ failed", color)}`
          : message.status === "interrupted"
            ? ` ${style.yellow("■ interrupted", color)}`
            : "";
    rendered.push(`  ${senderLabel} ${style.dim(time, color)}${statusSuffix}`);

    const bodyText = message.status === "streaming" ? `${message.text}▍` : message.text;
    const wrapped = wrapPlainText(bodyText, contentWidth);
    for (const wLine of wrapped) {
      rendered.push(`  ${wLine}`);
    }
    if (message.plan && message.plan.steps.length > 0) {
      for (const step of message.plan.steps) {
        const icon = step.status === "completed" ? "✓" : step.status === "inProgress" ? "⟳" : "○";
        rendered.push(`    ${style.dim(`${icon} ${sanitizeTerminalText(step.text)}`, color)}`);
      }
    }
    if (message.attachments && message.attachments.length > 0) {
      const names = message.attachments.map((att) => sanitizeTerminalText(att.name)).join(", ");
      rendered.push(`    ${style.magenta(`[Attachments: ${truncatePlain(names, contentWidth - 16)}]`, color)}`);
    }
    rendered.push("");
  }

  const activeView = workspace.activeView;
  if (activeView?.kind === "agent") {
    const progress = workspace.progressByAgent[activeView.agentId];
    if (progress) {
      const act = progress.activity ? `[${sanitizeTerminalText(progress.activity)}] ` : "";
      rendered.push(
        `  ${style.cyan(`⟳ ${act}${truncatePlain(progress.detail, Math.max(10, contentWidth - 12))}`, color)}`,
      );
    }
  }

  return rendered;
}

function renderViewportLines(
  workspace: CliWorkspaceState,
  ui: TuiViewState,
  width: number,
  height: number,
  color: boolean,
): string[] {
  if (ui.showHelp) {
    const helpRows = [
      "",
      `  ${style.bold(style.cyan("OpenBot TUI Keyboard & Slash Commands", color), color)}`,
      "",
      `  ${style.bold("Navigation:", color)}`,
      "    Tab / Shift+Tab    Cycle focus (Sidebar ↔ Viewport ↔ Composer)",
      "    1 / 2 / 3 / 4      Switch Sidebar tab (when Sidebar focused)",
      "    ↑ / ↓              Move selection in Sidebar, scroll Viewport, or history in Composer",
      "    PgUp / PgDn        Scroll conversation messages up / down",
      "    Ctrl+B             Toggle Sidebar visibility",
      "    Ctrl+X             Interrupt active agent turn",
      "    Ctrl+Y / Ctrl+N    Accept / Decline first pending approval",
      "    Ctrl+C             Exit OpenBot TUI",
      "",
      `  ${style.bold("Slash Commands (type in composer):", color)}`,
      "    /help              Toggle this help screen",
      "    /agent <name>      Open main chat with matching agent",
      "    /thread new <msg>  Start a new side thread on the current agent",
      "    /main              Switch back to current agent's main chat",
      "    /channel <name>    Open a multi-agent channel",
      "    /new <agent-name>  Create a new agent on this server",
      "    /stop              Interrupt the current active turn",
      "    /clear             Clear the current agent's conversation context",
      "    /approve [id]      Accept pending approval",
      "    /decline [id]      Decline pending approval",
      "    /answer <text>     Answer first pending question prompt",
      "    /refresh           Reload agents, channels, and active conversation",
      "    /quit              Exit OpenBot TUI",
    ];
    const out = helpRows.slice(0, height).map((row) => padAnsiEnd(row, width));
    while (out.length < height) out.push(" ".repeat(width));
    return out;
  }

  const lines: string[] = [];
  const active = workspace.activeView;

  if (!active) {
    lines.push(padAnsiEnd(` ${style.bold("Workspace Ready", color)}`, width));
    lines.push(style.dim("─".repeat(width), color));
    lines.push(" ".repeat(width));
    lines.push(
      padAnsiEnd(
        style.dim(
          truncatePlain("  Select an agent from the sidebar or run `/new <name>` to create one.", width),
          color,
        ),
        width,
      ),
    );
    while (lines.length < height) lines.push(" ".repeat(width));
    return lines;
  }

  let titleLine = "";
  let bodyLines: string[] = [];

  if (active.kind === "agent") {
    const agent = workspace.agents.find((entry) => entry.id === active.agentId);
    const agentName = agent?.name ?? active.agentId;
    const modelLabel = agent ? `${agent.provider}/${agent.model}` : "";
    const threadLabel =
      active.taskId === null
        ? "Main Chat"
        : (workspace.threadsByAgent[active.agentId]?.find((t) => t.id === active.taskId)?.title ??
          `Thread ${active.taskId.slice(0, 8)}`);
    titleLine = ` ${style.bold(sanitizeTerminalText(agentName), color)} ${style.dim(`· ${sanitizeTerminalText(threadLabel)} · ${sanitizeTerminalText(modelLabel)}`, color)}`;
    if (active.loading) {
      bodyLines = ["", style.dim("  Loading conversation…", color)];
    } else if (active.error) {
      bodyLines = ["", style.red(`  Error: ${truncatePlain(active.error, width - 10)}`, color)];
    } else {
      bodyLines = formatConversationLines(workspace, active.messages, agentName, width, color);
    }
  } else {
    const channel = workspace.channels.find((entry) => entry.id === active.channelId);
    const channelName = channel?.name ?? active.channelId;
    titleLine = ` ${style.bold(`# ${sanitizeTerminalText(channelName)}`, color)} ${style.dim(`· ${active.tasks.length} channel tasks`, color)}`;
    if (active.loading) {
      bodyLines = ["", style.dim("  Loading channel…", color)];
    } else if (active.error) {
      bodyLines = ["", style.red(`  Error: ${truncatePlain(active.error, width - 10)}`, color)];
    } else if (active.messages.length === 0) {
      bodyLines = [
        "",
        style.dim("  No messages in this channel yet. Mention an agent with @name or send a message.", color),
      ];
    } else {
      const contentWidth = Math.max(10, width - 4);
      for (const item of active.messages) {
        const sender = sanitizeTerminalText(item.author.name || item.author.kind);
        const badge =
          item.author.kind === "member"
            ? style.bold(style.green(sender, color), color)
            : style.bold(style.magenta(sender, color), color);
        bodyLines.push(`  ${badge} ${style.dim(formatShortTime(item.message.createdAt), color)}`);
        for (const wLine of wrapPlainText(item.message.text, contentWidth)) {
          bodyLines.push(`  ${wLine}`);
        }
        bodyLines.push("");
      }
    }
  }

  lines.push(padAnsiEnd(titleLine, width));
  lines.push(style.dim("─".repeat(width), color));

  const approvalBanner = workspace.approvals[0];
  const promptBanner = workspace.prompts[0];
  if (approvalBanner) {
    const desc = approvalBanner.command ?? approvalBanner.reason ?? approvalBanner.kind;
    lines.push(
      padAnsiEnd(
        style.yellow(
          truncatePlain(` ! Approval [${approvalBanner.kind}]: ${desc}  (Ctrl+Y /approve | Ctrl+N /decline)`, width),
          color,
        ),
        width,
      ),
    );
  } else if (promptBanner) {
    const q = promptBanner.questions[0];
    const opts = q?.options?.map((o) => o.label).join(" | ");
    lines.push(
      padAnsiEnd(
        style.yellow(
          truncatePlain(` ? Question: ${q?.question ?? ""}${opts ? ` [${opts}]` : ""}  (/answer <reply>)`, width),
          color,
        ),
        width,
      ),
    );
  }

  const bodyBudget = Math.max(1, height - lines.length);
  const maxOffset = Math.max(0, bodyLines.length - bodyBudget);
  const clampedScroll = Math.max(0, Math.min(maxOffset, ui.scrollOffsetFromBottom));
  const endIndex = bodyLines.length - clampedScroll;
  const startIndex = Math.max(0, endIndex - bodyBudget);
  const slice = bodyLines.slice(startIndex, endIndex);

  for (const row of slice) {
    lines.push(padAnsiEnd(row, width));
  }
  while (lines.length < height) {
    lines.push(" ".repeat(width));
  }
  return lines.slice(0, height);
}

export function renderTuiFrame(
  workspace: CliWorkspaceState,
  ui: TuiViewState,
  meta: { protocol: number; username: string; role: string },
  cols: number,
  rows: number,
  color: boolean,
): RenderedFrame {
  const safeCols = Math.max(40, cols);
  const safeRows = Math.max(10, rows);

  const header = renderHeaderBar(workspace, meta.protocol, meta.username, meta.role, safeCols, color);
  const composerHeight = 3;
  const footerHeight = 1;
  const middleHeight = Math.max(4, safeRows - 1 - composerHeight - footerHeight);

  const showSidebar = ui.sidebarOpen && safeCols >= 72;
  const sidebarWidth = showSidebar ? Math.min(32, Math.max(24, Math.floor(safeCols * 0.28))) : 0;
  const dividerWidth = showSidebar ? 1 : 0;
  const viewportWidth = safeCols - sidebarWidth - dividerWidth;

  const sidebarLines = showSidebar ? renderSidebarLines(workspace, ui, sidebarWidth, middleHeight, color) : [];
  const viewportLines = renderViewportLines(workspace, ui, viewportWidth, middleHeight, color);
  const dividerChar = style.dim("│", color);

  const lines: string[] = [header];
  for (let index = 0; index < middleHeight; index += 1) {
    const vp = viewportLines[index] ?? " ".repeat(viewportWidth);
    if (showSidebar) {
      const sb = sidebarLines[index] ?? " ".repeat(sidebarWidth);
      lines.push(`${sb}${dividerChar}${vp}`);
    } else {
      lines.push(vp);
    }
  }

  const focusLabel =
    ui.focus === "composer"
      ? style.cyan("─ Composer ", color)
      : style.dim(`─ Composer (press Tab to focus; current: ${ui.focus}) `, color);
  const borderFill = Math.max(0, safeCols - displayWidth(focusLabel));
  lines.push(`${focusLabel}${style.dim("─".repeat(borderFill), color)}`);

  const promptPrefix = ui.focus === "composer" ? style.bold(style.cyan(" › ", color), color) : style.dim(" › ", color);
  const prefixWidth = 3;
  const inputMaxCols = Math.max(8, safeCols - prefixWidth - 1);
  const beforeCursor = ui.composerText.slice(0, ui.composerCursor);
  const fullClean = sanitizeTerminalText(ui.composerText, false);
  const cursorPlainWidth = displayWidth(sanitizeTerminalText(beforeCursor, false));

  let visibleInput = fullClean;
  let cursorColOffset = cursorPlainWidth;
  if (displayWidth(fullClean) > inputMaxCols) {
    const chars = [...fullClean];
    const startChar = Math.max(0, ui.composerCursor - Math.floor(inputMaxCols * 0.7));
    visibleInput = truncatePlain(chars.slice(startChar).join(""), inputMaxCols, "");
    cursorColOffset = Math.min(inputMaxCols, displayWidth(chars.slice(startChar, ui.composerCursor).join("")));
  }

  const placeholder =
    fullClean.length === 0
      ? style.dim(truncatePlain("Message agent or type /help for commands…", inputMaxCols), color)
      : visibleInput;
  lines.push(padAnsiEnd(`${promptPrefix}${placeholder}`, safeCols));
  lines.push(style.dim("─".repeat(safeCols), color));

  const statusLeft = workspace.statusBanner
    ? style.yellow(` ${truncatePlain(workspace.statusBanner, Math.floor(safeCols * 0.55))}`, color)
    : style.dim(" Tab:Focus  ↑↓:Move  Enter:Send/Open  Ctrl+B:Sidebar  Ctrl+X:Stop  /help  Ctrl+C:Quit", color);
  lines.push(style.bgDark(padAnsiEnd(statusLeft, safeCols), color));

  const composerInputRow1 = 1 + middleHeight + 2;
  const cursor =
    ui.focus === "composer" && !ui.showHelp
      ? { row1: composerInputRow1, col1: Math.min(safeCols, prefixWidth + 1 + cursorColOffset) }
      : null;

  return {
    lines: lines.slice(0, safeRows),
    cursor,
  };
}
