import { basename } from "node:path";
import type { AgentReasoningEffort, ClientAgentModelOption, ConversationMessage } from "@openbot/contracts/ipc";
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
import { renderMarkdownLines } from "./markdown";

export type SidebarTab = "agents" | "threads" | "channels" | "attention";
export type FocusArea = "sidebar" | "viewport" | "composer";

export interface PaletteActionItem {
  id: string;
  label: string;
  detail: string;
  keywords: string;
}

export interface PaletteModalState {
  kind: "palette";
  query: string;
  selectedIndex: number;
  items: PaletteActionItem[];
}

export interface ModelPickerModalState {
  kind: "model-picker";
  agentId: string;
  agentName: string;
  query: string;
  selectedIndex: number;
  effort: AgentReasoningEffort;
  fastMode: boolean;
  models: ClientAgentModelOption[];
  availableProviders: ReadonlySet<string>;
}

export interface AttentionModalState {
  kind: "attention";
  mode: "approval" | "prompt";
  requestId: string | number;
  questionIndex: number;
  optionIndex: number;
  selectedLabels: string[];
  customInput: string;
  collectedAnswers: Record<string, string[]>;
}

export type ActiveModalState = PaletteModalState | ModelPickerModalState | AttentionModalState | null;

export interface AutocompleteSuggestion {
  insertText: string;
  display: string;
  description: string;
}

export interface TuiViewState {
  sidebarOpen: boolean;
  sidebarTab: SidebarTab;
  focus: FocusArea;
  sidebarIndex: number;
  scrollOffsetFromBottom: number;
  composerText: string;
  composerCursor: number;
  showHelp: boolean;
  mouseEnabled: boolean;
  selectedAgentId: string | null;
  autocompleteIndex: number;
  modal: ActiveModalState;
}

export interface SidebarLayoutHitMap {
  sidebarWidth: number;
  tabRow1: number;
  itemStartRow1: number;
  itemRowSpan: number;
}

export interface RenderedFrame {
  lines: string[];
  cursor: { row1: number; col1: number } | null;
  hitMap: SidebarLayoutHitMap;
}

function formatShortTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function renderHeaderBar(
  workspace: CliWorkspaceState,
  protocol: number,
  memberUsername: string,
  memberRole: string,
  mouseEnabled: boolean,
  cols: number,
  color: boolean,
): string {
  const badge =
    workspace.connectionState === "online"
      ? style.green("● online", color)
      : workspace.connectionState === "reconnecting"
        ? style.yellow(`◌ reconnecting #${workspace.reconnectAttempt}`, color)
        : workspace.connectionState === "connecting"
          ? style.yellow("◌ connecting", color)
          : style.red("○ offline", color);
  const attentionCount = workspace.approvals.length + workspace.prompts.length;
  const attentionText = attentionCount > 0 ? `  ${style.yellow(`! ${attentionCount} attention (Ctrl+A)`, color)}` : "";
  const activeTurnCount = Object.keys(workspace.activeTurnsByAgent).length;
  const workingText = activeTurnCount > 0 ? `  ${style.cyan(`⟳ ${activeTurnCount} active`, color)}` : "";
  const mouseLabel = mouseEnabled ? "" : `  ${style.dim("[mouse:off]", color)}`;

  const left = `${style.bold(style.cyan(" OpenBot ", color), color)} ${style.bold(truncatePlain(workspace.serverName, 24), color)} ${badge} ${style.dim(`v${protocol}`, color)}${workingText}${attentionText}${mouseLabel}`;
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
        primary: `? ${agentName}`,
        secondary: `  ${firstQ}`,
        active: false,
        alert: true,
      });
    }
  }

  if (items.length === 0) {
    lines.push(padAnsiEnd(style.dim(" (empty)", color), width));
  } else {
    const maxItemsShown = Math.max(1, Math.floor(rowsAvailable / 2));
    const clampedIndex = Math.max(0, Math.min(items.length - 1, ui.sidebarIndex));
    const startIdx = Math.max(0, Math.min(clampedIndex - Math.floor(maxItemsShown / 2), items.length - maxItemsShown));
    const slice = items.slice(startIdx, startIdx + maxItemsShown);

    slice.forEach((item, offset) => {
      const absoluteIdx = startIdx + offset;
      const isCursor = ui.focus === "sidebar" && absoluteIdx === clampedIndex;
      const pPlain = padPlainEnd(item.primary, width - 1);
      const sPlain = padPlainEnd(item.secondary, width - 1);

      if (isCursor) {
        lines.push(style.bgAccent(style.bold(` ${pPlain}`, color), color));
        lines.push(style.bgAccent(` ${sPlain}`, color));
      } else if (item.active) {
        lines.push(style.bold(style.cyan(` ${pPlain}`, color), color));
        lines.push(style.dim(` ${sPlain}`, color));
      } else if (item.alert) {
        lines.push(style.yellow(` ${pPlain}`, color));
        lines.push(style.dim(` ${sPlain}`, color));
      } else {
        lines.push(` ${pPlain}`);
        lines.push(style.dim(` ${sPlain}`, color));
      }
    });
  }

  while (lines.length < height) {
    lines.push(" ".repeat(width));
  }
  return lines.slice(0, height);
}

