import { randomUUID } from "node:crypto";
import { isAgentProviderRef, isKnownAgentProvider } from "@openbot/contracts/agent-providers";
import {
  type AgentApproval,
  type AgentPromptQuestion,
  type AgentRuntimeSnapshot,
  type AgentStatus,
  type AgentTask,
  CHANNEL_CHATS_CAPABILITY,
  type ChannelDraft,
  type ChannelMessage,
  type ChannelSummary,
  type ChannelTask,
  type ClientAgentSummary,
  type ConversationMessage,
  type ConversationSnapshot,
  type InstalledSkill,
  isAgentStatus,
  isClientAgentModelOption,
  isClientAgentSummary,
  isConversationReadState,
  isConversationWithReadState,
  isQueuedMessageReceipt,
  isQueueSnapshot,
  type QueueSnapshot,
  type TeamPresenceSnapshot,
} from "@openbot/contracts/ipc";
import { guardedListDecoder } from "@openbot/contracts/ipc-decoding";
import { isDynamicRecord } from "@openbot/contracts/runtime-values";
import { TEAM_API_ROUTES } from "@openbot/contracts/team-api-routes";
import { AGENT_CREATE_OPERATION_CAPABILITY } from "@openbot/contracts/team-protocol/agent-create-operation-v1";
import { AGENT_TASKS_CAPABILITY } from "@openbot/contracts/team-protocol/agent-tasks-v1";
import { AGENT_THREAD_READS_CAPABILITY } from "@openbot/contracts/team-protocol/agent-thread-reads-v1";
import { TEAM_AGENT_CREATE_MODEL_CAPABILITY } from "@openbot/contracts/team-protocol/current";
import { runTeamEffect } from "@openbot/team-client";
import {
  agentTaskControl,
  cancelQueuedMessage,
  clearAgentContext,
  deleteAgent,
  deleteAgentThread,
  interruptAgentTurn,
  listAgentTasks,
  listInstalledSkills,
  markAgentThreadRead,
  readAgentTask,
  renameAgentThread,
  respondToApproval,
  sendAgentTaskMessage,
  startAgentTask,
  steerQueuedMessage,
  teamChannelsApi,
} from "@openbot/team-client/team-api-requests";
import type { CliRealtimeEvent, ConnectedTeamSession } from "./team-http-client";

const decodeClientAgents = guardedListDecoder(isClientAgentSummary, "agents");
const decodeModelOptions = guardedListDecoder(isClientAgentModelOption, "models");

const VISIBLE_ASSISTANT_ITEMS: ReadonlySet<string | undefined> = new Set([
  undefined,
  "agentMessage",
  "final_answer",
  "agent_attachment",
  "image_generation",
]);

export function isVisibleConversationMessage(message: ConversationMessage): boolean {
  const hasFiles = (message.attachments?.length ?? 0) > 0;
  if (message.author === "user" || message.author === "system") {
    return message.text.trim().length > 0 || hasFiles;
  }
  return VISIBLE_ASSISTANT_ITEMS.has(message.itemType) && (message.text.length > 0 || hasFiles);
}

export interface PendingPromptItem {
  requestId: string | number;
  agentId: string;
  threadId: string;
  turnId: string;
  questions: Array<
    Pick<AgentPromptQuestion, "id" | "header" | "question" | "detail" | "isSecret" | "options" | "multiSelect">
  >;
}

export interface TurnProgressState {
  agentId: string;
  threadId: string;
  turnId: string;
  detail: string;
  activity: string | null;
}

export interface OpenConversationView {
  kind: "agent";
  agentId: string;
  taskId: string | null;
  threadId: string | null;
  activeTurnId: string | null;
  revision: number;
  messages: ConversationMessage[];
  loading: boolean;
  sending: boolean;
  error: string | null;
}

export interface OpenChannelView {
  kind: "channel";
  channelId: string;
  messages: ChannelMessage[];
  tasks: ChannelTask[];
  throughSequence: number;
  loading: boolean;
  sending: boolean;
  error: string | null;
}

export interface CliWorkspaceState {
  connectionState: "connecting" | "online" | "offline";
  serverName: string;
  agents: ClientAgentSummary[];
  unreadByAgent: Record<string, number>;
  threadsByAgent: Record<string, AgentTask[]>;
  activeTurnsByAgent: Record<string, string>;
  progressByAgent: Record<string, TurnProgressState>;
  channels: ChannelSummary[];
  approvals: AgentApproval[];
  prompts: PendingPromptItem[];
  presence: TeamPresenceSnapshot | null;
  activeView: OpenConversationView | OpenChannelView | null;
  statusBanner: string | null;
}

