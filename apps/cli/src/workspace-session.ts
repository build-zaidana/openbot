import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { basename, extname, resolve } from "node:path";
import { isAgentProviderRef, isKnownAgentProvider } from "@openbot/contracts/agent-providers";
import { ATTACHMENT_LIMITS } from "@openbot/contracts/input-limits";
import {
  type AgentApproval,
  type AgentMemory,
  type AgentPromptQuestion,
  type AgentReasoningEffort,
  type AgentRuntimeSnapshot,
  type AgentStatus,
  type AgentTask,
  type AttachmentSummary,
  CHANNEL_CHATS_CAPABILITY,
  type ChannelDraft,
  type ChannelMessage,
  type ChannelSummary,
  type ChannelTask,
  type ClientAgentModelOption,
  type ClientAgentSummary,
  type ConversationMessage,
  type ConversationSnapshot,
  type InstalledSkill,
  isAgentMemory,
  isAgentStatus,
  isClientAgentModelOption,
  isClientAgentSummary,
  isConversationReadState,
  isConversationWithReadState,
  isQueuedMessageReceipt,
  isQueueSnapshot,
  type QueueSnapshot,
  type Routine,
  type RoutineRun,
  type TeamPresenceSnapshot,
  type UpdateAgentInput,
} from "@openbot/contracts/ipc";
import { guardedListDecoder } from "@openbot/contracts/ipc-decoding";
import { isDynamicRecord, isNumber, isString } from "@openbot/contracts/runtime-values";
import { TEAM_API_ROUTES } from "@openbot/contracts/team-api-routes";
import { AGENT_CREATE_OPERATION_CAPABILITY } from "@openbot/contracts/team-protocol/agent-create-operation-v1";
import {
  AGENT_FAST_MODE_CAPABILITY,
  AGENT_FAST_MODE_ROUTES,
} from "@openbot/contracts/team-protocol/agent-fast-mode-v1";
import { AGENT_MEMORIES_CAPABILITY } from "@openbot/contracts/team-protocol/agent-memories-v1";
import {
  AGENT_PENDING_RUNTIME_CAPABILITY,
  AGENT_PENDING_RUNTIME_ROUTES,
  pendingRuntimeUpdateBody,
} from "@openbot/contracts/team-protocol/agent-pending-runtime-v1";
import { AGENT_TASKS_CAPABILITY } from "@openbot/contracts/team-protocol/agent-tasks-v1";
import { AGENT_THREAD_FILES_CAPABILITY } from "@openbot/contracts/team-protocol/agent-thread-files-v1";
import { AGENT_THREAD_READS_CAPABILITY } from "@openbot/contracts/team-protocol/agent-thread-reads-v1";
import {
  CONTEXT_COMPACT_CAPABILITY,
  CONTEXT_COMPACT_ROUTES,
} from "@openbot/contracts/team-protocol/context-compact-v1";
import { TEAM_AGENT_CREATE_MODEL_CAPABILITY } from "@openbot/contracts/team-protocol/current";
import { ROUTINE_PAUSE_REASONS_CAPABILITY } from "@openbot/contracts/team-protocol/routine-pause-reasons-v1";
import { ROUTINE_RUN_PLACE_CAPABILITY } from "@openbot/contracts/team-protocol/routine-run-place-v1";
import { ROUTINES_ONCE_CAPABILITY } from "@openbot/contracts/team-protocol/routines-once-v1";
import {
  decodeThreadMessageSearchResponse,
  THREAD_MESSAGE_SEARCH_CAPABILITY,
  THREAD_MESSAGE_SEARCH_ROUTES,
} from "@openbot/contracts/team-protocol/thread-message-search-v1";
import { runTeamEffect } from "@openbot/team-client";
import { bytesToBase64 } from "@openbot/team-client/base64";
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
  readAgentMemories,
  readAgentTask,
  renameAgentThread,
  respondToApproval,
  sendAgentTaskMessage,
  startAgentTask,
  steerQueuedMessage,
  teamAgentRoutinesApi,
  teamChannelsApi,
  uploadAttachmentDraft,
} from "@openbot/team-client/team-api-requests";
import { Effect } from "effect";
import type { CliRealtimeEvent, ConnectedTeamSession } from "./team-http-client";