function renderMessageLines(message: ConversationMessage, agentName: string, width: number, color: boolean): string[] {
  const out: string[] = [];
  const innerWidth = Math.max(12, width - 3);
  const time = formatShortTime(message.createdAt);
  const timeSuffix = time ? ` ${style.dim(time, color)}` : "";

  if (message.author === "system") {
    const clean = wrapPlainText(`── ${message.text} ──`, innerWidth);
    for (const line of clean) {
      out.push(padAnsiEnd(` ${style.dim(line, color)}`, width));
    }
    out.push(" ".repeat(width));
    return out;
  }

  const isUser = message.author === "user";
  const senderLabel = isUser
    ? style.bold(style.green("You", color), color)
    : style.bold(style.cyan(sanitizeTerminalText(agentName), color), color);
  const streamingTag = message.status === "streaming" ? ` ${style.yellow("● streaming…", color)}` : "";
  out.push(padAnsiEnd(` ${senderLabel}${timeSuffix}${streamingTag}`, width));

  if (message.plan && message.plan.steps.length > 0) {
    out.push(padAnsiEnd(`   ${style.dim("Plan:", color)}`, width));
    for (const step of message.plan.steps) {
      const mark = step.status === "completed" ? "✓" : step.status === "inProgress" ? "▸" : "○";
      const line = truncatePlain(`${mark} ${step.text}`, innerWidth - 2);
      out.push(padAnsiEnd(`   ${style.dim(line, color)}`, width));
    }
  }

  if (message.text.length > 0) {
    const rendered = isUser
      ? wrapPlainText(message.text, innerWidth).map((l) => sanitizeTerminalText(l, false))
      : renderMarkdownLines(message.text, innerWidth, color);
    for (const line of rendered) {
      out.push(padAnsiEnd(`   ${line}`, width));
    }
  }

  if (message.attachments && message.attachments.length > 0) {
    for (const attachment of message.attachments) {
      const badge = `📎 ${sanitizeTerminalText(attachment.name)} (${formatByteSize(attachment.size)})`;
      out.push(padAnsiEnd(`   ${style.cyan(truncatePlain(badge, innerWidth), color)}`, width));
    }
  }

  out.push(" ".repeat(width));
  return out;
}

