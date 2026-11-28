import type { AgentReasoningEffort } from "@openbot/contracts/ipc";
import { colorsEnabled } from "../terminal-safety";
import { type CliWorkspaceSession, matchAgentByQuery, matchChannelByQuery } from "../workspace-session";
import { DifferentialScreenRenderer, type KeyInput, TerminalInputParser } from "./ansi";
import {
  computeAutocomplete,
  filterModelOptions,
  filterPaletteItems,
  type PaletteActionItem,
  renderTuiFrame,
  type SidebarLayoutHitMap,
  type SidebarTab,
  type TuiViewState,
} from "./render";

export interface CliReadableStream extends AsyncIterable<Buffer | string> {
  isTTY?: boolean | undefined;
  isRaw?: boolean | undefined;
  setRawMode?: ((mode: boolean) => unknown) | undefined;
  resume(): unknown;
  pause(): unknown;
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  off(event: "data", listener: (chunk: Buffer | string) => void): unknown;
}

export interface CliWritableStream {
  isTTY?: boolean | undefined;
  columns?: number | undefined;
  rows?: number | undefined;
  write(chunk: string | Uint8Array): boolean;
  on(event: "resize", listener: () => void): unknown;
  off(event: "resize", listener: () => void): unknown;
}

export interface RunTuiOptions {
  initialAgentQuery?: string | undefined;
  stdin?: CliReadableStream | undefined;
  stdout?: CliWritableStream | undefined;
}

const EFFORT_CYCLE: readonly AgentReasoningEffort[] = ["low", "medium", "high", "xhigh"];

function isValidEffort(value: string): value is AgentReasoningEffort {
  return value === "low" || value === "medium" || value === "high" || value === "xhigh";
}