const decodeClientAgents = guardedListDecoder(isClientAgentSummary, "agents");
const decodeModelOptions = guardedListDecoder(isClientAgentModelOption, "models");

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".csv": "text/csv",
  ".html": "text/html",
  ".css": "text/css",
  ".js": "text/javascript",
  ".ts": "text/plain",
  ".tsx": "text/plain",
  ".py": "text/x-python",
  ".rs": "text/plain",
  ".go": "text/plain",
  ".sh": "text/x-shellscript",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".xml": "application/xml",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
};

function inferMimeType(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  return MIME_BY_EXTENSION[ext] ?? "application/octet-stream";
}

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

export interface MessageSearchHit {
  agentId: string;
  taskId: string | null;
  messageId: string;
  author: string;
  text: string;
  createdAt: string;
}

export interface MessageSearchResponse {
  results: MessageSearchHit[];
  total: number;
  nextCursor: string | null;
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
  connectionState: "connecting" | "online" | "reconnecting" | "offline";
  reconnectAttempt: number;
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
  stagedFiles: string[];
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
  readonly #routinesApi: ReturnType<typeof teamAgentRoutinesApi>;
  readonly #reconnectBaseMs: number;
  #stream: ReturnType<ConnectedTeamSession["openEventStream"]> | null = null;
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  #everConnected = false;
  #disposed = false;
  #viewGeneration = 0;

  constructor(session: ConnectedTeamSession, options: { reconnectBaseMs?: number | undefined } = {}) {
    this.session = session;
    this.#reconnectBaseMs = options.reconnectBaseMs ?? 600;
    this.#channelsApi = session.hasCapability(CHANNEL_CHATS_CAPABILITY) ? teamChannelsApi(session.teamRequest) : null;
    this.#routinesApi = teamAgentRoutinesApi(
      session.teamRequest,
      () => session.hasCapability(ROUTINE_RUN_PLACE_CAPABILITY),
      () => session.hasCapability(ROUTINES_ONCE_CAPABILITY),
      () => session.hasCapability(ROUTINE_PAUSE_REASONS_CAPABILITY),
    );
    this.state = {
      connectionState: "connecting",
      reconnectAttempt: 0,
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
      stagedFiles: [],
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

  stageFile(filePath: string): string {
    const resolved = resolve(filePath.trim());
    if (!this.state.stagedFiles.includes(resolved)) {
      this.state.stagedFiles = [...this.state.stagedFiles, resolved];
      this.#notify();
    }
    return resolved;
  }

  clearStagedFiles(): void {
    if (this.state.stagedFiles.length === 0) return;
    this.state.stagedFiles = [];
    this.#notify();
  }

  startLiveEvents(): void {
    if (this.#disposed || this.#stream) return;
    if (this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
    this.state.connectionState = this.#everConnected ? "reconnecting" : "connecting";
    this.#notify();

    this.#stream = this.session.openEventStream({
      onOpen: () => {
        const wasReconnect = this.#everConnected && this.state.reconnectAttempt > 0;
        this.#everConnected = true;
        this.state.connectionState = "online";
        this.state.reconnectAttempt = 0;
        this.#notify();
        if (wasReconnect) {
          void this.#resyncAfterReconnect();
        }
      },
      onEvent: (event) => {
        this.#handleRealtimeEvent(event);
      },
      onClose: () => {
        this.#stream = null;
        if (this.#disposed) return;
        this.state.reconnectAttempt += 1;
        this.state.connectionState = "reconnecting";
        this.#notify();
        const expDelay = Math.min(15_000, this.#reconnectBaseMs * 2 ** Math.min(5, this.state.reconnectAttempt - 1));
        const jitter = Math.floor(Math.random() * Math.max(50, Math.floor(expDelay * 0.2)));
        this.#reconnectTimer = setTimeout(() => {
          this.#reconnectTimer = null;
          if (!this.#disposed) {
            this.startLiveEvents();
          }
        }, expDelay + jitter);
      },
      onError: (error) => {
        if (!this.#disposed && this.state.connectionState === "online") {
          this.state.statusBanner = error.message;
          this.#notify();
        }
      },
    });
  }

  async #resyncAfterReconnect(): Promise<void> {
    await this.refreshWorkspace().catch(() => undefined);
    const view = this.state.activeView;
    if (view?.kind === "agent") {
      await this.openAgentConversation(view.agentId, view.taskId).catch(() => undefined);
    } else if (view?.kind === "channel") {
      await this.openChannel(view.channelId).catch(() => undefined);
    }
  }