function renderHelpLines(width: number, height: number, color: boolean): string[] {
  const helpEntries = [
    "OpenBot TUI Keyboard & Slash Commands",
    "",
    "Navigation & Overlays:",
    "  Ctrl+K / Ctrl+P   Open Fuzzy Command Palette (agents, threads, channels, models, actions)",
    "  Ctrl+A            Open Interactive Approval / Multi-Choice Prompt responder",
    "  Tab / Shift+Tab   Cycle focus (Composer <-> Sidebar <-> Conversation) or complete /command",
    "  Ctrl+B            Toggle left sidebar visibility",
    "  Alt+1..4          Switch sidebar tab (Agents / Threads / Channels / Attention)",
    "  Up / Down         Navigate sidebar, multi-line composer, or command history",
    "  PgUp / PgDn       Scroll conversation history (or use mouse wheel)",
    "  Alt+Enter / ^J    Insert newline inside multi-line composer (Paste is safe via bracketed paste)",
    "  Esc               Close modal / help or return focus to composer",
    "  Ctrl+C / Ctrl+Q   Quit TUI cleanly",
    "",
    "Slash Commands (with live autocomplete):",
    "  /help             Toggle this help view",
    "  /agent <name>     Open main chat with matching agent",
    "  /model [p/m]      Open interactive Model & Effort picker (or switch directly)",
    "  /compact          Compact conversation context on the host",
    "  /attach <path>    Stage a local file attachment for the next message (/unstage clears)",
    "  /search <query>   Search messages across conversations and side threads",
    "  /main             Return to the selected agent's main conversation",
    "  /thread new <msg> Start a new side thread on the current agent",
    "  /channel <name>   Open a multi-agent channel",
    "  /new <name>       Create a new agent on this server",
    "  /stop             Interrupt the active turn",
    "  /clear            Clear the active agent's context",
    "  /approve [id]     Accept pending approval (or press Ctrl+A -> Y)",
    "  /decline [id]     Decline pending approval (or press Ctrl+A -> N)",
    "  /answer [id] k=v  Answer pending prompt (or press Ctrl+A for interactive options)",
    "  /mouse            Toggle terminal mouse tracking (turn off for native terminal text copy)",
    "  /refresh          Reload workspace agents, threads, and channels",
    "  /quit             Exit OpenBot TUI",
  ];

  const lines: string[] = [];
  for (const raw of helpEntries) {
    if (lines.length >= height) break;
    if (raw.startsWith("OpenBot TUI")) {
      lines.push(padAnsiEnd(` ${style.bold(style.cyan(raw, color), color)}`, width));
    } else if (raw.endsWith(":")) {
      lines.push(padAnsiEnd(` ${style.bold(raw, color)}`, width));
    } else {
      lines.push(padPlainEnd(` ${raw}`, width));
    }
  }
  while (lines.length < height) {
    lines.push(" ".repeat(width));
  }
  return lines;
}