export async function runInteractiveTui(
  workspaceSession: CliWorkspaceSession,
  options: RunTuiOptions = {},
): Promise<void> {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const color = colorsEnabled(process.env, Boolean(stdout.isTTY));
  const renderer = new DifferentialScreenRenderer((chunk) => {
    stdout.write(chunk);
  });
  const parser = new TerminalInputParser();

  const ui: TuiViewState = {
    sidebarOpen: true,
    sidebarTab: "agents",
    focus: "composer",
    sidebarIndex: 0,
    scrollOffsetFromBottom: 0,
    composerText: "",
    composerCursor: 0,
    showHelp: false,
    mouseEnabled: true,
    selectedAgentId: null,
    autocompleteIndex: 0,
    modal: null,
  };

  const history: string[] = [];
  let historyIndex = -1;
  let running = true;
  let lastHitMap: SidebarLayoutHitMap = {
    sidebarWidth: 0,
    tabRow1: 2,
    itemStartRow1: 4,
    itemRowSpan: 2,
  };

  const getDimensions = () => ({
    cols: stdout.columns && stdout.columns > 0 ? stdout.columns : 100,
    rows: stdout.rows && stdout.rows > 0 ? stdout.rows : 30,
  });

  const draw = () => {
    if (!running) return;
    const { cols, rows } = getDimensions();
    const frame = renderTuiFrame(
      workspaceSession.state,
      ui,
      {
        protocol: workspaceSession.session.compatibility.negotiatedProtocol,
        username: workspaceSession.session.member.username,
        role: workspaceSession.session.member.role,
      },
      cols,
      rows,
      color,
    );
    lastHitMap = frame.hitMap;
    renderer.render(frame.lines, cols, rows, frame.cursor);
  };

  const activeOrSelectedAgentId = (): string | null =>
    (workspaceSession.state.activeView?.kind === "agent"
      ? workspaceSession.state.activeView.agentId
      : ui.selectedAgentId) ??
    workspaceSession.state.agents[0]?.id ??
    null;

  const openAttentionModal = (): boolean => {
    const firstApproval = workspaceSession.state.approvals[0];
    if (firstApproval) {
      ui.modal = {
        kind: "attention",
        mode: "approval",
        requestId: firstApproval.requestId,
        questionIndex: 0,
        optionIndex: 0,
        selectedLabels: [],
        customInput: "",
        collectedAnswers: {},
      };
      draw();
      return true;
    }
    const firstPrompt = workspaceSession.state.prompts[0];
    if (firstPrompt) {
      ui.modal = {
        kind: "attention",
        mode: "prompt",
        requestId: firstPrompt.requestId,
        questionIndex: 0,
        optionIndex: 0,
        selectedLabels: [],
        customInput: "",
        collectedAnswers: {},
      };
      draw();
      return true;
    }
    workspaceSession.setStatusBanner("No pending approvals or prompts.");
    return false;
  };

  const openModelPickerModal = async (): Promise<void> => {
    const agentId = activeOrSelectedAgentId();
    const agent = workspaceSession.state.agents.find((a) => a.id === agentId);
    if (!agent) {
      workspaceSession.setStatusBanner("Select an agent first before opening model picker.");
      return;
    }
    workspaceSession.setStatusBanner("Loading model catalog…");
    const { models, status } = await workspaceSession.listModelCatalog();
    const availableProviders = new Set(
      (status?.providers ?? []).filter((p) => p.state === "available").map((p) => p.id),
    );
    const currentIdx = Math.max(
      0,
      models.findIndex((m) => m.provider === agent.provider && m.id === agent.model),
    );
    ui.modal = {
      kind: "model-picker",
      agentId: agent.id,
      agentName: agent.name,
      query: "",
      selectedIndex: currentIdx,
      effort: agent.reasoningEffort,
      fastMode: false,
      models,
      availableProviders,
    };
    workspaceSession.setStatusBanner(null);
    draw();
  };

  const buildPaletteActions = (): PaletteActionItem[] => {
    const items: PaletteActionItem[] = [];
    for (const agent of workspaceSession.state.agents) {
      items.push({
        id: `agent:${agent.id}`,
        label: `Switch to agent: ${agent.name}`,
        detail: `${agent.provider}/${agent.model}`,
        keywords: `agent chat ${agent.name} ${agent.provider} ${agent.model}`,
      });
      for (const thread of workspaceSession.state.threadsByAgent[agent.id] ?? []) {
        items.push({
          id: `thread:${agent.id}:${thread.id}`,
          label: `Open thread: ${thread.title || thread.id}`,
          detail: `${agent.name} · ${thread.state}`,
          keywords: `thread task ${agent.name} ${thread.title}`,
        });
      }
    }
    for (const ch of workspaceSession.state.channels) {
      items.push({
        id: `channel:${ch.id}`,
        label: `Open channel: #${ch.name}`,
        detail: `${ch.members.length} agents`,
        keywords: `channel group #${ch.name}`,
      });
    }
    items.push(
      {
        id: "action:model",
        label: "Change Agent Model & Reasoning Effort…",
        detail: "/model",
        keywords: "model provider effort fast",
      },
      {
        id: "action:compact",
        label: "Compact Active Conversation Context",
        detail: "/compact",
        keywords: "compact summarize context token",
      },
      {
        id: "action:attention",
        label: "Respond to Pending Approvals & Prompts",
        detail: "Ctrl+A",
        keywords: "approval prompt answer accept decline",
      },
      {
        id: "action:clear",
        label: "Clear Active Agent Context",
        detail: "/clear",
        keywords: "clear reset context",
      },
      {
        id: "action:sidebar",
        label: "Toggle Sidebar Panel",
        detail: "Ctrl+B",
        keywords: "sidebar panel layout",
      },
      {
        id: "action:mouse",
        label: ui.mouseEnabled ? "Disable Mouse Tracking (for terminal text selection)" : "Enable Mouse Tracking",
        detail: "/mouse",
        keywords: "mouse wheel scroll copy select",
      },
      {
        id: "action:refresh",
        label: "Refresh Workspace State",
        detail: "/refresh",
        keywords: "refresh reload sync",
      },
      {
        id: "action:help",
        label: "Show Keyboard & Command Help",
        detail: "/help",
        keywords: "help shortcuts commands",
      },
      {
        id: "action:quit",
        label: "Quit OpenBot TUI",
        detail: "/quit",
        keywords: "quit exit close",
      },
    );
    return items;
  };

  const openCommandPalette = () => {
    ui.modal = {
      kind: "palette",
      query: "",
      selectedIndex: 0,
      items: buildPaletteActions(),
    };
    draw();
  };

  const sidebarItemCount = (): number => {
    const state = workspaceSession.state;
    if (ui.sidebarTab === "agents") return state.agents.length;
    if (ui.sidebarTab === "threads") {
      const agentId = ui.selectedAgentId ?? state.agents[0]?.id;
      return agentId ? 1 + (state.threadsByAgent[agentId]?.length ?? 0) : 0;
    }
    if (ui.sidebarTab === "channels") return state.channels.length;
    return state.approvals.length + state.prompts.length;
  };

  const activateSidebarSelection = async (): Promise<void> => {
    const state = workspaceSession.state;
    if (ui.sidebarTab === "agents") {
      const chosen = state.agents[ui.sidebarIndex];
      if (!chosen) return;
      ui.selectedAgentId = chosen.id;
      ui.scrollOffsetFromBottom = 0;
      ui.focus = "composer";
      await workspaceSession.openAgentConversation(chosen.id, null);
      return;
    }
    if (ui.sidebarTab === "threads") {
      const agentId = ui.selectedAgentId ?? state.agents[0]?.id;
      if (!agentId) return;
      if (ui.sidebarIndex === 0) {
        ui.scrollOffsetFromBottom = 0;
        ui.focus = "composer";
        await workspaceSession.openAgentConversation(agentId, null);
        return;
      }
      const threads = state.threadsByAgent[agentId] ?? [];
      const chosenTask = threads[ui.sidebarIndex - 1];
      if (!chosenTask) return;
      ui.scrollOffsetFromBottom = 0;
      ui.focus = "composer";
      await workspaceSession.openAgentConversation(agentId, chosenTask.id);
      return;
    }
    if (ui.sidebarTab === "channels") {
      const channel = state.channels[ui.sidebarIndex];
      if (!channel) return;
      ui.scrollOffsetFromBottom = 0;
      ui.focus = "composer";
      await workspaceSession.openChannel(channel.id);
      return;
    }
    openAttentionModal();
  };

  const executePaletteItem = async (item: PaletteActionItem): Promise<boolean> => {
    ui.modal = null;
    if (item.id.startsWith("agent:")) {
      const agentId = item.id.slice("agent:".length);
      ui.selectedAgentId = agentId;
      ui.scrollOffsetFromBottom = 0;
      await workspaceSession.openAgentConversation(agentId, null);
      return true;
    }
    if (item.id.startsWith("thread:")) {
      const [, agentId = "", taskId = ""] = item.id.split(":");
      if (agentId && taskId) {
        ui.selectedAgentId = agentId;
        ui.scrollOffsetFromBottom = 0;
        await workspaceSession.openAgentConversation(agentId, taskId);
      }
      return true;
    }
    if (item.id.startsWith("channel:")) {
      const channelId = item.id.slice("channel:".length);
      ui.scrollOffsetFromBottom = 0;
      await workspaceSession.openChannel(channelId);
      return true;
    }
    switch (item.id) {
      case "action:model":
        await openModelPickerModal();
        return true;
      case "action:compact":
        return executeSlashCommand("/compact");
      case "action:attention":
        openAttentionModal();
        return true;
      case "action:clear":
        return executeSlashCommand("/clear");
      case "action:sidebar":
        ui.sidebarOpen = !ui.sidebarOpen;
        draw();
        return true;
      case "action:mouse":
        return executeSlashCommand("/mouse");
      case "action:refresh":
        return executeSlashCommand("/refresh");
      case "action:help":
        ui.showHelp = true;
        draw();
        return true;
      case "action:quit":
        return false;
      default:
        draw();
        return true;
    }
  };

  const executeSlashCommand = async (rawLine: string): Promise<boolean> => {
    const [cmd = "", ...restParts] = rawLine.trim().slice(1).split(/\s+/u);
    const argText = restParts.join(" ").trim();
    const lower = cmd.toLowerCase();

    switch (lower) {
      case "q":
      case "quit":
      case "exit":
        return false;
      case "help":
      case "?":
        ui.showHelp = !ui.showHelp;
        workspaceSession.setStatusBanner(ui.showHelp ? "Showing help (press Esc or /help to close)" : null);
        return true;
      case "mouse":
        ui.mouseEnabled = !ui.mouseEnabled;
        renderer.setMouseTracking(ui.mouseEnabled);
        workspaceSession.setStatusBanner(
          ui.mouseEnabled ? "Mouse tracking enabled." : "Mouse tracking disabled (native terminal text copy active).",
        );
        return true;
      case "palette":
        openCommandPalette();
        return true;
      case "interact":
      case "attn":
        openAttentionModal();
        return true;
      case "refresh":
        workspaceSession.setStatusBanner("Refreshing workspace…");
        await workspaceSession.refreshWorkspace();
        if (workspaceSession.state.activeView?.kind === "agent") {
          await workspaceSession.openAgentConversation(
            workspaceSession.state.activeView.agentId,
            workspaceSession.state.activeView.taskId,
          );
        } else if (workspaceSession.state.activeView?.kind === "channel") {
          await workspaceSession.openChannel(workspaceSession.state.activeView.channelId);
        }
        workspaceSession.setStatusBanner("Workspace refreshed.");
        return true;
      case "agent": {
        if (!argText) {
          workspaceSession.setStatusBanner("Usage: /agent <name-or-id>");
          return true;
        }
        const matched = matchAgentByQuery(workspaceSession.state.agents, argText);
        if (!matched) {
          workspaceSession.setStatusBanner(`Agent "${argText}" not found.`);
          return true;
        }
        ui.selectedAgentId = matched.id;
        ui.scrollOffsetFromBottom = 0;
        workspaceSession.setStatusBanner(null);
        await workspaceSession.openAgentConversation(matched.id, null);
        return true;
      }
      case "model": {
        const agentId = activeOrSelectedAgentId();
        if (!agentId) {
          workspaceSession.setStatusBanner("No agent selected.");
          return true;
        }
        if (!argText) {
          await openModelPickerModal();
          return true;
        }
        const [modelSpec = "", maybeEffort = ""] = argText.split(/\s+/u);
        const slashIdx = modelSpec.indexOf("/");
        if (slashIdx <= 0) {
          workspaceSession.setStatusBanner("Usage: /model [provider/model] [low|medium|high|xhigh]");
          return true;
        }
        const provider = modelSpec.slice(0, slashIdx);
        const model = modelSpec.slice(slashIdx + 1);
        const effort = isValidEffort(maybeEffort) ? maybeEffort : undefined;
        await workspaceSession.updateAgentModel({
          agentId,
          provider,
          model,
          ...(effort ? { reasoningEffort: effort } : {}),
        });
        workspaceSession.setStatusBanner(`Updated model to ${provider}/${model}.`);
        return true;
      }
      case "compact": {
        if (workspaceSession.state.activeView?.kind !== "agent") {
          workspaceSession.setStatusBanner("Open an agent conversation to compact context.");
          return true;
        }
        workspaceSession.setStatusBanner("Compacting context…");
        await workspaceSession.compactContext(
          workspaceSession.state.activeView.agentId,
          workspaceSession.state.activeView.taskId,
        );
        workspaceSession.setStatusBanner("Context compacted.");
        return true;
      }
      case "attach":
      case "file": {
        if (!argText) {
          workspaceSession.setStatusBanner("Usage: /attach <file-path>");
          return true;
        }
        const staged = workspaceSession.stageFile(argText);
        workspaceSession.setStatusBanner(`Staged attachment: ${staged}`);
        return true;
      }
      case "unstage": {
        workspaceSession.clearStagedFiles();
        workspaceSession.setStatusBanner("Cleared staged attachments.");
        return true;
      }
      case "search": {
        if (!argText) {
          workspaceSession.setStatusBanner("Usage: /search <query>");
          return true;
        }
        const hits = await workspaceSession.searchMessages(argText, {
          includeSideThreads: true,
          limit: 5,
        });
        if (hits.results.length === 0) {
          workspaceSession.setStatusBanner(`No messages matched "${argText}".`);
        } else {
          const first = hits.results[0];
          const agentName =
            workspaceSession.state.agents.find((a) => a.id === first?.agentId)?.name ?? first?.agentId ?? "";
          workspaceSession.setStatusBanner(
            `Found ${hits.total} match(es) — latest in ${agentName}: "${(first?.text ?? "").slice(0, 48)}"`,
          );
        }
        return true;
      }
      case "main": {
        const agentId = activeOrSelectedAgentId();
        if (!agentId) {
          workspaceSession.setStatusBanner("No agent available.");
          return true;
        }
        ui.scrollOffsetFromBottom = 0;
        await workspaceSession.openAgentConversation(agentId, null);
        return true;
      }
      case "thread": {
        const [sub = "", ...subRest] = argText.split(/\s+/u);
        const promptText = subRest.join(" ").trim();
        const agentId = activeOrSelectedAgentId();
        if (!agentId || sub.toLowerCase() !== "new" || !promptText) {
          workspaceSession.setStatusBanner("Usage: /thread new <initial-message>");
          return true;
        }
        const files = [...workspaceSession.state.stagedFiles];
        workspaceSession.clearStagedFiles();
        workspaceSession.setStatusBanner("Starting side thread…");
        const started = await workspaceSession.sendAgentMessage(agentId, promptText, {
          startNewThread: true,
          filePaths: files,
        });
        if (started.taskId) {
          await workspaceSession.openAgentConversation(agentId, started.taskId);
        }
        workspaceSession.setStatusBanner("Side thread started.");
        return true;
      }
      case "channel": {
        if (!argText) {
          workspaceSession.setStatusBanner("Usage: /channel <name-or-id>");
          return true;
        }
        const matched = matchChannelByQuery(workspaceSession.state.channels, argText);
        if (!matched) {
          workspaceSession.setStatusBanner(`Channel "${argText}" not found.`);
          return true;
        }
        ui.scrollOffsetFromBottom = 0;
        workspaceSession.setStatusBanner(null);
        await workspaceSession.openChannel(matched.id);
        return true;
      }
      case "new": {
        if (!argText) {
          workspaceSession.setStatusBanner("Usage: /new <agent-name>");
          return true;
        }
        workspaceSession.setStatusBanner(`Creating agent "${argText}"…`);
        const created = await workspaceSession.createAgent({ name: argText });
        ui.selectedAgentId = created.id;
        await workspaceSession.openAgentConversation(created.id, null);
        workspaceSession.setStatusBanner(`Created agent "${created.name}".`);
        return true;
      }
      case "stop": {
        if (workspaceSession.state.activeView?.kind !== "agent") {
          workspaceSession.setStatusBanner("Open an agent conversation to stop an active turn.");
          return true;
        }
        const { agentId, taskId } = workspaceSession.state.activeView;
        if (taskId) {
          await workspaceSession.controlThread("stop", agentId, taskId);
          workspaceSession.setStatusBanner("Stopped side thread.");
        } else {
          await workspaceSession.interruptTurn(agentId);
          workspaceSession.setStatusBanner("Interrupted active turn.");
        }
        return true;
      }
      case "clear": {
        if (workspaceSession.state.activeView?.kind !== "agent") {
          workspaceSession.setStatusBanner("Open an agent conversation to clear context.");
          return true;
        }
        await workspaceSession.clearContext(workspaceSession.state.activeView.agentId);
        workspaceSession.setStatusBanner("Cleared conversation context.");
        return true;
      }
      case "approve":
      case "decline": {
        const target =
          (argText
            ? workspaceSession.state.approvals.find((a) => String(a.requestId) === argText)
            : workspaceSession.state.approvals[0]) ?? null;
        if (!target) {
          workspaceSession.setStatusBanner("No matching pending approval.");
          return true;
        }
        const decision = lower === "approve" ? "accept" : "decline";
        await workspaceSession.answerApproval(target.requestId, decision);
        workspaceSession.setStatusBanner(`Approval ${String(target.requestId)} ${decision}ed.`);
        return true;
      }
      case "answer": {
        const pending = workspaceSession.state.prompts;
        if (pending.length === 0) {
          workspaceSession.setStatusBanner("No pending prompts.");
          return true;
        }
        const tokens = restParts;
        const firstPrompt = pending[0];
        if (!firstPrompt) return true;
        let chosenPrompt = firstPrompt;
        let pairTokens = tokens;
        if (tokens[0] && !tokens[0].includes("=")) {
          const explicit = pending.find((p) => String(p.requestId) === tokens[0]);
          if (explicit) {
            chosenPrompt = explicit;
            pairTokens = tokens.slice(1);
          }
        }
        const answers: Record<string, string[]> = {};
        for (const pair of pairTokens) {
          const eq = pair.indexOf("=");
          if (eq > 0) {
            const k = pair.slice(0, eq);
            const v = pair.slice(eq + 1);
            answers[k] = [v];
          }
        }
        if (Object.keys(answers).length === 0 && chosenPrompt.questions.length === 1 && argText) {
          const singleQuestion = chosenPrompt.questions[0];
          if (singleQuestion) {
            answers[singleQuestion.id] = [argText];
          }
        }
        if (Object.keys(answers).length === 0) {
          openAttentionModal();
          return true;
        }
        await workspaceSession.answerPrompt(chosenPrompt.requestId, answers);
        workspaceSession.setStatusBanner(`Answered prompt ${String(chosenPrompt.requestId)}.`);
        return true;
      }
      default:
        workspaceSession.setStatusBanner(`Unknown command "/${cmd}". Type /help for commands.`);
        return true;
    }
  };

  const submitComposer = async (): Promise<boolean> => {
    const text = ui.composerText.trim();
    const stagedFiles = [...workspaceSession.state.stagedFiles];
    if (!text && stagedFiles.length === 0) return true;

    ui.composerText = "";
    ui.composerCursor = 0;
    ui.autocompleteIndex = 0;
    if (text) history.push(text);
    historyIndex = -1;

    if (text.startsWith("/") && !text.includes("\n") && stagedFiles.length === 0) {
      return executeSlashCommand(text);
    }

    ui.showHelp = false;
    ui.scrollOffsetFromBottom = 0;
    const activeView = workspaceSession.state.activeView;
    if (!activeView) {
      const firstAgent = workspaceSession.state.agents[0];
      if (!firstAgent) {
        workspaceSession.setStatusBanner("No agents yet. Create one with /new <agent-name>.");
        return true;
      }
      ui.selectedAgentId = firstAgent.id;
      workspaceSession.clearStagedFiles();
      await workspaceSession.openAgentConversation(firstAgent.id, null);
      await workspaceSession.sendAgentMessage(firstAgent.id, text, { filePaths: stagedFiles });
      return true;
    }

    workspaceSession.clearStagedFiles();
    if (activeView.kind === "agent") {
      await workspaceSession.sendAgentMessage(activeView.agentId, text, {
        taskId: activeView.taskId,
        filePaths: stagedFiles,
      });
    } else {
      await workspaceSession.sendChannelMessage(activeView.channelId, text, stagedFiles);
    }
    return true;
  };

  const handleModalKey = async (key: KeyInput): Promise<boolean> => {
    const modal = ui.modal;
    if (!modal) return true;

    if (key.kind === "escape") {
      ui.modal = null;
      draw();
      return true;
    }

    if (modal.kind === "palette") {
      const filtered = filterPaletteItems(modal.items, modal.query);
      if (key.kind === "up") {
        modal.selectedIndex = Math.max(0, modal.selectedIndex - 1);
        draw();
        return true;
      }
      if (key.kind === "down") {
        modal.selectedIndex = Math.min(Math.max(0, filtered.length - 1), modal.selectedIndex + 1);
        draw();
        return true;
      }
      if (key.kind === "backspace") {
        modal.query = modal.query.slice(0, -1);
        modal.selectedIndex = 0;
        draw();
        return true;
      }
      if (key.kind === "char") {
        modal.query += key.value;
        modal.selectedIndex = 0;
        draw();
        return true;
      }
      if (key.kind === "enter") {
        const chosen = filtered[Math.max(0, Math.min(filtered.length - 1, modal.selectedIndex))];
        if (chosen) return executePaletteItem(chosen);
        ui.modal = null;
        draw();
        return true;
      }
      return true;
    }

    if (modal.kind === "model-picker") {
      const filtered = filterModelOptions(modal.models, modal.query);
      if (key.kind === "up") {
        modal.selectedIndex = Math.max(0, modal.selectedIndex - 1);
        draw();
        return true;
      }
      if (key.kind === "down") {
        modal.selectedIndex = Math.min(Math.max(0, filtered.length - 1), modal.selectedIndex + 1);
        draw();
        return true;
      }
      if (key.kind === "tab") {
        const curIdx = EFFORT_CYCLE.indexOf(modal.effort);
        modal.effort = EFFORT_CYCLE[(curIdx + 1) % EFFORT_CYCLE.length] ?? "medium";
        draw();
        return true;
      }
      if (key.kind === "ctrl" && key.key === "f") {
        modal.fastMode = !modal.fastMode;
        draw();
        return true;
      }
      if (key.kind === "backspace") {
        modal.query = modal.query.slice(0, -1);
        modal.selectedIndex = 0;
        draw();
        return true;
      }
      if (key.kind === "char") {
        modal.query += key.value;
        modal.selectedIndex = 0;
        draw();
        return true;
      }
      if (key.kind === "enter") {
        const chosen = filtered[Math.max(0, Math.min(filtered.length - 1, modal.selectedIndex))];
        ui.modal = null;
        if (chosen) {
          await workspaceSession.updateAgentModel({
            agentId: modal.agentId,
            provider: chosen.provider,
            model: chosen.id,
            reasoningEffort: modal.effort,
            ...(modal.fastMode ? { fastMode: true } : {}),
          });
          workspaceSession.setStatusBanner(
            `Switched ${modal.agentName} to ${chosen.provider}/${chosen.id} (${modal.effort}).`,
          );
        }
        draw();
        return true;
      }
      return true;
    }

    if (modal.mode === "approval") {
      if (key.kind === "enter" || (key.kind === "char" && key.value.toLowerCase() === "y")) {
        const id = modal.requestId;
        ui.modal = null;
        await workspaceSession.answerApproval(id, "accept");
        workspaceSession.setStatusBanner(`Approved request ${String(id)}.`);
        return true;
      }
      if (key.kind === "char" && key.value.toLowerCase() === "n") {
        const id = modal.requestId;
        ui.modal = null;
        await workspaceSession.answerApproval(id, "decline");
        workspaceSession.setStatusBanner(`Declined request ${String(id)}.`);
        return true;
      }
      return true;
    }

    const prompt = workspaceSession.state.prompts.find((p) => String(p.requestId) === String(modal.requestId));
    const question = prompt?.questions[modal.questionIndex];
    if (!prompt || !question) {
      ui.modal = null;
      draw();
      return true;
    }

    if (question.options && question.options.length > 0) {
      if (key.kind === "up") {
        modal.optionIndex = Math.max(0, modal.optionIndex - 1);
        draw();
        return true;
      }
      if (key.kind === "down") {
        modal.optionIndex = Math.min(question.options.length - 1, modal.optionIndex + 1);
        draw();
        return true;
      }
      if (key.kind === "char" && key.value === " " && question.multiSelect) {
        const opt = question.options[modal.optionIndex];
        if (opt) {
          if (modal.selectedLabels.includes(opt.label)) {
            modal.selectedLabels = modal.selectedLabels.filter((l) => l !== opt.label);
          } else {
            modal.selectedLabels = [...modal.selectedLabels, opt.label];
          }
        }
        draw();
        return true;
      }
      if (key.kind === "enter") {
        const chosenOpt = question.options[modal.optionIndex];
        const values = question.multiSelect
          ? modal.selectedLabels.length > 0
            ? modal.selectedLabels
            : chosenOpt
              ? [chosenOpt.label]
              : []
          : chosenOpt
            ? [chosenOpt.label]
            : [];
        modal.collectedAnswers[question.id] = values;
        if (modal.questionIndex + 1 < prompt.questions.length) {
          modal.questionIndex += 1;
          modal.optionIndex = 0;
          modal.selectedLabels = [];
          modal.customInput = "";
          draw();
          return true;
        }
        const answers = { ...modal.collectedAnswers };
        const reqId = prompt.requestId;
        ui.modal = null;
        await workspaceSession.answerPrompt(reqId, answers);
        workspaceSession.setStatusBanner(`Answered prompt ${String(reqId)}.`);
        return true;
      }
      return true;
    }

    if (key.kind === "backspace") {
      modal.customInput = modal.customInput.slice(0, -1);
      draw();
      return true;
    }
    if (key.kind === "char") {
      modal.customInput += key.value;
      draw();
      return true;
    }
    if (key.kind === "paste") {
      modal.customInput += key.text.replaceAll("\n", " ");
      draw();
      return true;
    }
    if (key.kind === "enter") {
      modal.collectedAnswers[question.id] = [modal.customInput];
      if (modal.questionIndex + 1 < prompt.questions.length) {
        modal.questionIndex += 1;
        modal.optionIndex = 0;
        modal.selectedLabels = [];
        modal.customInput = "";
        draw();
        return true;
      }
      const answers = { ...modal.collectedAnswers };
      const reqId = prompt.requestId;
      ui.modal = null;
      await workspaceSession.answerPrompt(reqId, answers);
      workspaceSession.setStatusBanner(`Answered prompt ${String(reqId)}.`);
      return true;
    }

    return true;
  };

  const moveComposerVertical = (delta: -1 | 1): boolean => {
    const lines = ui.composerText.split("\n");
    if (lines.length <= 1) return false;
    let remaining = ui.composerCursor;
    let curLine = 0;
    let col = 0;
    for (let i = 0; i < lines.length; i += 1) {
      const len = (lines[i] ?? "").length;
      if (remaining <= len) {
        curLine = i;
        col = remaining;
        break;
      }
      remaining -= len + 1;
    }
    const targetLine = curLine + delta;
    if (targetLine < 0 || targetLine >= lines.length) return false;
    let nextOffset = 0;
    for (let i = 0; i < targetLine; i += 1) {
      nextOffset += (lines[i] ?? "").length + 1;
    }
    nextOffset += Math.min(col, (lines[targetLine] ?? "").length);
    ui.composerCursor = nextOffset;
    return true;
  };

  const handleMouseInput = async (key: KeyInput): Promise<void> => {
    if (ui.modal) return;
    if (key.kind === "mouse-wheel") {
      const overSidebar = lastHitMap.sidebarWidth > 0 && key.col1 <= lastHitMap.sidebarWidth;
      if (overSidebar) {
        const count = sidebarItemCount();
        if (count > 0) {
          ui.sidebarIndex =
            key.direction === "up" ? Math.max(0, ui.sidebarIndex - 1) : Math.min(count - 1, ui.sidebarIndex + 1);
          draw();
        }
      } else {
        ui.scrollOffsetFromBottom =
          key.direction === "up" ? ui.scrollOffsetFromBottom + 3 : Math.max(0, ui.scrollOffsetFromBottom - 3);
        draw();
      }
      return;
    }
    if (key.kind === "mouse-click" && key.button === "left") {
      if (lastHitMap.sidebarWidth > 0 && key.col1 <= lastHitMap.sidebarWidth) {
        if (key.row1 === lastHitMap.tabRow1) {
          const quarter = Math.max(5, Math.floor(lastHitMap.sidebarWidth / 4));
          const tabIdx = Math.min(3, Math.floor((key.col1 - 1) / quarter));
          const order: SidebarTab[] = ["agents", "threads", "channels", "attention"];
          ui.sidebarTab = order[tabIdx] ?? "agents";
          ui.sidebarIndex = 0;
          ui.focus = "sidebar";
          draw();
          return;
        }
        if (key.row1 >= lastHitMap.itemStartRow1) {
          const clickedOffset = Math.floor((key.row1 - lastHitMap.itemStartRow1) / lastHitMap.itemRowSpan);
          const count = sidebarItemCount();
          if (clickedOffset >= 0 && clickedOffset < count) {
            ui.sidebarIndex = clickedOffset;
            ui.focus = "sidebar";
            await activateSidebarSelection();
            draw();
          }
          return;
        }
      } else {
        ui.focus = "composer";
        draw();
      }
    }
  };

  const handleKeyInput = async (key: KeyInput): Promise<boolean> => {
    if (key.kind === "ctrl" && (key.key === "c" || key.key === "q")) {
      return false;
    }

    if (key.kind === "ctrl" && (key.key === "k" || key.key === "p")) {
      openCommandPalette();
      return true;
    }

    if (key.kind === "mouse-wheel" || key.kind === "mouse-click") {
      await handleMouseInput(key);
      return true;
    }

    if (ui.modal) {
      return handleModalKey(key);
    }

    if (key.kind === "ctrl" && key.key === "a") {
      openAttentionModal();
      return true;
    }

    if (key.kind === "ctrl" && key.key === "b") {
      ui.sidebarOpen = !ui.sidebarOpen;
      draw();
      return true;
    }

    if (key.kind === "ctrl" && key.key === "r") {
      await executeSlashCommand("/refresh");
      return true;
    }

    if (key.kind === "escape") {
      if (ui.showHelp) {
        ui.showHelp = false;
        workspaceSession.setStatusBanner(null);
      } else {
        ui.focus = "composer";
      }
      draw();
      return true;
    }

    if (key.kind === "page-up") {
      ui.scrollOffsetFromBottom += 8;
      draw();
      return true;
    }
    if (key.kind === "page-down") {
      ui.scrollOffsetFromBottom = Math.max(0, ui.scrollOffsetFromBottom - 8);
      draw();
      return true;
    }

    if (ui.focus === "composer") {
      const suggestions = computeAutocomplete(workspaceSession.state, ui.composerText);
      if (key.kind === "tab" && suggestions.length > 0) {
        const chosen = suggestions[Math.max(0, Math.min(suggestions.length - 1, ui.autocompleteIndex))];
        if (chosen) {
          ui.composerText = chosen.insertText;
          ui.composerCursor = ui.composerText.length;
          ui.autocompleteIndex = 0;
          draw();
          return true;
        }
      }
    }

    if (key.kind === "tab" || key.kind === "shift-tab") {
      const order: Array<TuiViewState["focus"]> = ui.sidebarOpen
        ? ["composer", "sidebar", "viewport"]
        : ["composer", "viewport"];
      const idx = order.indexOf(ui.focus);
      const nextIdx = key.kind === "tab" ? (idx + 1) % order.length : (idx - 1 + order.length) % order.length;
      ui.focus = order[nextIdx] ?? "composer";
      draw();
      return true;
    }

    if (ui.focus === "sidebar") {
      const count = sidebarItemCount();
      if (key.kind === "char" && ["1", "2", "3", "4"].includes(key.value)) {
        const map: Record<string, SidebarTab> = {
          "1": "agents",
          "2": "threads",
          "3": "channels",
          "4": "attention",
        };
        ui.sidebarTab = map[key.value] ?? "agents";
        ui.sidebarIndex = 0;
        draw();
        return true;
      }
      if (key.kind === "left" || key.kind === "right") {
        const tabs: SidebarTab[] = ["agents", "threads", "channels", "attention"];
        const tIdx = tabs.indexOf(ui.sidebarTab);
        const nextT = key.kind === "right" ? (tIdx + 1) % tabs.length : (tIdx - 1 + tabs.length) % tabs.length;
        ui.sidebarTab = tabs[nextT] ?? "agents";
        ui.sidebarIndex = 0;
        draw();
        return true;
      }
      if (key.kind === "up") {
        ui.sidebarIndex = count > 0 ? Math.max(0, ui.sidebarIndex - 1) : 0;
        draw();
        return true;
      }
      if (key.kind === "down") {
        ui.sidebarIndex = count > 0 ? Math.min(count - 1, ui.sidebarIndex + 1) : 0;
        draw();
        return true;
      }
      if (key.kind === "enter") {
        await activateSidebarSelection();
        draw();
        return true;
      }
      return true;
    }

    if (ui.focus === "viewport") {
      if (key.kind === "up") {
        ui.scrollOffsetFromBottom += 2;
        draw();
      } else if (key.kind === "down") {
        ui.scrollOffsetFromBottom = Math.max(0, ui.scrollOffsetFromBottom - 2);
        draw();
      }
      return true;
    }

    if (key.kind === "newline") {
      ui.composerText = `${ui.composerText.slice(0, ui.composerCursor)}\n${ui.composerText.slice(ui.composerCursor)}`;
      ui.composerCursor += 1;
      draw();
      return true;
    }

    if (key.kind === "paste") {
      ui.composerText = `${ui.composerText.slice(0, ui.composerCursor)}${key.text}${ui.composerText.slice(ui.composerCursor)}`;
      ui.composerCursor += key.text.length;
      draw();
      return true;
    }

    if (key.kind === "enter") {
      return submitComposer();
    }

    if (key.kind === "backspace") {
      if (ui.composerCursor > 0) {
        ui.composerText = `${ui.composerText.slice(0, ui.composerCursor - 1)}${ui.composerText.slice(ui.composerCursor)}`;
        ui.composerCursor -= 1;
        ui.autocompleteIndex = 0;
        draw();
      }
      return true;
    }

    if (key.kind === "delete") {
      if (ui.composerCursor < ui.composerText.length) {
        ui.composerText = `${ui.composerText.slice(0, ui.composerCursor)}${ui.composerText.slice(ui.composerCursor + 1)}`;
        draw();
      }
      return true;
    }

    if (key.kind === "left") {
      ui.composerCursor = Math.max(0, ui.composerCursor - 1);
      draw();
      return true;
    }
    if (key.kind === "right") {
      ui.composerCursor = Math.min(ui.composerText.length, ui.composerCursor + 1);
      draw();
      return true;
    }
    if (key.kind === "home") {
      const prevNl = ui.composerText.lastIndexOf("\n", Math.max(0, ui.composerCursor - 1));
      ui.composerCursor = prevNl === -1 ? 0 : prevNl + 1;
      draw();
      return true;
    }
    if (key.kind === "end" || (key.kind === "ctrl" && key.key === "e")) {
      const nextNl = ui.composerText.indexOf("\n", ui.composerCursor);
      ui.composerCursor = nextNl === -1 ? ui.composerText.length : nextNl;
      draw();
      return true;
    }
    if (key.kind === "ctrl" && key.key === "u") {
      ui.composerText = "";
      ui.composerCursor = 0;
      ui.autocompleteIndex = 0;
      draw();
      return true;
    }
    if (key.kind === "ctrl" && key.key === "w") {
      const before = ui.composerText.slice(0, ui.composerCursor);
      const trimmedBefore = before.replace(/\S+\s*$/u, "");
      ui.composerText = `${trimmedBefore}${ui.composerText.slice(ui.composerCursor)}`;
      ui.composerCursor = trimmedBefore.length;
      draw();
      return true;
    }

    if (key.kind === "up") {
      const suggestions = computeAutocomplete(workspaceSession.state, ui.composerText);
      if (suggestions.length > 0) {
        ui.autocompleteIndex = Math.max(0, ui.autocompleteIndex - 1);
        draw();
        return true;
      }
      if (moveComposerVertical(-1)) {
        draw();
        return true;
      }
      if (history.length > 0) {
        if (historyIndex === -1) historyIndex = history.length - 1;
        else historyIndex = Math.max(0, historyIndex - 1);
        ui.composerText = history[historyIndex] ?? "";
        ui.composerCursor = ui.composerText.length;
        draw();
      }
      return true;
    }

    if (key.kind === "down") {
      const suggestions = computeAutocomplete(workspaceSession.state, ui.composerText);
      if (suggestions.length > 0) {
        ui.autocompleteIndex = Math.min(suggestions.length - 1, ui.autocompleteIndex + 1);
        draw();
        return true;
      }
      if (moveComposerVertical(1)) {
        draw();
        return true;
      }
      if (historyIndex !== -1) {
        historyIndex += 1;
        if (historyIndex >= history.length) {
          historyIndex = -1;
          ui.composerText = "";
        } else {
          ui.composerText = history[historyIndex] ?? "";
        }
        ui.composerCursor = ui.composerText.length;
        draw();
      }
      return true;
    }

    if (key.kind === "char") {
      ui.composerText = `${ui.composerText.slice(0, ui.composerCursor)}${key.value}${ui.composerText.slice(ui.composerCursor)}`;
      ui.composerCursor += key.value.length;
      ui.autocompleteIndex = 0;
      draw();
      return true;
    }

    return true;
  };

  renderer.enter(ui.mouseEnabled);
  if (stdin.isTTY && stdin.setRawMode) {
    stdin.setRawMode(true);
  }

  const unsubscribe = workspaceSession.subscribe(() => {
    draw();
  });

  workspaceSession.startLiveEvents();
  draw();

  try {
    await new Promise<void>((resolve) => {
      let processing = (async () => {
        await workspaceSession.refreshWorkspace();
        const initialAgent = options.initialAgentQuery
          ? matchAgentByQuery(workspaceSession.state.agents, options.initialAgentQuery)
          : workspaceSession.state.agents[0];
        if (initialAgent) {
          ui.selectedAgentId = initialAgent.id;
          await workspaceSession.openAgentConversation(initialAgent.id, null);
        }
        draw();
      })().catch((error) => {
        workspaceSession.setStatusBanner(error instanceof Error ? error.message : String(error));
      });

      const finish = () => {
        if (!running) return;
        running = false;
        stdin.off("data", onData);
        stdout.off("resize", onResize);
        resolve();
      };

      const onResize = () => {
        draw();
      };

      const onData = (chunk: Buffer | string) => {
        const keys = parser.feed(chunk);
        processing = processing.then(async () => {
          for (const key of keys) {
            if (!running) break;
            try {
              const keepGoing = await handleKeyInput(key);
              if (!keepGoing) {
                finish();
                break;
              }
            } catch (error) {
              workspaceSession.setStatusBanner(error instanceof Error ? error.message : String(error));
            }
          }
        });
      };

      stdin.on("data", onData);
      stdout.on("resize", onResize);
      stdin.resume();
    });
  } finally {
    running = false;
    unsubscribe();
    if (stdin.isTTY && stdin.setRawMode) {
      stdin.setRawMode(false);
    }
    stdin.pause();
    renderer.leave();
  }
}