export function matchAgentByQuery(
  agents: readonly ClientAgentSummary[],
  query: string,
): ClientAgentSummary | undefined {
  const trimmed = query.trim();
  const lower = trimmed.toLowerCase();
  return (
    agents.find((agent) => agent.id === trimmed) ??
    agents.find((agent) => agent.name.toLowerCase() === lower) ??
    agents.find((agent) => agent.name.toLowerCase().includes(lower) || agent.id.toLowerCase().startsWith(lower))
  );
}

export function matchChannelByQuery(channels: readonly ChannelSummary[], query: string): ChannelSummary | undefined {
  const trimmed = query.trim().replace(/^#/u, "");
  const lower = trimmed.toLowerCase();
  return (
    channels.find((channel) => channel.id === trimmed) ??
    channels.find((channel) => channel.name.toLowerCase() === lower) ??
    channels.find((channel) => channel.name.toLowerCase().includes(lower) || channel.id.toLowerCase().startsWith(lower))
  );
}

export class CliWorkspaceSession {
  readonly session: ConnectedTeamSession;
  readonly state: CliWorkspaceState;
  readonly #listeners = new Set<() => void>();
  readonly #channelsApi: ReturnType<typeof teamChannelsApi> | null;
  #stream: ReturnType<ConnectedTeamSession["openEventStream"]> | null = null;
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  #disposed = false;
  #viewGeneration = 0;

  constructor(session: ConnectedTeamSession) {
    this.session = session;
    this.#channelsApi = session.hasCapability(CHANNEL_CHATS_CAPABILITY) ? teamChannelsApi(session.teamRequest) : null;
    this.state = {
      connectionState: "connecting",
      serverName: session.identity.serverName,
      agents: [],
      unreadByAgent: {},
      threadsByAgent: {},
      activeTurnsByAgent: {},
      progressByAgent: {},
      channels: [],
      approvals: [],
      prompts: [],
      presence: null,
      activeView: null,
      statusBanner: null,
    };
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  #notify(): void {
    for (const listener of this.#listeners) listener();
  }

  setStatusBanner(message: string | null): void {
    this.state.statusBanner = message;
    this.#notify();
  }

  startLiveEvents(): void {
    if (this.#disposed || this.#stream) return;
    this.state.connectionState = "connecting";
    this.#notify();
    this.#stream = this.session.openEventStream({
      onOpen: () => {
        this.state.connectionState = "online";
        this.#notify();
      },
      onEvent: (event) => {
        this.#handleRealtimeEvent(event);
      },
      onClose: () => {
        this.#stream = null;
        if (this.#disposed) return;
        this.state.connectionState = "offline";
        this.#notify();
        this.#reconnectTimer = setTimeout(() => {
          this.#reconnectTimer = null;
          if (!this.#disposed) {
            this.startLiveEvents();
            void this.refreshWorkspace().catch(() => undefined);
          }
        }, 2_000);
      },
      onError: (error) => {
        this.state.statusBanner = error.message;
        this.#notify();
      },
    });
  }

  dispose(): void {
    this.#disposed = true;
    if (this.#reconnectTimer) clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = null;
    this.#stream?.close();
    this.#stream = null;
    this.#listeners.clear();
  }

  async refreshWorkspace(): Promise<void> {
    const [agents, readsRaw] = await Promise.all([
      this.session.teamRequest("GET", TEAM_API_ROUTES.agents.all, decodeClientAgents),
      this.session.teamRequest("GET", TEAM_API_ROUTES.agents.conversationReads, (value) => value).catch(() => null),
      this.refreshChannels().catch(() => undefined),
    ]);
    this.state.agents = agents;
    const unread: Record<string, number> = {};
    if (isDynamicRecord(readsRaw)) {
      for (const [agentId, entry] of Object.entries(readsRaw)) {
        if (isConversationReadState(entry)) unread[agentId] = entry.unreadCount;
      }
    }
    this.state.unreadByAgent = unread;
    this.#notify();
  }

  async refreshChannels(): Promise<ChannelSummary[]> {
    if (!this.#channelsApi) return [];
    const channels = await this.#channelsApi.listChannels();
    const visible = channels.filter((channel) => !channel.archived);
    this.state.channels = visible;
    this.#notify();
    return visible;
  }

  async loadAgentThreads(agentId: string): Promise<AgentTask[]> {
    if (!this.session.hasCapability(AGENT_TASKS_CAPABILITY)) return [];
    const snapshot = await runTeamEffect(listAgentTasks(this.session.teamRequest, agentId));
    this.state.threadsByAgent[agentId] = snapshot.tasks;
    this.#notify();
    return snapshot.tasks;
  }

  async readConversationSnapshot(agentId: string, taskId: string | null = null): Promise<ConversationSnapshot> {
    if (taskId !== null) {
      return runTeamEffect(readAgentTask(this.session.teamRequest, { agentId, taskId }));
    }
    const route = this.session.hasCapability("conversation-pagination")
      ? `${TEAM_API_ROUTES.agent.conversationPage(agentId)}?limit=80`
      : TEAM_API_ROUTES.agent.conversation(agentId);
    return this.session.teamRequest("GET", route, (value) => {
      if (!isConversationWithReadState(value)) throw new Error("Invalid conversation response.");
      return value;
    });
  }

  async openAgentConversation(agentId: string, taskId: string | null = null): Promise<void> {
    this.#viewGeneration += 1;
    const generation = this.#viewGeneration;
    this.state.activeView = {
      kind: "agent",
      agentId,
      taskId,
      threadId: null,
      activeTurnId: null,
      revision: -1,
      messages: [],
      loading: true,
      sending: false,
      error: null,
    };
    this.#notify();
    void this.loadAgentThreads(agentId).catch(() => undefined);
    try {
      const snapshot = await this.readConversationSnapshot(agentId, taskId);
      if (generation !== this.#viewGeneration) return;
      this.#applyConversationSnapshot(agentId, taskId, snapshot);
      const lastMessageId = snapshot.messages.at(-1)?.id ?? null;
      if (lastMessageId) void this.#markConversationRead(agentId, taskId, lastMessageId);
    } catch (error) {
      if (generation !== this.#viewGeneration) return;
      if (this.state.activeView?.kind === "agent") {
        this.state.activeView.loading = false;
        this.state.activeView.error = error instanceof Error ? error.message : String(error);
        this.#notify();
      }
    }
  }

  async openChannel(channelId: string): Promise<void> {
    if (!this.#channelsApi) throw new Error("This server does not support channels.");
    this.#viewGeneration += 1;
    const generation = this.#viewGeneration;
    this.state.activeView = {
      kind: "channel",
      channelId,
      messages: [],
      tasks: [],
      throughSequence: -1,
      loading: true,
      sending: false,
      error: null,
    };
    this.#notify();
    try {
      const page = await this.#channelsApi.readChannel({ channelId });
      if (generation !== this.#viewGeneration || this.state.activeView?.kind !== "channel") return;
      this.state.activeView.messages = page.messages;
      this.state.activeView.tasks = page.tasks;
      this.state.activeView.throughSequence = page.throughSequence;
      this.state.activeView.loading = false;
      const summary = this.state.channels.find((entry) => entry.id === channelId);
      if (summary) summary.unreadCount = 0;
      this.#notify();
      await this.#channelsApi
        .channelCommand({
          type: "read",
          operationId: randomUUID(),
          channelId,
          throughSequence: page.throughSequence,
        })
        .catch(() => undefined);
    } catch (error) {
      if (generation !== this.#viewGeneration || this.state.activeView?.kind !== "channel") return;
      this.state.activeView.loading = false;
      this.state.activeView.error = error instanceof Error ? error.message : String(error);
      this.#notify();
    }
  }

  async sendAgentMessage(
    agentId: string,
    text: string,
    options: { taskId?: string | null | undefined; startNewThread?: boolean | undefined } = {},
  ): Promise<{ taskId: string | null }> {
    const trimmed = text.trim();
    if (!trimmed) throw new Error("Message text cannot be empty.");
    const clientMessageId = randomUUID();

    if (
      this.state.activeView?.kind === "agent" &&
      this.state.activeView.agentId === agentId &&
      this.state.activeView.taskId === (options.taskId ?? null)
    ) {
      this.state.activeView.sending = true;
      this.state.activeView.error = null;
      this.state.activeView.messages.push({
        id: `pending-${clientMessageId}`,
        author: "user",
        source: "user",
        text: trimmed,
        createdAt: new Date().toISOString(),
        status: "completed",
      });
      this.#notify();
    }

    try {
      if (options.startNewThread) {
        const createdTask = await runTeamEffect(
          startAgentTask(this.session.teamRequest, {
            agentId,
            text: trimmed,
            clientMessageId,
          }),
        );
        const existing = this.state.threadsByAgent[agentId] ?? [];
        this.state.threadsByAgent[agentId] = [createdTask, ...existing.filter((item) => item.id !== createdTask.id)];
        this.#notify();
        return { taskId: createdTask.id };
      }

      if (options.taskId) {
        await runTeamEffect(
          sendAgentTaskMessage(this.session.teamRequest, {
            agentId,
            taskId: options.taskId,
            text: trimmed,
            clientMessageId,
          }),
        );
        if (this.state.activeView?.kind === "agent" && this.state.activeView.taskId === options.taskId) {
          const snapshot = await this.readConversationSnapshot(agentId, options.taskId);
          this.#applyConversationSnapshot(agentId, options.taskId, snapshot);
        }
        return { taskId: options.taskId };
      }

      await this.session.teamRequest(
        "POST",
        TEAM_API_ROUTES.agent.messages(agentId),
        (receipt) => {
          if (!isQueuedMessageReceipt(receipt)) throw new Error("The server returned an invalid message receipt.");
          return receipt;
        },
        {
          text: trimmed,
          attachmentDraftIds: [],
          replyToMessageId: null,
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          clientMessageId,
        },
      );
      if (
        this.state.activeView?.kind === "agent" &&
        this.state.activeView.agentId === agentId &&
        this.state.activeView.taskId === null
      ) {
        const snapshot = await this.readConversationSnapshot(agentId, null);
        this.#applyConversationSnapshot(agentId, null, snapshot);
      }
      return { taskId: null };
    } finally {
      if (this.state.activeView?.kind === "agent" && this.state.activeView.agentId === agentId) {
        this.state.activeView.sending = false;
        this.#notify();
      }
    }
  }

  async sendChannelMessage(channelId: string, text: string): Promise<void> {
    if (!this.#channelsApi) throw new Error("This server does not support channels.");
    const trimmed = text.trim();
    if (!trimmed) throw new Error("Channel message cannot be empty.");
    const channel = this.state.channels.find((entry) => entry.id === channelId);
    const mentionName = /^@(\S+)/u.exec(trimmed)?.[1]?.toLowerCase();
    const mentionedAgent = mentionName
      ? (channel?.members ?? [])
          .map((member) => this.state.agents.find((agent) => agent.id === member.agentId))
          .find((agent) => agent?.name.replaceAll(/\s+/gu, "").toLowerCase() === mentionName)
      : undefined;

    await this.#channelsApi.channelCommand({
      type: "send",
      operationId: randomUUID(),
      channelId,
      text: trimmed,
      recipientAgentId: mentionedAgent?.id ?? null,
      replyToMessageId: null,
      attachmentDraftIds: [],
    });
    if (this.state.activeView?.kind === "channel" && this.state.activeView.channelId === channelId) {
      await this.openChannel(channelId);
    }
  }

  async createChannel(draft: ChannelDraft): Promise<string> {
    if (!this.#channelsApi) throw new Error("This server does not support channels.");
    const channelId = randomUUID();
    const created = await this.#channelsApi.channelCommand({
      type: "save",
      operationId: randomUUID(),
      channelId,
      draft,
    });
    await this.refreshChannels();
    return created.id;
  }

  async createAgent(input: {
    name: string;
    description?: string | undefined;
    provider?: string | undefined;
    model?: string | undefined;
  }): Promise<ClientAgentSummary> {
    let chosenProvider = input.provider?.trim();
    let chosenModel = input.model?.trim();

    if (this.session.hasCapability(TEAM_AGENT_CREATE_MODEL_CAPABILITY) && (!chosenProvider || !chosenModel)) {
      const [models, status] = await Promise.all([
        this.session.teamRequest("GET", TEAM_API_ROUTES.agents.models, decodeModelOptions).catch(() => []),
        this.session
          .teamRequest("GET", TEAM_API_ROUTES.agents.status, (value): AgentStatus | null =>
            isAgentStatus(value) ? value : null,
          )
          .catch(() => null),
      ]);
      const firstReady = models.find((option) =>
        status?.providers?.some((provider) => provider.id === option.provider && provider.state === "available"),
      );
      const fallback = firstReady ?? models[0];
      if (fallback) {
        chosenProvider ??= fallback.provider;
        chosenModel ??= fallback.id;
      }
    }

    const includeModel =
      this.session.hasCapability(TEAM_AGENT_CREATE_MODEL_CAPABILITY) &&
      chosenProvider !== undefined &&
      isAgentProviderRef(chosenProvider) &&
      isKnownAgentProvider(chosenProvider) &&
      Boolean(chosenModel);

    const avatarHues = [0, 30, 55, 100, 150, 185, 215, 245, 280, 320] as const;
    const trimmedName = input.name.trim();
    const trimmedDescription = input.description?.trim() ?? "";

    const created = await this.session.teamRequest(
      "POST",
      TEAM_API_ROUTES.agents.all,
      (value) => {
        if (!isClientAgentSummary(value)) throw new Error("Invalid created agent response.");
        return value;
      },
      {
        name: trimmedName,
        description: trimmedDescription,
        initialMessage: trimmedDescription || `Say hello as ${trimmedName}.`,
        avatarSeed: randomUUID().slice(0, 12),
        avatarHue: avatarHues[Math.floor(Math.random() * avatarHues.length)] ?? null,
        ...(includeModel && chosenProvider && chosenModel ? { provider: chosenProvider, model: chosenModel } : {}),
        ...(this.session.hasCapability(AGENT_CREATE_OPERATION_CAPABILITY) ? { operationId: randomUUID() } : {}),
      },
    );
    await this.refreshWorkspace();
    return created;
  }

  async deleteAgentById(agentId: string): Promise<void> {
    await runTeamEffect(deleteAgent(this.session.teamRequest, agentId));
    await this.refreshWorkspace();
  }

  async clearContext(agentId: string): Promise<void> {
    await runTeamEffect(clearAgentContext(this.session.teamRequest, agentId));
    if (this.state.activeView?.kind === "agent" && this.state.activeView.agentId === agentId) {
      await this.openAgentConversation(agentId, this.state.activeView.taskId);
    }
  }

  async listSkills(agentId: string): Promise<InstalledSkill[]> {
    return runTeamEffect(listInstalledSkills(this.session.teamRequest, agentId));
  }

  async readQueue(agentId: string): Promise<QueueSnapshot> {
    return this.session.teamRequest("GET", TEAM_API_ROUTES.agent.queue(agentId), (value) => {
      if (!isQueueSnapshot(value)) throw new Error("Invalid agent queue snapshot.");
      return value;
    });
  }

  async interruptTurn(agentId: string, explicitTurnId?: string | undefined): Promise<void> {
    const turnId =
      explicitTurnId ??
      this.state.activeTurnsByAgent[agentId] ??
      (this.state.activeView?.kind === "agent" && this.state.activeView.agentId === agentId
        ? this.state.activeView.activeTurnId
        : null);
    if (!turnId) {
      const snapshot = await this.readConversationSnapshot(agentId, null);
      if (!snapshot.activeTurnId) throw new Error("No active turn is running for this agent.");
      await runTeamEffect(interruptAgentTurn(this.session.teamRequest, agentId, snapshot.activeTurnId));
      return;
    }
    await runTeamEffect(interruptAgentTurn(this.session.teamRequest, agentId, turnId));
  }

  async cancelQueueItem(agentId: string, deliveryId: string): Promise<void> {
    await runTeamEffect(cancelQueuedMessage(this.session.teamRequest, { agentId, deliveryId }));
  }

  async steerQueueItem(agentId: string, deliveryId: string, expectedTurnId: string): Promise<void> {
    await runTeamEffect(steerQueuedMessage(this.session.teamRequest, { agentId, deliveryId, expectedTurnId }));
  }

  async controlThread(action: "stop" | "close" | "reopen", agentId: string, taskId: string): Promise<void> {
    await runTeamEffect(agentTaskControl(this.session.teamRequest, action, { agentId, taskId }));
    await this.loadAgentThreads(agentId).catch(() => undefined);
  }

  async renameThread(agentId: string, taskId: string, title: string): Promise<void> {
    await runTeamEffect(renameAgentThread(this.session.teamRequest, { agentId, taskId, title }));
    await this.loadAgentThreads(agentId).catch(() => undefined);
  }

  async deleteThread(agentId: string, taskId: string): Promise<void> {
    await runTeamEffect(deleteAgentThread(this.session.teamRequest, { agentId, taskId }));
    await this.loadAgentThreads(agentId).catch(() => undefined);
  }

  async answerApproval(requestId: string | number, decision: "accept" | "decline"): Promise<void> {
    await runTeamEffect(respondToApproval(this.session.teamRequest, { requestId, decision }));
    this.state.approvals = this.state.approvals.filter((entry) => String(entry.requestId) !== String(requestId));
    this.#notify();
  }

  async answerPrompt(requestId: string | number, answers: Record<string, string[]>): Promise<void> {
    await this.session.teamRequest("POST", TEAM_API_ROUTES.respond.prompt, (value) => value, {
      requestId,
      answers,
    });
    this.state.prompts = this.state.prompts.filter((entry) => String(entry.requestId) !== String(requestId));
    this.#notify();
  }

  #applyConversationSnapshot(agentId: string, taskId: string | null, snapshot: ConversationSnapshot): void {
    const view = this.state.activeView;
    if (view?.kind !== "agent" || view.agentId !== agentId || view.taskId !== taskId) return;
    view.messages = snapshot.messages;
    view.threadId = snapshot.threadId;
    view.activeTurnId = snapshot.activeTurnId;
    view.revision = snapshot.revision;
    view.loading = false;
    view.error = null;
    if (taskId === null) {
      if (snapshot.activeTurnId) this.state.activeTurnsByAgent[agentId] = snapshot.activeTurnId;
      else delete this.state.activeTurnsByAgent[agentId];
    }
    this.#notify();
  }

  async #markConversationRead(agentId: string, taskId: string | null, throughMessageId: string): Promise<void> {
    if (taskId === null) {
      const readState = await this.session
        .teamRequest("POST", TEAM_API_ROUTES.agent.conversationRead(agentId), (value) => value, { throughMessageId })
        .catch(() => null);
      if (isConversationReadState(readState)) {
        this.state.unreadByAgent[agentId] = readState.unreadCount;
        this.#notify();
      }
      return;
    }
    if (this.session.hasCapability(AGENT_THREAD_READS_CAPABILITY)) {
      await runTeamEffect(markAgentThreadRead(this.session.teamRequest, { agentId, taskId, throughMessageId })).catch(
        () => undefined,
      );
    }
  }

  #appendStreamingDelta(
    targetAgentId: string,
    targetTaskId: string | null,
    event: {
      threadId: string;
      turnId: string;
      messageId: string;
      delta: string;
      createdAt: string;
      revision: number;
    },
  ): void {
    const view = this.state.activeView;
    if (view?.kind !== "agent" || view.agentId !== targetAgentId || view.taskId !== targetTaskId || view.loading) {
      return;
    }
    if (view.threadId !== null && view.threadId !== event.threadId) {
      void this.openAgentConversation(targetAgentId, targetTaskId);
      return;
    }
    if (event.revision <= view.revision) return;
    const existing = view.messages.findLast((item) => item.id === event.messageId);
    if (existing) {
      existing.text += event.delta;
      existing.status = "streaming";
    } else {
      view.messages.push({
        id: event.messageId,
        turnId: event.turnId,
        author: "assistant",
        source: "assistant",
        text: event.delta,
        createdAt: event.createdAt,
        status: "streaming",
      });
    }
    view.revision = event.revision;
    view.activeTurnId = event.turnId;
    this.#notify();
  }

  #applyRuntimeSnapshot(snapshot: AgentRuntimeSnapshot): void {
    const activeTurns: Record<string, string> = {};
    for (const active of snapshot.activeTurns) {
      activeTurns[active.agentId] = active.turnId;
    }
    this.state.activeTurnsByAgent = activeTurns;
    this.state.approvals = snapshot.pendingApprovals;
    this.state.prompts = snapshot.pendingPrompts.map((prompt) => ({
      requestId: prompt.requestId,
      agentId: prompt.agentId,
      threadId: prompt.threadId,
      turnId: prompt.turnId,
      questions: prompt.questions,
    }));
    this.#notify();
  }

  #handleRealtimeEvent(event: CliRealtimeEvent): void {
    switch (event.type) {
      case "team-identity":
        this.state.serverName = event.serverName;
        this.#notify();
        return;
      case "team-presence":
        this.state.presence = event.snapshot;
        this.#notify();
        return;
      case "agents-changed":
        this.state.agents = event.agents;
        this.#notify();
        return;
      case "channels-changed":
        void this.refreshChannels().catch(() => undefined);
        if (this.state.activeView?.kind === "channel" && this.state.activeView.channelId === event.channelId) {
          void this.openChannel(event.channelId);
        }
        return;
      case "runtime-snapshot":
        this.#applyRuntimeSnapshot(event.snapshot);
        return;
      case "turn-started":
        this.state.activeTurnsByAgent[event.agentId] = event.turnId;
        if (
          this.state.activeView?.kind === "agent" &&
          this.state.activeView.agentId === event.agentId &&
          this.state.activeView.taskId === null
        ) {
          this.state.activeView.activeTurnId = event.turnId;
        }
        this.#notify();
        return;
      case "turn-progress":
        this.state.progressByAgent[event.agentId] = {
          agentId: event.agentId,
          threadId: event.threadId,
          turnId: event.turnId,
          detail: event.detail,
          activity: event.activity ?? null,
        };
        this.#notify();
        return;
      case "turn-completed":
        delete this.state.activeTurnsByAgent[event.agentId];
        delete this.state.progressByAgent[event.agentId];
        if (this.state.activeView?.kind === "agent" && this.state.activeView.agentId === event.agentId) {
          void this.openAgentConversation(event.agentId, this.state.activeView.taskId);
        } else {
          void this.refreshWorkspace().catch(() => undefined);
        }
        this.#notify();
        return;
      case "thread-turn-completed":
        delete this.state.progressByAgent[event.turn.agentId];
        if (this.state.activeView?.kind === "agent" && this.state.activeView.taskId === event.taskId) {
          void this.openAgentConversation(event.turn.agentId, event.taskId);
        }
        void this.loadAgentThreads(event.turn.agentId).catch(() => undefined);
        return;
      case "conversation-delta":
        this.#appendStreamingDelta(event.agentId, null, event);
        return;
      case "agent-task-conversation-delta":
        this.#appendStreamingDelta(event.agentId, event.taskId, event);
        return;
      case "conversation":
        if (
          this.state.activeView?.kind === "agent" &&
          this.state.activeView.agentId === event.snapshot.agentId &&
          this.state.activeView.taskId === null
        ) {
          this.#applyConversationSnapshot(event.snapshot.agentId, null, event.snapshot);
        }
        return;
      case "conversation-invalidated":
        if (
          this.state.activeView?.kind === "agent" &&
          this.state.activeView.agentId === event.agentId &&
          this.state.activeView.taskId === null
        ) {
          void this.openAgentConversation(event.agentId, null);
        }
        return;
      case "agent-task-conversation":
        if (this.state.activeView?.kind === "agent" && this.state.activeView.taskId === event.taskId) {
          this.#applyConversationSnapshot(event.snapshot.agentId, event.taskId, event.snapshot);
        }
        return;
      case "agent-tasks-changed":
        this.state.threadsByAgent[event.snapshot.agentId] = event.snapshot.tasks;
        this.#notify();
        return;
      case "approval":
        this.state.approvals = [
          ...this.state.approvals.filter((entry) => String(entry.requestId) !== String(event.approval.requestId)),
          event.approval,
        ];
        this.#notify();
        return;
      case "prompt":
        this.state.prompts = [
          ...this.state.prompts.filter((entry) => String(entry.requestId) !== String(event.requestId)),
          {
            requestId: event.requestId,
            agentId: event.agentId,
            threadId: event.threadId,
            turnId: event.turnId,
            questions: event.questions,
          },
        ];
        this.#notify();
        return;
      case "agent-input-resolved":
        if (event.kind === "approval") {
          this.state.approvals = this.state.approvals.filter(
            (entry) => String(entry.requestId) !== String(event.requestId),
          );
        } else {
          this.state.prompts = this.state.prompts.filter(
            (entry) => String(entry.requestId) !== String(event.requestId),
          );
        }
        this.#notify();
        return;
      case "error":
        this.state.statusBanner = event.message;
        this.#notify();
        return;
      default:
        return;
    }
  }
}