function renderViewportLines(
  workspace: CliWorkspaceState,
  ui: TuiViewState,
  width: number,
  height: number,
  color: boolean,
): string[] {
  if (ui.showHelp) {
    return renderHelpLines(width, height, color);
  }

  const view = workspace.activeView;
  if (!view) {
    const welcome = [
      "",
      `  ${style.bold("Welcome to OpenBot Terminal Workspace", color)}`,
      `  ${style.dim("Press Ctrl+K for Command Palette, Tab for sidebar, or type /new <name> to create an agent.", color)}`,
    ];
    while (welcome.length < height) welcome.push("");
    return welcome.slice(0, height).map((line) => padAnsiEnd(line, width));
  }

  const headerLines: string[] = [];
  if (view.kind === "agent") {
    const agent = workspace.agents.find((a) => a.id === view.agentId);
    const name = agent?.name ?? view.agentId;
    const modelInfo = agent ? `${agent.provider}/${agent.model} (${agent.reasoningEffort})` : "";
    const threadLabel = view.taskId
      ? ` · Thread ${workspace.threadsByAgent[view.agentId]?.find((t) => t.id === view.taskId)?.title || view.taskId}`
      : " · Main Chat";
    const title = ` ${style.bold(sanitizeTerminalText(name), color)}${style.dim(sanitizeTerminalText(threadLabel), color)}  ${style.dim(sanitizeTerminalText(modelInfo), color)}`;
    headerLines.push(padAnsiEnd(title, width));
    headerLines.push(style.dim("─".repeat(width), color));
  } else {
    const ch = workspace.channels.find((c) => c.id === view.channelId);
    const title = ` ${style.bold(`#${sanitizeTerminalText(ch?.name ?? view.channelId)}`, color)}  ${style.dim(`${ch?.members.length ?? 0} member agents · ${view.tasks.length} tasks`, color)}`;
    headerLines.push(padAnsiEnd(title, width));
    headerLines.push(style.dim("─".repeat(width), color));
  }

  const contentLines: string[] = [];
  if (view.loading) {
    contentLines.push(padAnsiEnd(` ${style.dim("Loading conversation…", color)}`, width));
  } else if (view.error) {
    contentLines.push(padAnsiEnd(` ${style.red(`Error: ${sanitizeTerminalText(view.error)}`, color)}`, width));
  } else if (view.kind === "agent") {
    const agentName = workspace.agents.find((a) => a.id === view.agentId)?.name ?? "Assistant";
    const visible = view.messages.filter(isVisibleConversationMessage);
    if (visible.length === 0) {
      contentLines.push(
        padAnsiEnd(` ${style.dim("No messages yet. Type below and press Enter to begin.", color)}`, width),
      );
    } else {
      for (const message of visible) {
        contentLines.push(...renderMessageLines(message, agentName, width, color));
      }
    }
    const progress = workspace.progressByAgent[view.agentId];
    if (progress) {
      const act = progress.activity ? `[${sanitizeTerminalText(progress.activity)}] ` : "";
      contentLines.push(
        padAnsiEnd(
          ` ${style.cyan(`⟳ ${act}${truncatePlain(progress.detail, Math.max(10, width - 16))}`, color)}`,
          width,
        ),
      );
    }
  } else {
    if (view.messages.length === 0) {
      contentLines.push(
        padAnsiEnd(` ${style.dim("No channel messages yet. Mention @AgentName to assign work.", color)}`, width),
      );
    } else {
      for (const entry of view.messages) {
        const authorName =
          entry.author.kind === "agent"
            ? (workspace.agents.find((a) => a.id === entry.author.id)?.name ?? entry.author.name)
            : entry.author.name || "Member";
        contentLines.push(...renderMessageLines(entry.message, authorName, width, color));
      }
    }
  }

  const bannerLines: string[] = [];
  const firstApproval = workspace.approvals[0];
  const firstPrompt = workspace.prompts[0];
  if (firstApproval) {
    const detail = truncatePlain(
      firstApproval.command ?? firstApproval.reason ?? firstApproval.kind,
      Math.max(12, width - 48),
    );
    bannerLines.push(style.dim("─".repeat(width), color));
    bannerLines.push(
      padAnsiEnd(
        ` ${style.yellow(`! Approval (${firstApproval.requestId}):`, color)} ${detail} ${style.dim("— press Ctrl+A or /approve", color)}`,
        width,
      ),
    );
  } else if (firstPrompt) {
    const q = firstPrompt.questions[0];
    const qText = q ? `${q.id}: ${q.question}` : "Question waiting";
    bannerLines.push(style.dim("─".repeat(width), color));
    bannerLines.push(
      padAnsiEnd(
        ` ${style.yellow(`? Prompt (${firstPrompt.requestId}):`, color)} ${truncatePlain(qText, Math.max(12, width - 46))} ${style.dim("— press Ctrl+A", color)}`,
        width,
      ),
    );
  }

  const bodyBudget = Math.max(1, height - headerLines.length - bannerLines.length);
  const maxOffset = Math.max(0, contentLines.length - bodyBudget);
  const clampedOffset = Math.max(0, Math.min(maxOffset, ui.scrollOffsetFromBottom));
  const endIdx = contentLines.length - clampedOffset;
  const startIdx = Math.max(0, endIdx - bodyBudget);
  const visibleSlice = contentLines.slice(startIdx, endIdx);

  while (visibleSlice.length < bodyBudget) {
    visibleSlice.push(" ".repeat(width));
  }

  return [...headerLines, ...visibleSlice, ...bannerLines].slice(0, height);
}

const SLASH_CATALOG: ReadonlyArray<{ cmd: string; desc: string }> = [
  { cmd: "/agent ", desc: "Switch to an agent conversation" },
  { cmd: "/model", desc: "Interactive model & reasoning effort picker" },
  { cmd: "/compact", desc: "Compact active conversation context" },
  { cmd: "/attach ", desc: "Stage a local file attachment" },
  { cmd: "/unstage", desc: "Clear staged file attachments" },
  { cmd: "/search ", desc: "Search messages across conversations" },
  { cmd: "/thread new ", desc: "Start a new side thread on this agent" },
  { cmd: "/main", desc: "Open selected agent's main conversation" },
  { cmd: "/channel ", desc: "Switch to a multi-agent channel" },
  { cmd: "/new ", desc: "Create a new agent on this server" },
  { cmd: "/stop", desc: "Interrupt active turn" },
  { cmd: "/clear", desc: "Clear active agent conversation context" },
  { cmd: "/approve", desc: "Accept pending approval request" },
  { cmd: "/decline", desc: "Decline pending approval request" },
  { cmd: "/answer ", desc: "Answer pending prompt question" },
  { cmd: "/mouse", desc: "Toggle mouse wheel & click tracking" },
  { cmd: "/refresh", desc: "Reload agents, threads, and channels" },
  { cmd: "/help", desc: "Show keyboard & command reference" },
  { cmd: "/quit", desc: "Exit OpenBot TUI" },
];