  dispose(): void {
    this.#disposed = true;
    if (this.#reconnectTimer) clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = null;
    this.#stream?.close();
    this.#stream = null;
    this.#listeners.clear();
  }

  async uploadLocalFiles(filePaths: readonly string[]): Promise<AttachmentSummary[]> {
    const uploaded: AttachmentSummary[] = [];
    for (const rawPath of filePaths) {
      const resolvedPath = resolve(rawPath.trim());
      const info = await stat(resolvedPath);
      if (!info.isFile()) {
        throw new Error(`Attachment path "${rawPath}" is not a regular file.`);
      }
      if (info.size > ATTACHMENT_LIMITS.fileBytes) {
        throw new Error(`Attachment "${basename(resolvedPath)}" exceeds the size limit.`);
      }
      const bytes = await readFile(resolvedPath);
      const summary = await runTeamEffect(
        uploadAttachmentDraft(this.session.teamRequest, {
          name: basename(resolvedPath),
          mimeType: inferMimeType(resolvedPath),
          base64: bytesToBase64(bytes),
        }),
      );
      uploaded.push(summary);
    }
    return uploaded;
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
    options: {
      taskId?: string | null | undefined;
      startNewThread?: boolean | undefined;
      filePaths?: readonly string[] | undefined;
    } = {},
  ): Promise<{ taskId: string | null; attachments: AttachmentSummary[] }> {
    const trimmed = text.trim();
    const filesToUpload = options.filePaths ?? [];
    if (!trimmed && filesToUpload.length === 0) {
      throw new Error("Message text or attachment is required.");
    }
    if ((options.startNewThread || options.taskId) && filesToUpload.length > 0) {
      if (!this.session.hasCapability(AGENT_THREAD_FILES_CAPABILITY)) {
        throw new Error("This server does not support file attachments in side threads.");
      }
    }

    const uploaded = filesToUpload.length > 0 ? await this.uploadLocalFiles(filesToUpload) : [];
    const attachmentDraftIds = uploaded.map((item) => item.id);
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
        ...(uploaded.length > 0 ? { attachments: uploaded } : {}),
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
            ...(attachmentDraftIds.length > 0 ? { attachmentDraftIds } : {}),
            clientMessageId,
          }),
        );
        const existing = this.state.threadsByAgent[agentId] ?? [];
        this.state.threadsByAgent[agentId] = [createdTask, ...existing.filter((item) => item.id !== createdTask.id)];
        this.#notify();
        return { taskId: createdTask.id, attachments: uploaded };
      }

      if (options.taskId) {
        await runTeamEffect(
          sendAgentTaskMessage(this.session.teamRequest, {
            agentId,
            taskId: options.taskId,
            text: trimmed,
            ...(attachmentDraftIds.length > 0 ? { attachmentDraftIds } : {}),
            clientMessageId,
          }),
        );
        if (this.state.activeView?.kind === "agent" && this.state.activeView.taskId === options.taskId) {
          const snapshot = await this.readConversationSnapshot(agentId, options.taskId);
          this.#applyConversationSnapshot(agentId, options.taskId, snapshot);
        }
        return { taskId: options.taskId, attachments: uploaded };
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
          attachmentDraftIds,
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
      return { taskId: null, attachments: uploaded };
    } finally {
      if (this.state.activeView?.kind === "agent" && this.state.activeView.agentId === agentId) {
        this.state.activeView.sending = false;
        this.#notify();
      }
    }
  }

  async sendChannelMessage(channelId: string, text: string, filePaths: readonly string[] = []): Promise<void> {
    if (!this.#channelsApi) throw new Error("This server does not support channels.");
    const trimmed = text.trim();
    if (!trimmed && filePaths.length === 0) throw new Error("Channel message cannot be empty.");
    const uploaded = filePaths.length > 0 ? await this.uploadLocalFiles(filePaths) : [];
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
      attachmentDraftIds: uploaded.map((item) => item.id),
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

  async listModelCatalog(): Promise<{ models: ClientAgentModelOption[]; status: AgentStatus | null }> {
    const [models, status] = await Promise.all([
      this.session.teamRequest("GET", TEAM_API_ROUTES.agents.models, decodeModelOptions),
      this.session
        .teamRequest("GET", TEAM_API_ROUTES.agents.status, (value): AgentStatus | null =>
          isAgentStatus(value) ? value : null,
        )
        .catch(() => null),
    ]);
    return { models, status };
  }

  async updateAgentModel(input: {
    agentId: string;
    provider?: string | undefined;
    model?: string | undefined;
    reasoningEffort?: AgentReasoningEffort | undefined;
    fastMode?: boolean | undefined;
  }): Promise<void> {
    const current = this.state.agents.find((entry) => entry.id === input.agentId);
    if (!current) throw new Error("Agent was not found.");

    const nextProvider = input.provider ?? current.provider;
    if (!isAgentProviderRef(nextProvider) || !isKnownAgentProvider(nextProvider)) {
      throw new Error(`Invalid provider "${nextProvider}".`);
    }
    const nextModel = input.model ?? current.model;
    const nextEffort = input.reasoningEffort ?? current.reasoningEffort;

    const updatePayload: UpdateAgentInput = {
      agentId: input.agentId,
      provider: nextProvider,
      model: nextModel,
      reasoningEffort: nextEffort,
    };

    const pendingBody = this.session.hasCapability(AGENT_PENDING_RUNTIME_CAPABILITY)
      ? pendingRuntimeUpdateBody(updatePayload)
      : null;

    if (pendingBody) {
      await this.session.teamRequest("POST", AGENT_PENDING_RUNTIME_ROUTES.update, () => null, pendingBody);
    } else {
      await this.session.teamRequest("PATCH", TEAM_API_ROUTES.agent.one(input.agentId), () => null, {
        provider: nextProvider,
        model: nextModel,
        reasoningEffort: nextEffort,
      });
    }

    if (input.fastMode !== undefined) {
      if (!this.session.hasCapability(AGENT_FAST_MODE_CAPABILITY)) {
        throw new Error("This server does not support fast mode updates.");
      }
      await this.session.teamRequest("POST", AGENT_FAST_MODE_ROUTES.update, () => null, {
        agentId: input.agentId,
        fastMode: input.fastMode,
      });
    }

    await this.refreshWorkspace();
  }

  async compactContext(agentId: string, taskId: string | null = null): Promise<void> {
    if (!this.session.hasCapability(CONTEXT_COMPACT_CAPABILITY)) {
      throw new Error("This server does not support context compaction.");
    }
    if (taskId !== null) {
      await this.session.teamRequest("POST", CONTEXT_COMPACT_ROUTES.compactTask, () => null, {
        agentId,
        taskId,
      });
    } else {
      await this.session.teamRequest("POST", CONTEXT_COMPACT_ROUTES.compact, () => null, {
        agentId,
      });
    }
    if (
      this.state.activeView?.kind === "agent" &&
      this.state.activeView.agentId === agentId &&
      this.state.activeView.taskId === taskId
    ) {
      await this.openAgentConversation(agentId, taskId);
    }
  }

  async searchMessages(
    query: string,
    options: {
      agentId?: string | null | undefined;
      includeSideThreads?: boolean | undefined;
      limit?: number | undefined;
    } = {},
  ): Promise<MessageSearchResponse> {
    const trimmed = query.trim();
    if (!trimmed) throw new Error("Search query cannot be empty.");
    const limit = options.limit ?? 20;

    if (options.includeSideThreads && this.session.hasCapability(THREAD_MESSAGE_SEARCH_CAPABILITY)) {
      const page = await this.session.teamRequest(
        "POST",
        THREAD_MESSAGE_SEARCH_ROUTES.search,
        decodeThreadMessageSearchResponse,
        {
          query: trimmed,
          agentId: options.agentId ?? null,
          cursor: null,
          limit,
        },
      );
      return {
        results: page.results.map((hit) => ({
          agentId: hit.agentId,
          taskId: hit.taskId ?? null,
          messageId: hit.message.id,
          author: hit.message.author,
          text: hit.message.text,
          createdAt: hit.message.createdAt,
        })),
        total: page.total,
        nextCursor: page.nextCursor,
      };
    }

    const params = new URLSearchParams({ q: trimmed, limit: String(limit) });
    if (options.agentId) params.set("botId", options.agentId);

    return this.session.teamRequest("GET", `${TEAM_API_ROUTES.messages.search}?${params}`, (value) => {
      if (!isDynamicRecord(value) || !Array.isArray(value.results) || !isNumber(value.total)) {
        throw new Error("Invalid search response from server.");
      }
      const results: MessageSearchHit[] = [];
      for (const item of value.results) {
        if (!isDynamicRecord(item) || !isString(item.agentId) || !isDynamicRecord(item.message)) continue;
        const msg = item.message;
        if (!isString(msg.id) || !isString(msg.author) || !isString(msg.text) || !isString(msg.createdAt)) continue;
        results.push({
          agentId: item.agentId,
          taskId: isString(item.taskId) ? item.taskId : null,
          messageId: msg.id,
          author: msg.author,
          text: msg.text,
          createdAt: msg.createdAt,
        });
      }
      return {
        results,
        total: value.total,
        nextCursor: isString(value.nextCursor) ? value.nextCursor : null,
      };
    });
  }

  async listRoutines(agentId: string): Promise<Routine[]> {
    return this.#routinesApi.listRoutines(agentId);
  }

  async testRoutine(agentId: string, routineId: string): Promise<RoutineRun> {
    return this.#routinesApi.testRoutine({ agentId, routineId });
  }

  async deleteRoutine(agentId: string, routineId: string): Promise<void> {
    await this.#routinesApi.deleteRoutine({ agentId, routineId });
  }

  async listMemories(agentId: string): Promise<AgentMemory[]> {
    return Effect.runPromise(
      readAgentMemories(this.session.requestEffect, agentId, this.session.hasCapability(AGENT_MEMORIES_CAPABILITY)),
    );
  }

  async createMemory(agentId: string, text: string): Promise<AgentMemory> {
    return this.session.teamRequest(
      "POST",
      TEAM_API_ROUTES.agent.memories(agentId),
      (value) => {
        if (!isAgentMemory(value)) throw new Error("Invalid agent memory response.");
        return value;
      },
      { text: text.trim() },
    );
  }

  async deleteMemory(agentId: string, memoryId: string): Promise<void> {
    await this.session.teamRequest("DELETE", TEAM_API_ROUTES.agent.memory(agentId, memoryId), () => null);
  }

  async clearMemories(agentId: string): Promise<void> {
    await this.session.teamRequest("DELETE", TEAM_API_ROUTES.agent.memories(agentId), () => null);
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
      const { models, status } = await this.listModelCatalog().catch(() => ({ models: [], status: null }));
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
