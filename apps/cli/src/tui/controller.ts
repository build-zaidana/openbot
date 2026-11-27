import { colorsEnabled } from "../terminal-safety";
import { type CliWorkspaceSession, matchAgentByQuery, matchChannelByQuery } from "../workspace-session";
import { DifferentialScreenRenderer, type KeyInput, parseKeyInputs } from "./ansi";
import { renderTuiFrame, type SidebarTab, type TuiViewState } from "./render";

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

  const ui: TuiViewState = {
    sidebarOpen: true,
    sidebarTab: "agents",
    focus: "composer",
    sidebarIndex: 0,
    scrollOffsetFromBottom: 0,
    composerText: "",
    composerCursor: 0,
    showHelp: false,
    selectedAgentId: null,
  };

  const history: string[] = [];
  let historyIndex = -1;
  let running = true;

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
    renderer.render(frame.lines, cols, rows, frame.cursor);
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
    ui.focus = "composer";
    draw();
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
      case "main": {
        const agentId =
          (workspaceSession.state.activeView?.kind === "agent"
            ? workspaceSession.state.activeView.agentId
            : ui.selectedAgentId) ?? workspaceSession.state.agents[0]?.id;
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
        const agentId =
          (workspaceSession.state.activeView?.kind === "agent"
            ? workspaceSession.state.activeView.agentId
            : ui.selectedAgentId) ?? workspaceSession.state.agents[0]?.id;
        if (!agentId || sub.toLowerCase() !== "new" || !promptText) {
          workspaceSession.setStatusBanner("Usage: /thread new <initial-message>");
          return true;
        }
        workspaceSession.setStatusBanner("Starting side thread…");
        const started = await workspaceSession.sendAgentMessage(agentId, promptText, { startNewThread: true });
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
          workspaceSession.setStatusBanner("Open an agent conversation first.");
          return true;
        }
        await workspaceSession.clearContext(workspaceSession.state.activeView.agentId);
        workspaceSession.setStatusBanner("Cleared agent conversation context.");
        return true;
      }
      case "approve":
      case "decline": {
        const target = argText
          ? workspaceSession.state.approvals.find((a) => String(a.requestId) === argText)
          : workspaceSession.state.approvals[0];
        if (!target) {
          workspaceSession.setStatusBanner("No matching pending approval.");
          return true;
        }
        const decision = lower === "approve" ? "accept" : "decline";
        await workspaceSession.answerApproval(target.requestId, decision);
        workspaceSession.setStatusBanner(`Approval ${decision}ed.`);
        return true;
      }
      case "answer": {
        const prompt = workspaceSession.state.prompts[0];
        const firstQuestion = prompt?.questions[0];
        if (!prompt || !firstQuestion || !argText) {
          workspaceSession.setStatusBanner("Usage: /answer <response> (when a question prompt is pending)");
          return true;
        }
        await workspaceSession.answerPrompt(prompt.requestId, { [firstQuestion.id]: [argText] });
        workspaceSession.setStatusBanner("Prompt answered.");
        return true;
      }
      default:
        workspaceSession.setStatusBanner(`Unknown command "/${cmd}". Type /help for available commands.`);
        return true;
    }
  };

  const submitComposer = async (): Promise<boolean> => {
    const raw = ui.composerText.trim();
    if (!raw) return true;
    history.push(ui.composerText);
    historyIndex = -1;
    ui.composerText = "";
    ui.composerCursor = 0;
    ui.scrollOffsetFromBottom = 0;
    draw();

    try {
      if (raw.startsWith("/")) {
        return await executeSlashCommand(raw);
      }
      ui.showHelp = false;
      workspaceSession.setStatusBanner(null);
      const active = workspaceSession.state.activeView;
      if (active?.kind === "agent") {
        await workspaceSession.sendAgentMessage(active.agentId, raw, { taskId: active.taskId });
      } else if (active?.kind === "channel") {
        await workspaceSession.sendChannelMessage(active.channelId, raw);
      } else {
        const fallbackAgent = workspaceSession.state.agents[0];
        if (!fallbackAgent) {
          workspaceSession.setStatusBanner("No agent exists yet. Create one with `/new <name>`.");
          return true;
        }
        ui.selectedAgentId = fallbackAgent.id;
        await workspaceSession.openAgentConversation(fallbackAgent.id, null);
        await workspaceSession.sendAgentMessage(fallbackAgent.id, raw);
      }
    } catch (error) {
      workspaceSession.setStatusBanner(error instanceof Error ? error.message : String(error));
    }
    return true;
  };

  const switchSidebarTab = (tab: SidebarTab) => {
    ui.sidebarTab = tab;
    ui.sidebarIndex = 0;
    if (tab === "threads") {
      const agentId = ui.selectedAgentId ?? workspaceSession.state.agents[0]?.id;
      if (agentId) void workspaceSession.loadAgentThreads(agentId).catch(() => undefined);
    }
    draw();
  };

  const handleKey = async (key: KeyInput): Promise<boolean> => {
    if (key.kind === "ctrl") {
      if (key.key === "c" || key.key === "q") return false;
      if (key.key === "b") {
        ui.sidebarOpen = !ui.sidebarOpen;
        if (!ui.sidebarOpen && ui.focus === "sidebar") ui.focus = "composer";
        draw();
        return true;
      }
      if (key.key === "x") {
        if (workspaceSession.state.activeView?.kind === "agent") {
          await workspaceSession
            .interruptTurn(workspaceSession.state.activeView.agentId)
            .then(() => workspaceSession.setStatusBanner("Interrupted active turn."))
            .catch((err: unknown) =>
              workspaceSession.setStatusBanner(err instanceof Error ? err.message : String(err)),
            );
        }
        return true;
      }
      if (key.key === "y" && workspaceSession.state.approvals[0]) {
        await workspaceSession
          .answerApproval(workspaceSession.state.approvals[0].requestId, "accept")
          .then(() => workspaceSession.setStatusBanner("Approval accepted."))
          .catch((err: unknown) => workspaceSession.setStatusBanner(err instanceof Error ? err.message : String(err)));
        return true;
      }
      if (key.key === "n" && workspaceSession.state.approvals[0]) {
        await workspaceSession
          .answerApproval(workspaceSession.state.approvals[0].requestId, "decline")
          .then(() => workspaceSession.setStatusBanner("Approval declined."))
          .catch((err: unknown) => workspaceSession.setStatusBanner(err instanceof Error ? err.message : String(err)));
        return true;
      }
      if (key.key === "u" && ui.focus === "composer") {
        ui.composerText = ui.composerText.slice(ui.composerCursor);
        ui.composerCursor = 0;
        draw();
        return true;
      }
      if (key.key === "w" && ui.focus === "composer") {
        const left = ui.composerText.slice(0, ui.composerCursor);
        const trimmedLeft = left.replace(/\S+\s*$/u, "");
        ui.composerText = `${trimmedLeft}${ui.composerText.slice(ui.composerCursor)}`;
        ui.composerCursor = trimmedLeft.length;
        draw();
        return true;
      }
      if (key.key === "a" && ui.focus === "composer") {
        ui.composerCursor = 0;
        draw();
        return true;
      }
      if (key.key === "e" && ui.focus === "composer") {
        ui.composerCursor = ui.composerText.length;
        draw();
        return true;
      }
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

    if (key.kind === "tab" || key.kind === "shift-tab") {
      const order: Array<TuiViewState["focus"]> = ui.sidebarOpen
        ? ["composer", "sidebar", "viewport"]
        : ["composer", "viewport"];
      const currentIdx = Math.max(0, order.indexOf(ui.focus));
      const delta = key.kind === "tab" ? 1 : -1;
      const nextFocus = order[(currentIdx + delta + order.length) % order.length];
      if (nextFocus) ui.focus = nextFocus;
      draw();
      return true;
    }

    if (ui.focus === "sidebar") {
      if (key.kind === "char") {
        if (key.value === "1") {
          switchSidebarTab("agents");
          return true;
        }
        if (key.value === "2") {
          switchSidebarTab("threads");
          return true;
        }
        if (key.value === "3") {
          switchSidebarTab("channels");
          return true;
        }
        if (key.value === "4") {
          switchSidebarTab("attention");
          return true;
        }
      }
      if (key.kind === "up") {
        ui.sidebarIndex = Math.max(0, ui.sidebarIndex - 1);
        draw();
        return true;
      }
      if (key.kind === "down") {
        const count = sidebarItemCount();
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
      if (key.kind === "up") ui.scrollOffsetFromBottom += 2;
      else if (key.kind === "down") ui.scrollOffsetFromBottom = Math.max(0, ui.scrollOffsetFromBottom - 2);
      else if (key.kind === "home") ui.scrollOffsetFromBottom = 999_999;
      else if (key.kind === "end") ui.scrollOffsetFromBottom = 0;
      else if (key.kind === "enter") ui.focus = "composer";
      draw();
      return true;
    }

    if (key.kind === "enter") {
      const keepGoing = await submitComposer();
      draw();
      return keepGoing;
    }
    if (key.kind === "backspace") {
      if (ui.composerCursor > 0) {
        const before = [...ui.composerText.slice(0, ui.composerCursor)];
        before.pop();
        const joined = before.join("");
        ui.composerText = `${joined}${ui.composerText.slice(ui.composerCursor)}`;
        ui.composerCursor = joined.length;
        draw();
      }
      return true;
    }
    if (key.kind === "delete") {
      if (ui.composerCursor < ui.composerText.length) {
        const after = [...ui.composerText.slice(ui.composerCursor)];
        after.shift();
        ui.composerText = `${ui.composerText.slice(0, ui.composerCursor)}${after.join("")}`;
        draw();
      }
      return true;
    }
    if (key.kind === "left") {
      if (ui.composerCursor > 0) {
        const before = [...ui.composerText.slice(0, ui.composerCursor)];
        const popped = before.pop();
        ui.composerCursor -= popped?.length ?? 1;
        draw();
      }
      return true;
    }
    if (key.kind === "right") {
      if (ui.composerCursor < ui.composerText.length) {
        const after = [...ui.composerText.slice(ui.composerCursor)];
        const first = after[0];
        ui.composerCursor += first?.length ?? 1;
        draw();
      }
      return true;
    }
    if (key.kind === "home") {
      ui.composerCursor = 0;
      draw();
      return true;
    }
    if (key.kind === "end") {
      ui.composerCursor = ui.composerText.length;
      draw();
      return true;
    }
    if (key.kind === "up") {
      if (history.length > 0) {
        const nextIdx = historyIndex === -1 ? history.length - 1 : Math.max(0, historyIndex - 1);
        const recalled = history[nextIdx];
        if (recalled !== undefined) {
          historyIndex = nextIdx;
          ui.composerText = recalled;
          ui.composerCursor = recalled.length;
          draw();
        }
      }
      return true;
    }
    if (key.kind === "down") {
      if (historyIndex !== -1) {
        if (historyIndex >= history.length - 1) {
          historyIndex = -1;
          ui.composerText = "";
          ui.composerCursor = 0;
        } else {
          historyIndex += 1;
          const recalled = history[historyIndex] ?? "";
          ui.composerText = recalled;
          ui.composerCursor = recalled.length;
        }
        draw();
      }
      return true;
    }
    if (key.kind === "char") {
      ui.composerText = `${ui.composerText.slice(0, ui.composerCursor)}${key.value}${ui.composerText.slice(ui.composerCursor)}`;
      ui.composerCursor += key.value.length;
      draw();
      return true;
    }

    return true;
  };

  workspaceSession.startLiveEvents();
  await workspaceSession.refreshWorkspace();

  const initialAgent = options.initialAgentQuery
    ? matchAgentByQuery(workspaceSession.state.agents, options.initialAgentQuery)
    : workspaceSession.state.agents[0];
  if (initialAgent) {
    ui.selectedAgentId = initialAgent.id;
    await workspaceSession.openAgentConversation(initialAgent.id, null);
  }

  const unsubscribe = workspaceSession.subscribe(() => {
    draw();
  });

  const wasRaw = Boolean(stdin.isTTY && stdin.isRaw);
  if (stdin.isTTY && typeof stdin.setRawMode === "function") {
    stdin.setRawMode(true);
  }
  stdin.resume();
  renderer.enter();
  draw();

  await new Promise<void>((resolveExit) => {
    let queue = Promise.resolve();
    const stop = () => {
      if (!running) return;
      running = false;
      stdin.off("data", onData);
      stdout.off("resize", onResize);
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      unsubscribe();
      renderer.leave();
      if (stdin.isTTY && typeof stdin.setRawMode === "function") {
        stdin.setRawMode(wasRaw);
      }
      stdin.pause();
      resolveExit();
    };

    const onResize = () => {
      draw();
    };

    const onData = (chunk: Buffer | string) => {
      const keys = parseKeyInputs(chunk);
      queue = queue.then(async () => {
        for (const key of keys) {
          if (!running) break;
          const keepGoing = await handleKey(key);
          if (!keepGoing) {
            stop();
            break;
          }
        }
      });
    };

    stdin.on("data", onData);
    stdout.on("resize", onResize);
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  });
}