export function computeAutocomplete(workspace: CliWorkspaceState, composerText: string): AutocompleteSuggestion[] {
  if (composerText.includes("\n")) return [];

  if (composerText.startsWith("/") && !composerText.slice(1).includes(" ")) {
    const prefix = composerText.toLowerCase();
    return SLASH_CATALOG.filter((item) => item.cmd.trim().startsWith(prefix))
      .slice(0, 6)
      .map((item) => ({
        insertText: item.cmd,
        display: item.cmd.trim(),
        description: item.desc,
      }));
  }

  const atMatch = /(?:^|\s)@([A-Za-z0-9_-]*)$/u.exec(composerText);
  if (atMatch) {
    const query = (atMatch[1] ?? "").toLowerCase();
    const prefixBeforeAt = composerText.slice(0, composerText.lastIndexOf("@"));
    return workspace.agents
      .filter((a) => a.name.replaceAll(/\s+/gu, "").toLowerCase().includes(query))
      .slice(0, 6)
      .map((agent) => {
        const tag = `@${agent.name.replaceAll(/\s+/gu, "")} `;
        return {
          insertText: `${prefixBeforeAt}${tag}`,
          display: tag.trim(),
          description: `${agent.provider}/${agent.model}`,
        };
      });
  }

  return [];
}

function overlayBox(
  baseLines: string[],
  boxLines: readonly string[],
  boxWidth: number,
  cols: number,
  rows: number,
): string[] {
  const startRow = Math.max(1, Math.floor((rows - boxLines.length) / 2));
  const leftPad = Math.max(0, Math.floor((cols - boxWidth) / 2));
  const result = [...baseLines];

  boxLines.forEach((boxLine, i) => {
    const targetRow = startRow + i;
    if (targetRow >= rows - 1) return;
    result[targetRow] = padAnsiEnd(`${" ".repeat(leftPad)}${boxLine}`, cols);
  });
  return result;
}

export function filterPaletteItems(items: readonly PaletteActionItem[], query: string): PaletteActionItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...items];
  const terms = q.split(/\s+/u);
  return items.filter((item) => {
    const hay = `${item.label} ${item.detail} ${item.keywords}`.toLowerCase();
    return terms.every((t) => hay.includes(t));
  });
}

export function filterModelOptions(models: readonly ClientAgentModelOption[], query: string): ClientAgentModelOption[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...models];
  return models.filter((m) => `${m.provider}/${m.id} ${m.name}`.toLowerCase().includes(q));
}

function renderModalBox(
  workspace: CliWorkspaceState,
  modal: NonNullable<ActiveModalState>,
  cols: number,
  color: boolean,
): { boxLines: string[]; width: number } {
  const width = Math.min(Math.max(44, cols - 10), 82);
  const inner = width - 4;
  const top = (title: string) => {
    const label = ` ${truncatePlain(title, inner - 4)} `;
    return style.cyan(
      `╭─${style.bold(label, color)}${"─".repeat(Math.max(1, inner + 1 - displayWidth(label)))}╮`,
      color,
    );
  };
  const row = (content: string) =>
    `${style.cyan("│", color)} ${style.bgDark(padAnsiEnd(content, inner), color)} ${style.cyan("│", color)}`;
  const bottom = style.cyan(`╰${"─".repeat(inner + 2)}╯`, color);

  if (modal.kind === "palette") {
    const filtered = filterPaletteItems(modal.items, modal.query);
    const clamped = Math.max(0, Math.min(filtered.length - 1, modal.selectedIndex));
    const lines: string[] = [
      top("Command Palette (Esc close · Enter run)"),
      row(
        `${style.cyan("❯", color)} ${padPlainEnd(modal.query || "Type to filter agents, channels, commands…", inner - 2)}`,
      ),
      row(style.dim("─".repeat(inner), color)),
    ];
    const visible = filtered.slice(Math.max(0, clamped - 5), Math.max(0, clamped - 5) + 8);
    if (visible.length === 0) {
      lines.push(row(style.dim("No matching commands.", color)));
    } else {
      const start = Math.max(0, clamped - 5);
      visible.forEach((item, idx) => {
        const active = start + idx === clamped;
        const left = truncatePlain(item.label, Math.floor(inner * 0.56));
        const right = truncatePlain(item.detail, Math.max(8, inner - displayWidth(left) - 3));
        const gap = Math.max(1, inner - displayWidth(left) - displayWidth(right));
        const lineText = `${left}${" ".repeat(gap)}${style.dim(right, color)}`;
        lines.push(row(active ? style.bgAccent(style.bold(padAnsiEnd(lineText, inner), color), color) : lineText));
      });
    }
    lines.push(bottom);
    return { boxLines: lines, width };
  }

  if (modal.kind === "model-picker") {
    const filtered = filterModelOptions(modal.models, modal.query);
    const clamped = Math.max(0, Math.min(filtered.length - 1, modal.selectedIndex));
    const fastTag = modal.fastMode ? "ON" : "off";
    const lines: string[] = [
      top(`Model Picker: ${modal.agentName}`),
      row(
        `${style.cyan("Filter:", color)} ${padPlainEnd(modal.query, Math.max(8, inner - 36))} ${style.yellow(`Effort[Tab]:${modal.effort}`, color)} ${style.magenta(`Fast[^F]:${fastTag}`, color)}`,
      ),
      row(style.dim("─".repeat(inner), color)),
    ];
    const start = Math.max(0, clamped - 4);
    const slice = filtered.slice(start, start + 8);
    if (slice.length === 0) {
      lines.push(row(style.dim("No matching models.", color)));
    } else {
      slice.forEach((m, idx) => {
        const active = start + idx === clamped;
        const ready = modal.availableProviders.has(m.provider);
        const dot = ready ? style.green("●", color) : style.dim("○", color);
        const label = truncatePlain(`${m.provider}/${m.id}`, inner - 16);
        const line = `${dot} ${label}`;
        lines.push(row(active ? style.bgAccent(style.bold(padAnsiEnd(line, inner), color), color) : line));
      });
    }
    lines.push(bottom);
    return { boxLines: lines, width };
  }

  if (modal.mode === "approval") {
    const approval = workspace.approvals.find((a) => String(a.requestId) === String(modal.requestId));
    const agentName = workspace.agents.find((a) => a.id === approval?.agentId)?.name ?? approval?.agentId ?? "Agent";
    const lines: string[] = [
      top(`Approval Request #${String(modal.requestId)} (${agentName})`),
      row(`${style.bold("Kind:", color)} ${sanitizeTerminalText(approval?.kind ?? "unknown")}`),
    ];
    if (approval?.command) {
      for (const seg of wrapPlainText(`Command: ${approval.command}`, inner).slice(0, 3)) {
        lines.push(row(style.yellow(seg, color)));
      }
    }
    if (approval?.cwd) {
      lines.push(row(style.dim(truncatePlain(`CWD: ${approval.cwd}`, inner), color)));
    }
    if (approval?.reason) {
      lines.push(row(truncatePlain(`Reason: ${approval.reason}`, inner)));
    }
    lines.push(row(style.dim("─".repeat(inner), color)));
    lines.push(
      row(
        `${style.green("[Y / Enter] Accept", color)}    ${style.red("[N] Decline", color)}    ${style.dim("[Esc] Dismiss", color)}`,
      ),
    );
    lines.push(bottom);
    return { boxLines: lines, width };
  }

  const prompt = workspace.prompts.find((p) => String(p.requestId) === String(modal.requestId));
  const question = prompt?.questions[modal.questionIndex];
  const agentName = workspace.agents.find((a) => a.id === prompt?.agentId)?.name ?? prompt?.agentId ?? "Agent";
  const lines: string[] = [
    top(`Question ${modal.questionIndex + 1}/${prompt?.questions.length ?? 1} from ${agentName}`),
  ];
  if (question) {
    lines.push(row(style.bold(truncatePlain(`${question.header}: ${question.question}`, inner), color)));
    if (question.detail) {
      for (const d of wrapPlainText(question.detail, inner).slice(0, 2)) {
        lines.push(row(style.dim(d, color)));
      }
    }
    lines.push(row(style.dim("─".repeat(inner), color)));
    if (question.options && question.options.length > 0) {
      question.options.slice(0, 6).forEach((opt, idx) => {
        const isCur = idx === modal.optionIndex;
        const checked = modal.selectedLabels.includes(opt.label);
        const box = question.multiSelect ? (checked ? "[✓]" : "[ ]") : isCur ? "(●)" : "( )";
        const text = truncatePlain(`${box} ${opt.label} — ${opt.description}`, inner);
        lines.push(row(isCur ? style.bgAccent(style.bold(padPlainEnd(text, inner), color), color) : text));
      });
      lines.push(
        row(
          style.dim(
            question.multiSelect ? "↑/↓ move · Space toggle · Enter submit" : "↑/↓ choose · Enter submit · Esc cancel",
            color,
          ),
        ),
      );
    } else {
      const shown = question.isSecret ? "•".repeat(modal.customInput.length) : modal.customInput;
      lines.push(row(`${style.cyan("Answer:", color)} ${truncatePlain(shown, inner - 9)}`));
      lines.push(row(style.dim("Type your answer and press Enter · Esc cancel", color)));
    }
  }
  lines.push(bottom);
  return { boxLines: lines, width };
}

function renderComposerSection(
  ui: TuiViewState,
  cols: number,
  color: boolean,
): { lines: string[]; cursorOffsetRow: number; cursorCol1: number } {
  const promptPrefix =
    ui.focus === "composer" && !ui.modal ? style.bold(style.green(" ❯ ", color), color) : style.dim(" ❯ ", color);
  const contPrefix = style.dim(" · ", color);
  const prefixWidth = 3;
  const availWidth = Math.max(10, cols - prefixWidth - 1);

  const rawLines = ui.composerText.split("\n");
  const clampedCursor = Math.max(0, Math.min(ui.composerText.length, ui.composerCursor));

  let remaining = clampedCursor;
  let cursorLogicalLine = 0;
  let cursorColInLine = 0;
  for (let i = 0; i < rawLines.length; i += 1) {
    const lineLen = (rawLines[i] ?? "").length;
    if (remaining <= lineLen) {
      cursorLogicalLine = i;
      cursorColInLine = remaining;
      break;
    }
    remaining -= lineLen + 1;
  }

  const maxVisibleLines = Math.min(5, Math.max(1, rawLines.length));
  const startLine = Math.max(0, Math.min(cursorLogicalLine - maxVisibleLines + 1, rawLines.length - maxVisibleLines));
  const visibleSlice = rawLines.slice(startLine, startLine + maxVisibleLines);

  const rendered: string[] = [];
  let cursorCol1 = prefixWidth + 1;

  visibleSlice.forEach((rawLine, idx) => {
    const logicalIdx = startLine + idx;
    const lead = logicalIdx === 0 ? promptPrefix : contPrefix;
    if (rawLine.length === 0 && rawLines.length === 1 && logicalIdx === 0) {
      const placeholder = style.dim("Message, /command, @agent, or Ctrl+K palette… (Alt+Enter newline)", color);
      rendered.push(padAnsiEnd(`${lead}${placeholder}`, cols));
      return;
    }

    if (logicalIdx === cursorLogicalLine) {
      const before = rawLine.slice(0, cursorColInLine);
      const beforeWidth = displayWidth(before);
      const scrollStart = beforeWidth >= availWidth ? before.length - Math.max(1, availWidth - 4) : 0;
      const windowSlice = truncatePlain(rawLine.slice(scrollStart), availWidth, "");
      const cursorInWindow = displayWidth(rawLine.slice(scrollStart, cursorColInLine));
      cursorCol1 = prefixWidth + cursorInWindow + 1;
      rendered.push(padAnsiEnd(`${lead}${sanitizeTerminalText(windowSlice, false)}`, cols));
    } else {
      rendered.push(padAnsiEnd(`${lead}${truncatePlain(rawLine, availWidth, "…")}`, cols));
    }
  });

  return {
    lines: rendered,
    cursorOffsetRow: cursorLogicalLine - startLine,
    cursorCol1,
  };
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
  const safeRows = Math.max(12, rows);

  const headerLine = renderHeaderBar(
    workspace,
    meta.protocol,
    meta.username,
    meta.role,
    ui.mouseEnabled,
    safeCols,
    color,
  );

  const composer = renderComposerSection(ui, safeCols, color);
  const stagedBarHeight = workspace.stagedFiles.length > 0 ? 1 : 0;
  const suggestions = !ui.modal && ui.focus === "composer" ? computeAutocomplete(workspace, ui.composerText) : [];
  const popupHeight = suggestions.length > 0 ? suggestions.length + 1 : 0;

  const bottomChromeHeight = 1 + stagedBarHeight + composer.lines.length + 1;
  const bodyHeight = Math.max(3, safeRows - 1 - bottomChromeHeight);

  const showSidebar = ui.sidebarOpen && safeCols >= 76;
  const sidebarWidth = showSidebar ? Math.min(30, Math.max(24, Math.floor(safeCols * 0.27))) : 0;
  const viewportWidth = showSidebar ? safeCols - sidebarWidth - 1 : safeCols;

  const sidebarLines = showSidebar ? renderSidebarLines(workspace, ui, sidebarWidth, bodyHeight, color) : [];
  const viewportLines = renderViewportLines(workspace, ui, viewportWidth, bodyHeight, color);

  if (popupHeight > 0 && popupHeight < bodyHeight) {
    const clampedSug = Math.max(0, Math.min(suggestions.length - 1, ui.autocompleteIndex));
    const startRow = bodyHeight - popupHeight;
    viewportLines[startRow] = style.dim("─".repeat(viewportWidth), color);
    suggestions.forEach((sug, idx) => {
      const active = idx === clampedSug;
      const lineText = ` ${padPlainEnd(sug.display, 18)} ${truncatePlain(sug.description, Math.max(8, viewportWidth - 22))}`;
      viewportLines[startRow + 1 + idx] = active
        ? style.bgAccent(style.bold(padPlainEnd(lineText, viewportWidth), color), color)
        : style.bgDark(padPlainEnd(lineText, viewportWidth), color);
    });
  }

  const combinedBody: string[] = [];
  for (let i = 0; i < bodyHeight; i += 1) {
    if (showSidebar) {
      combinedBody.push(`${sidebarLines[i] ?? ""}${style.dim("│", color)}${viewportLines[i] ?? ""}`);
    } else {
      combinedBody.push(viewportLines[i] ?? "");
    }
  }

  const divider = style.dim("─".repeat(safeCols), color);
  const extraBars: string[] = [];
  if (workspace.stagedFiles.length > 0) {
    const names = workspace.stagedFiles.map((f) => basename(f)).join(", ");
    extraBars.push(
      padAnsiEnd(
        ` ${style.cyan(`📎 Attached (${workspace.stagedFiles.length}):`, color)} ${truncatePlain(names, Math.max(10, safeCols - 36))} ${style.dim("(/unstage to clear)", color)}`,
        safeCols,
      ),
    );
  }

  const focusHint = `Focus:${ui.focus} · ^K:Palette · ^A:Attn · Tab:Focus · /help`;
  const statusLeft = workspace.statusBanner
    ? style.yellow(` ${truncatePlain(workspace.statusBanner, Math.max(10, safeCols - focusHint.length - 4))}`, color)
    : style.dim(" Ready", color);
  const gap = Math.max(1, safeCols - displayWidth(statusLeft) - focusHint.length - 1);
  const statusLine = style.bgDark(
    padAnsiEnd(`${statusLeft}${" ".repeat(gap)}${style.dim(focusHint, color)} `, safeCols),
    color,
  );

  let frameLines = [headerLine, ...combinedBody, divider, ...extraBars, ...composer.lines, statusLine];

  if (ui.modal) {
    const { boxLines, width } = renderModalBox(workspace, ui.modal, safeCols, color);
    frameLines = overlayBox(frameLines, boxLines, width, safeCols, safeRows);
  }

  const composerFirstRow1 = 1 + bodyHeight + 1 + extraBars.length + 1;

  return {
    lines: frameLines.slice(0, safeRows),
    cursor:
      ui.focus === "composer" && !ui.showHelp && !ui.modal
        ? {
            row1: composerFirstRow1 + composer.cursorOffsetRow,
            col1: composer.cursorCol1,
          }
        : null,
    hitMap: {
      sidebarWidth: showSidebar ? sidebarWidth : 0,
      tabRow1: 2,
      itemStartRow1: 4,
      itemRowSpan: 2,
    },
  };
}
