import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import type {
  AgentApproval,
  AgentEvent,
  AgentModelOption,
  AgentPromptQuestion,
  AgentRuntimeSnapshot,
  AgentStatus,
  AgentSummary,
  AgentTask,
  ConversationMessage,
  ConversationSnapshot,
  QueueSnapshot,
} from "@openbot/contracts/ipc";
import { sourceText } from "@openbot/i18n/source";
import { createOpenBotLogger } from "@openbot/logging";
import { plugin } from "bun";
import { Effect } from "effect";
import { z } from "zod";
import { AgentLifecycleFailed } from "../src/backend/agent-service";
import { ChannelImages } from "../src/backend/channel-images";
import { ChannelService } from "../src/backend/channel-service";
import { runCauseEffect } from "../src/backend/effect-boundary";
import { MailboxStore } from "../src/backend/mailbox-store";
import { OpenBotDatabase } from "../src/backend/openbot-database";
import { SidebarLayoutStore } from "../src/backend/sidebar-layout-store";
import type {
  TeamApiAgents,
  TeamApiAgentTasks,
  TeamApiBrowser,
  TeamApiHiddenAgents,
} from "../src/main/team-api/dependencies";

const NAME = "cli-client-e2e";
const ROOT = resolve(import.meta.dirname, "..");
const OUT = join(ROOT, ".openbot-build", NAME);
const HOST_VERSION = "0.80.0";
const OWNER = { username: "owner-cli", password: "owner-secret-password-98765" };
const MEMBER = { username: "member-cli", password: "member-secret-password-54321" };
const STEP_DEADLINE_MS = 30_000;
const ESC = "\u001b";
const BEL = "\u0007";
const logger = createOpenBotLogger(NAME);

plugin({
  name: "cli-client-e2e-electron-boundary",
  setup(build) {
    class Inert {}
    build.module("electron", () => ({
      loader: "object",
      exports: {
        app: { getPath: () => tmpdir(), getVersion: () => HOST_VERSION, isPackaged: false, on: () => undefined },
        BrowserWindow: Object.assign(class extends Inert {}, { getAllWindows: () => [] }),
        MessageChannelMain: class extends Inert {},
        Notification: Object.assign(class extends Inert {}, { isSupported: () => false }),
        clipboard: {},
        dialog: {},
        ipcMain: { handle: () => undefined, removeHandler: () => undefined, on: () => undefined },
        nativeImage: {},
        net: {},
        powerMonitor: { on: () => undefined },
        safeStorage: { isEncryptionAvailable: () => false },
        screen: {},
        session: {},
        shell: { openExternal: async () => undefined },
        systemPreferences: {},
        webContents: { getAllWebContents: () => [] },
      },
    }));
  },
});

const { TeamApiServer } = await import("../src/main/team-api-server");
const { AGENT_ACCESS_FILE, AgentAccessStore } = await import("../src/main/agent-access-store");
const { TeamStore } = await import("../src/main/team-store");
const { runCli, stripAnsi } = await import("../apps/cli/src/index");

class TestInputStream extends PassThrough {
  isTTY = false;
  isRaw = false;
  rawModeCalls = 0;

  setRawMode(mode: boolean): this {
    this.rawModeCalls += 1;
    this.isRaw = mode;
    return this;
  }
}

class TestOutputStream extends PassThrough {
  isTTY = false;
  columns = 110;
  rows = 32;
}

interface StepRecord {
  name: string;
  passed: boolean;
  detail?: unknown;
  error?: string;
}

const report: { passed: boolean; steps: StepRecord[] } = {
  passed: false,
  steps: [],
};

async function runStep<T>(name: string, fn: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const value = await Promise.race([
      fn(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Step "${name}" timed out after ${STEP_DEADLINE_MS} ms.`)),
          STEP_DEADLINE_MS,
        );
      }),
    ]);
    report.steps.push({ name, passed: true, detail: value });
    logger.info(`PASS  ${name}`);
    return value;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    report.steps.push({ name, passed: false, error: message });
    logger.error(`FAIL  ${name}: ${message}`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

interface CapturedCliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

async function execCli(
  args: readonly string[],
  homeDirectory: string,
  pipedInput?: string,
): Promise<CapturedCliResult> {
  const stdin = new TestInputStream();
  if (pipedInput !== undefined) {
    stdin.write(pipedInput);
  }
  stdin.end();

  let stdout = "";
  let stderr = "";
  const stdoutStream = new TestOutputStream();
  stdoutStream.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });

  const stderrStream = new TestOutputStream();
  stderrStream.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });

  const exitCode = await runCli(args, {
    homeDirectory,
    io: {
      stdin,
      stdout: stdoutStream,
      stderr: stderrStream,
    },
  });

  return { exitCode, stdout, stderr };
}

function unusedSync(name: string): () => never {
  return () => {
    throw new Error(`Unused call in CLI E2E: ${name}`);
  };
}

const unusedEffect = () => Effect.die(new Error("Unused Effect call in CLI E2E."));

const teamBrowser: TeamApiBrowser = {
  listTabs: () => [],
  getControlState: () => ({ sessions: [] }),
  open: unusedEffect,
  activate: unusedEffect,
  navigate: unusedEffect,
  reload: unusedEffect,
  stop: unusedEffect,
  answerPermission: unusedEffect,
  takeUserControl: unusedEffect,
  startTeach: unusedEffect,
  stopTeach: () => [],
  releaseUserControl: () => {},
  releaseUserControlHeldBy: () => {},
  releaseUserControlRefused: () => {},
  close: unusedEffect,
  capturePreview: unusedEffect,
  setVisible: unusedEffect,
  getDisplayState: () => ({ tabs: [], activeTabId: null }),
  loadUrl: unusedEffect,
  isPrivate: () => false,
  startView: unusedEffect,
  dispatchViewInput: unusedEffect,
  copyViewSelection: unusedEffect,
  answerViewDialog: unusedEffect,
  importSignIn: unusedEffect,
  answerHttpSignIn: unusedEffect,
};

mkdirSync(OUT, { recursive: true });
const workRoot = await mkdtemp(join(tmpdir(), "openbot-cli-e2e-"));
const userData = join(workRoot, "user-data");
const hostHome = join(workRoot, "host-home");
const ownerCliHome = join(workRoot, "owner-cli-home");
const memberCliHome = join(workRoot, "member-cli-home");

const database = new OpenBotDatabase(userData);
const sharedRoot = join(hostHome, "OpenBot", "Shared");
const mailbox = new MailboxStore(userData, sharedRoot, database);
const sidebar = new SidebarLayoutStore(join(userData, "sidebar-layout.json"));
const team = new TeamStore(join(userData, "openbot-team-server-v2.json"));
const access = new AgentAccessStore(join(userData, AGENT_ACCESS_FILE));

await runCauseEffect(database.initialize());
await runCauseEffect(sidebar.initialize());
await runCauseEffect(mailbox.initialize());
await runCauseEffect(team.initialize());
await runCauseEffect(access.load());
await runCauseEffect(team.configure("OpenBot E2E Host", OWNER.username, OWNER.password));

const turnEvents = new EventEmitter();
const agentsById = new Map<string, AgentSummary>();
const conversationsByAgent = new Map<string, ConversationMessage[]>();
const revisionsByAgent = new Map<string, number>();
const threadsByAgent = new Map<string, AgentTask[]>();
const threadMessages = new Map<string, ConversationMessage[]>();
const pendingApprovals = new Map<string, AgentApproval>();
const acceptedApprovals: Array<{ requestId: string | number; decision: "accept" | "decline" }> = [];
const pendingQuestions = new Map<
  string,
  {
    requestId: string | number;
    agentId: string;
    threadId: string;
    turnId: string;
    questions: AgentPromptQuestion[];
  }
>();
const answeredPrompts: Array<{ requestId: string | number; answers: Record<string, string[]> }> = [];

function emitAgentEvent(event: AgentEvent): void {
  turnEvents.emit("event", event);
}

function makeAgentSummary(input: {
  id?: string;
  name: string;
  description?: string;
  provider?: AgentSummary["provider"];
  model?: string;
}): AgentSummary {
  const id = input.id ?? `agent-${randomUUID().slice(0, 8)}`;
  return {
    id,
    name: input.name,
    title: "",
    description: input.description ?? "",
    notifications: true,
    provider: input.provider ?? "codex",
    model: input.model ?? "gpt-5.4",
    reasoningEffort: "medium",
    threadId: `thread-${id}`,
    workspacePath: join(workRoot, "workspaces", id),
    preview: "",
    updatedAt: new Date().toISOString(),
    avatarSeed: id,
    avatarHue: 215,
    avatarUrl: null,
  };
}

const seededAgent = makeAgentSummary({
  id: "agent-atlas",
  name: "Atlas",
  description: "Primary CLI verification agent",
});
agentsById.set(seededAgent.id, seededAgent);

const E2E_MODELS: AgentModelOption[] = [
  {
    provider: "codex",
    id: "gpt-5.4",
    name: "GPT 5.4",
    description: "Default verification model",
    defaultReasoningEffort: "medium",
    supportedReasoningEfforts: ["low", "medium", "high"],
  },
];

const E2E_STATUS: AgentStatus = {
  phase: "ready",
  cliVersion: "1.0.0",
  auth: { kind: "unknown" },
  capabilities: { chat: "ready", browser: "unavailable", computerUse: "unavailable" },
  message: null,
  fullAccess: true,
  providers: [{ id: "codex", state: "available", version: "1.0.0", message: null }],
};

const channelImages = new ChannelImages(join(userData, "channel-images"));
const channelService = new ChannelService(database, mailbox, channelImages, {
  agents: () => [...agentsById.values()],
  generate: () => Effect.succeed(JSON.stringify({ idle: true })),
  schedule: () => undefined,
  interrupt: () => Effect.void,
  busy: () => false,
  changed: (channelId, revision) => {
    emitAgentEvent({ type: "channels-changed", channelId, revision });
  },
  error: () => undefined,
});

function getAgentConversation(agentId: string): ConversationSnapshot {
  return {
    agentId,
    threadId: `thread-${agentId}`,
    activeTurnId: null,
    revision: revisionsByAgent.get(agentId) ?? 0,
    messages: conversationsByAgent.get(agentId) ?? [],
  };
}

const instrumentedAgents: TeamApiAgents = {
  preferredProvider: () => "codex",
  newAgentProvider: () => "codex",
  getStatus: () => E2E_STATUS,
  getRuntimeSnapshot(): AgentRuntimeSnapshot {
    return {
      agents: [...agentsById.values()],
      activeTurns: [],
      work: [],
      latestMessages: [],
      attentionComplete: true,
      pendingApprovals: [...pendingApprovals.values()].map((approval) => ({ ...approval, truncated: false })),
      pendingPrompts: [...pendingQuestions.values()],
      pendingBrowserTakeovers: [],
      failedTurns: [],
      usageLimits: [],
      usageLimitedModels: [],
      failedModels: [],
    };
  },
  getUsage: () => Effect.succeed({ limits: [] }),
  getAnalytics: unusedSync("getAnalytics"),
  getHostAnalytics: unusedSync("getHostAnalytics"),
  listModels: () => E2E_MODELS,
  listAgents: () => [...agentsById.values()],
  sidebarChatIds: () => new Set([...agentsById.keys(), ...channelService.store.ids()]),
  listConversationReads: () => ({}),
  generateProfile: unusedSync("generateProfile"),
  askSideQuestion: () => Effect.succeed("Side answer"),
  saveSkillSuggestion: () => Effect.succeed({ saved: false }),
  withdrawFeedback: () => Effect.succeed({ status: "notYours" }),
  saveProfile: unusedSync("saveProfile"),
  createAgent(input) {
    const created = makeAgentSummary({
      name: input.name,
      description: input.description,
      provider: input.provider === "claude" ? "claude" : "codex",
      model: input.model ?? "gpt-5.4",
    });
    agentsById.set(created.id, created);
    emitAgentEvent({ type: "agents-changed", agents: [...agentsById.values()] });
    return Effect.succeed(created);
  },
  committedAgentDuplication: () => null,
  duplicateAgent: unusedSync("duplicateAgent"),
  commitAgentDuplication: unusedSync("commitAgentDuplication"),
  updateAgent(input) {
    const existing = agentsById.get(input.agentId);
    if (!existing) {
      return Effect.fail(
        new AgentLifecycleFailed({
          operation: "updateAgent",
          cause: new Error(sourceText("error.team.agentNotFound")),
        }),
      );
    }
    const updated: AgentSummary = {
      ...existing,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
    };
    agentsById.set(updated.id, updated);
    emitAgentEvent({ type: "agents-changed", agents: [...agentsById.values()] });
    return Effect.succeed(updated);
  },
  deleteAgent(agentId) {
    agentsById.delete(agentId);
    emitAgentEvent({ type: "agents-changed", agents: [...agentsById.values()] });
    return Effect.void;
  },
  getMemorySelection: unusedSync("getMemorySelection"),
  setMemoryInclusion: unusedSync("setMemoryInclusion"),
  listMemories: () => [],
  createMemory: unusedSync("createMemory"),
  updateMemory: unusedSync("updateMemory"),
  deleteMemory: unusedSync("deleteMemory"),
  clearMemories: () => {},
  listRoutines: () => [],
  createRoutine: unusedSync("createRoutine"),
  updateRoutine: unusedSync("updateRoutine"),
  deleteRoutine: () => Effect.void,
  testRoutine: unusedSync("testRoutine"),
  listRoutineRuns: () => [],
  listChannelMemories: () => [],
  createChannelMemory: unusedSync("createChannelMemory"),
  updateChannelMemory: unusedSync("updateChannelMemory"),
  deleteChannelMemory: () => {},
  clearChannelMemories: () => {},
  listChannelRoutines: () => [],
  createChannelRoutine: unusedSync("createChannelRoutine"),
  updateChannelRoutine: unusedSync("updateChannelRoutine"),
  deleteChannelRoutine: () => {},
  testChannelRoutine: unusedSync("testChannelRoutine"),
  listChannelRoutineRuns: () => [],
  setAvatar: unusedSync("setAvatar"),
  resolveAvatar: () => null,
  readConversation: (agentId) => Effect.succeed(getAgentConversation(agentId)),
  readConversationFor(agentId: string) {
    const snap = getAgentConversation(agentId);
    return Effect.succeed({
      ...snap,
      readState: {
        unreadCount: 0,
        firstUnreadMessageId: null,
        throughMessageId: snap.messages.at(-1)?.id ?? null,
      },
    });
  },
  readConversationPageFor(agentId: string) {
    const snap = getAgentConversation(agentId);
    return Effect.succeed({
      ...snap,
      references: {},
      pageInfo: { hasOlder: false, olderCursor: null },
      readState: {
        unreadCount: 0,
        firstUnreadMessageId: null,
        throughMessageId: snap.messages.at(-1)?.id ?? null,
      },
    });
  },
  searchConversationMessages: () => ({ results: [], total: 0, nextCursor: null }),
  searchConversationFiles: () => ({ results: [], total: 0, nextCursor: null }),
  markConversationRead: (_agentId, _memberId, throughMessageId) =>
    Effect.succeed({ unreadCount: 0, firstUnreadMessageId: null, throughMessageId }),
  markConversationUnread: (_agentId, _memberId, fromMessageId) =>
    Effect.succeed({ unreadCount: 1, firstUnreadMessageId: fromMessageId ?? null, throughMessageId: null }),
  prepareImportedAttachments: () => Effect.succeed([]),
  discardDraftAttachment: () => Effect.void,
  resolveSharedFile: unusedSync("resolveSharedFile"),
  resolveWorkspaceFile: unusedSync("resolveWorkspaceFile"),
  resolveLocalWorkspaceFile: unusedSync("resolveLocalWorkspaceFile"),
  listWorkspaceDirectory: unusedSync("listWorkspaceDirectory"),
  sendMessage(input) {
    const existing = conversationsByAgent.get(input.agentId) ?? [];
    const userMsg: ConversationMessage = {
      id: `msg-user-${existing.length + 1}`,
      author: "user",
      source: "user",
      text: input.text,
      createdAt: new Date().toISOString(),
      status: "completed",
    };
    existing.push(userMsg);
    const rev1 = (revisionsByAgent.get(input.agentId) ?? 0) + 1;
    revisionsByAgent.set(input.agentId, rev1);
    conversationsByAgent.set(input.agentId, existing);

    const turnId = `turn-${rev1}`;
    const replyId = `msg-assistant-${rev1}`;
    const threadId = `thread-${input.agentId}`;
    const includesEscapeAttack = input.text.includes("inject-escape");
    const chunks = includesEscapeAttack
      ? [`Safe prefix ${ESC}]52;c;ZXZpbA==${BEL}`, ` and ${ESC}[2Jcleaned suffix.`]
      : [`Ack: ${input.text.slice(0, 40)}`, " — completed."];

    setTimeout(() => {
      emitAgentEvent({ type: "turn-started", agentId: input.agentId, threadId, turnId, origin: "user" });
      emitAgentEvent({
        type: "turn-progress",
        agentId: input.agentId,
        threadId,
        turnId,
        detail: "Running verification step",
        activity: "running",
      });
      let assembled = "";
      chunks.forEach((delta, idx) => {
        assembled += delta;
        const nextRev = (revisionsByAgent.get(input.agentId) ?? 0) + 1;
        revisionsByAgent.set(input.agentId, nextRev);
        emitAgentEvent({
          type: "conversation-delta",
          agentId: input.agentId,
          threadId,
          turnId,
          messageId: replyId,
          delta,
          createdAt: new Date().toISOString(),
          revision: nextRev,
        });
        if (idx === chunks.length - 1) {
          existing.push({
            id: replyId,
            turnId,
            author: "assistant",
            source: "assistant",
            text: assembled,
            createdAt: new Date().toISOString(),
            status: "completed",
          });
          emitAgentEvent({
            type: "turn-completed",
            agentId: input.agentId,
            threadId,
            turnId,
            status: "completed",
            origin: "user",
          });
        }
      });
    }, 30);

    return Effect.succeed({
      messageId: userMsg.id,
      deliveries: [{ id: `del-${rev1}`, recipientAgentId: input.agentId, status: "running", position: null }],
    });
  },
  listQueue(agentId: string): QueueSnapshot {
    return { agentId, deliveries: [], hold: null };
  },
  listActiveQueues: () => [],
  acknowledgeFailedTurn: () => {},
  setMessageReaction: () => Effect.succeed(undefined),
  deleteConversationMessage: () => Effect.void,
  listPinnedMessages: (agentId) => ({ agentId, pins: [] }),
  setMessagePinned: (input) => Effect.succeed({ agentId: input.agentId, pins: [] }),
  cancelQueuedMessage: () => Effect.void,
  listWaits: (agentId) => ({ agentId, waits: [] }),
  cancelWait: () => {},
  steerQueuedMessage: () => Effect.void,
  updateQueuedMessage: () => Effect.void,
  editQueuedMessage: (agentId) => Effect.succeed({ agentId, deliveries: [], hold: null }),
  reorderQueue: () => Effect.void,
  interrupt: () => Effect.void,
  clearAgentContext(agentId: string) {
    conversationsByAgent.set(agentId, []);
    revisionsByAgent.set(agentId, (revisionsByAgent.get(agentId) ?? 0) + 1);
    emitAgentEvent({ type: "conversation-invalidated", agentId, revision: revisionsByAgent.get(agentId) ?? 1 });
    return Effect.void;
  },
  deleteAgentHistory: () => Effect.succeed(undefined),
  clearChannelContext: () => Effect.void,
  compactChannelContext: () => Effect.void,
  channelCompactAvailable: () => false,
  deleteChannelHistory: () => Effect.void,
  compactAgentContext: () => Effect.void,
  compactTaskContext: () => Effect.void,
  agentIdForRequest: (requestId) => pendingApprovals.get(String(requestId))?.agentId,
  pendingApproval: (requestId) => pendingApprovals.get(String(requestId)),
  pendingMediaApproval: () => undefined,
  pendingCreditsHold: () => undefined,
  pendingPrompts: () => [...pendingQuestions.values()],
  respondToPrompt(input) {
    const key = String(input.requestId);
    const found = pendingQuestions.get(key);
    pendingQuestions.delete(key);
    answeredPrompts.push(input);
    if (found) {
      emitAgentEvent({
        type: "agent-input-resolved",
        kind: "prompt",
        requestId: input.requestId,
        agentId: found.agentId,
      });
    }
    return Effect.void;
  },
  respondToApproval(input) {
    const key = String(input.requestId);
    const found = pendingApprovals.get(key);
    pendingApprovals.delete(key);
    acceptedApprovals.push(input);
    if (found) {
      emitAgentEvent({
        type: "agent-input-resolved",
        kind: "approval",
        requestId: input.requestId,
        agentId: found.agentId,
      });
    }
    return Effect.void;
  },
  respondToMediaApproval: () => Effect.void,
  respondToCreditsHold: () => Effect.succeed(null),
  respondToBrowserSecret: () => Effect.void,
  respondToBrowserTakeover: () => Effect.void,
  on(event: "event", listener: (ev: AgentEvent, memberId?: string) => void) {
    turnEvents.on(event, listener);
  },
  off(event: "event", listener: (ev: AgentEvent, memberId?: string) => void) {
    turnEvents.off(event, listener);
  },
};

const fakeHiddenAgents: TeamApiHiddenAgents = {
  listHiddenAgents: () => ({ agents: [] }),
  setAgentHidden: () => Effect.succeed({ agents: [] }),
};

const fakeAgentTasks: TeamApiAgentTasks = {
  listAgents: () => [...agentsById.values()],
  listTasks: (agentId: string) => ({
    agentId,
    tasks: threadsByAgent.get(agentId) ?? [],
    limit: 4,
  }),
  listArchivedTasks: () => ({ tasks: [], hasMore: false }),
  readTask: (agentId: string, taskId: string): ConversationSnapshot => ({
    agentId,
    threadId: `side-${taskId}`,
    activeTurnId: null,
    revision: 1,
    messages: threadMessages.get(taskId) ?? [],
  }),
  readTaskPage: (input) => ({
    conversation: {
      agentId: input.agentId,
      threadId: `side-${input.taskId}`,
      activeTurnId: null,
      revision: 1,
      messages: threadMessages.get(input.taskId) ?? [],
    },
    hasOlder: false,
  }),
  readTaskAround: (input) => ({
    conversation: {
      agentId: input.agentId,
      threadId: `side-${input.taskId}`,
      activeTurnId: null,
      revision: 1,
      messages: threadMessages.get(input.taskId) ?? [],
    },
    hasOlder: false,
    hasNewer: false,
  }),
  startTask: (input) => {
    const existing = threadsByAgent.get(input.agentId) ?? [];
    const now = new Date().toISOString();
    const taskId = `task-${existing.length + 1}`;
    const task: AgentTask = {
      id: taskId,
      agentId: input.agentId,
      threadId: `side-${taskId}`,
      origin: "user",
      title: input.text.slice(0, 32),
      state: "idle",
      outcome: "completed",
      hold: null,
      activeTurnId: null,
      progress: null,
      error: null,
      queuedMessages: [],
      createdAt: now,
      updatedAt: now,
      closedAt: null,
    };
    threadsByAgent.set(input.agentId, [task, ...existing]);
    threadMessages.set(taskId, [
      {
        id: `tm-u-${taskId}`,
        author: "user",
        source: "user",
        text: input.text,
        createdAt: now,
        status: "completed",
      },
      {
        id: `tm-a-${taskId}`,
        author: "assistant",
        source: "assistant",
        text: `Side thread handled: ${input.text}`,
        createdAt: now,
        status: "completed",
      },
    ]);
    emitAgentEvent({
      type: "agent-tasks-changed",
      snapshot: { agentId: input.agentId, tasks: threadsByAgent.get(input.agentId) ?? [], limit: 4 },
    });
    return Effect.succeed(task);
  },
  runQueuedMessageAsTask: unusedSync("runQueuedMessageAsTask"),
  sendMessage: (input) => {
    const now = new Date().toISOString();
    const taskId = input.taskId ?? "task-1";
    const msgs = threadMessages.get(taskId) ?? [];
    const userMessageId = `tm-u-${msgs.length + 1}`;
    msgs.push(
      {
        id: userMessageId,
        author: "user",
        source: "user",
        text: input.text,
        createdAt: now,
        status: "completed",
      },
      {
        id: `tm-a-${msgs.length + 2}`,
        author: "assistant",
        source: "assistant",
        text: `Follow-up in thread: ${input.text}`,
        createdAt: now,
        status: "completed",
      },
    );
    threadMessages.set(taskId, msgs);
    return Effect.succeed({
      messageId: userMessageId,
      deliveries: [{ id: `tdel-${msgs.length}`, recipientAgentId: input.agentId, status: "queued", position: 1 }],
    });
  },
  stopTask: () => Effect.void,
  closeTask: (input) => {
    for (const item of threadsByAgent.get(input.agentId) ?? []) {
      if (item.id === input.taskId) {
        item.state = "closed";
        item.closedAt = new Date().toISOString();
      }
    }
    return Effect.void;
  },
  reopenTask: (input) => {
    for (const item of threadsByAgent.get(input.agentId) ?? []) {
      if (item.id === input.taskId) {
        item.state = "idle";
        item.closedAt = null;
      }
    }
  },
  renameTask: (input, title) => {
    for (const item of threadsByAgent.get(input.agentId) ?? []) {
      if (item.id === input.taskId) item.title = title;
    }
  },
  deleteTask: (input) => {
    threadsByAgent.set(
      input.agentId,
      (threadsByAgent.get(input.agentId) ?? []).filter((item) => item.id !== input.taskId),
    );
    return Effect.void;
  },
  listTaskReads: () => [],
  markTaskRead: (input) => ({
    taskId: input.taskId,
    unreadCount: 0,
    firstUnreadMessageId: null,
    throughMessageId: input.throughMessageId,
  }),
  branchTask: unusedSync("branchTask"),
};

const server = new TeamApiServer({
  store: team,
  agents: instrumentedAgents,
  agentTasks: fakeAgentTasks,
  channels: channelService,
  mailbox,
  browser: teamBrowser,
  sidebarLayout: sidebar,
  appVersion: HOST_VERSION,
  hiddenAgents: fakeHiddenAgents,
  agentAccess: access,
});

const port = await Effect.runPromise(server.start());
const serverUrl = `http://127.0.0.1:${port}`;

const loginJsonSchema = z.object({
  id: z.string(),
  name: z.string(),
  role: z.string(),
  fingerprint: z.string(),
});
const configTokensSchema = z.object({
  servers: z.array(z.object({ sessionToken: z.string() })),
});
const statusJsonSchema = z.object({
  negotiatedProtocol: z.number(),
  member: z.object({ username: z.string() }),
});
const joinJsonSchema = z.object({
  role: z.string(),
  username: z.string(),
});
const agentListSchema = z.array(z.object({ id: z.string(), name: z.string() }));
const createdAgentSchema = z.object({ id: z.string(), name: z.string() });
const agentInfoSchema = z.object({ agent: z.object({ id: z.string(), name: z.string() }) });
const historySchema = z.object({ messages: z.array(z.object({ author: z.string(), text: z.string() })) });
const threadStartedSchema = z.object({ taskId: z.string() });
const threadListSchema = z.array(z.object({ id: z.string(), title: z.string(), state: z.string() }));
const channelCreatedSchema = z.object({ channelId: z.string() });
const channelListSchema = z.array(z.object({ id: z.string(), name: z.string() }));
const requestListSchema = z.array(z.object({ requestId: z.union([z.string(), z.number()]) }));

try {
  await runStep("CLI --version and --help", async () => {
    const ver = await execCli(["--version"], ownerCliHome);
    assert.equal(ver.exitCode, 0);
    assert.match(ver.stdout, /openbot-cli 0\.80\.0/u);

    const help = await execCli(["--help"], ownerCliHome);
    assert.equal(help.exitCode, 0);
    assert.match(help.stdout, /OpenBot CLI & TUI Client/u);
    return { version: ver.stdout.trim() };
  });

  await runStep("server login verifies Ed25519 identity proof and redacts credentials", async () => {
    const login = await execCli(
      ["server", "login", "--url", serverUrl, "--username", OWNER.username, "--password", OWNER.password, "--json"],
      ownerCliHome,
    );
    assert.equal(login.exitCode, 0, login.stderr);
    assert.ok(!login.stdout.includes(OWNER.password), "Password leaked in login stdout.");
    const parsed = loginJsonSchema.parse(JSON.parse(login.stdout));
    assert.equal(parsed.role, "owner");
    assert.ok(parsed.fingerprint.length > 8);

    const rawConfig = readFileSync(join(ownerCliHome, "config.json"), "utf8");
    const savedToken = configTokensSchema.parse(JSON.parse(rawConfig)).servers[0]?.sessionToken ?? "";
    assert.ok(savedToken.length > 10);

    const list = await execCli(["server", "list", "--json"], ownerCliHome);
    assert.equal(list.exitCode, 0);
    assert.ok(!list.stdout.includes(savedToken), "Session token leaked in server list output.");

    const status = await execCli(["server", "status", "--json"], ownerCliHome);
    assert.equal(status.exitCode, 0, status.stderr);
    assert.ok(!status.stdout.includes(savedToken), "Session token leaked in server status output.");
    const statusJson = statusJsonSchema.parse(JSON.parse(status.stdout));
    assert.equal(statusJson.negotiatedProtocol, 10);
    assert.equal(statusJson.member.username, OWNER.username);
    return { negotiatedProtocol: statusJson.negotiatedProtocol, serverId: parsed.id };
  });

  await runStep("server join accepts team invitation on isolated member CLI profile", async () => {
    const invite = await runCauseEffect(team.createInvite("member"));
    const joined = await execCli(
      [
        "server",
        "join",
        "--url",
        serverUrl,
        "--invite",
        invite.token,
        "--username",
        MEMBER.username,
        "--password",
        MEMBER.password,
        "--json",
      ],
      memberCliHome,
    );
    assert.equal(joined.exitCode, 0, joined.stderr);
    assert.ok(!joined.stdout.includes(invite.token), "Invite token leaked in stdout.");
    assert.ok(!joined.stdout.includes(MEMBER.password), "Member password leaked in stdout.");
    const parsed = joinJsonSchema.parse(JSON.parse(joined.stdout));
    assert.equal(parsed.role, "member");
    assert.equal(parsed.username, MEMBER.username);
    return parsed;
  });

  await runStep("agents list, create, and info", async () => {
    const listBefore = await execCli(["agents", "list", "--json"], ownerCliHome);
    assert.equal(listBefore.exitCode, 0, listBefore.stderr);
    const beforeArr = agentListSchema.parse(JSON.parse(listBefore.stdout));
    assert.ok(beforeArr.some((a) => a.name === "Atlas"));

    const created = await execCli(
      ["agents", "create", "--name", "Nova", "--purpose", "Release coordinator", "--json"],
      ownerCliHome,
    );
    assert.equal(created.exitCode, 0, created.stderr);
    const nova = createdAgentSchema.parse(JSON.parse(created.stdout));
    assert.equal(nova.name, "Nova");

    const info = await execCli(["agents", "info", "Atlas", "--json"], ownerCliHome);
    assert.equal(info.exitCode, 0, info.stderr);
    const infoJson = agentInfoSchema.parse(JSON.parse(info.stdout));
    assert.equal(infoJson.agent.id, seededAgent.id);
    return { createdAgentId: nova.id };
  });

  await runStep("chat streams live conversation-delta events and history reads messages", async () => {
    const chatRes = await execCli(["chat", "Atlas", "Verify deployment pipeline"], ownerCliHome);
    assert.equal(chatRes.exitCode, 0, chatRes.stderr);
    assert.match(chatRes.stdout, /Ack: Verify deployment pipeline — completed\./u);

    const historyRes = await execCli(["history", "Atlas", "--json"], ownerCliHome);
    assert.equal(historyRes.exitCode, 0, historyRes.stderr);
    const historyJson = historySchema.parse(JSON.parse(historyRes.stdout));
    assert.equal(historyJson.messages.length, 2);
    return { reply: chatRes.stdout.trim() };
  });

  await runStep("terminal control sequence injection is sanitized in streamed chat output", async () => {
    const res = await execCli(["chat", "Atlas", "inject-escape check"], ownerCliHome);
    assert.equal(res.exitCode, 0, res.stderr);
    assert.ok(!res.stdout.includes(ESC), "Raw ESC byte leaked into stdout.");
    assert.ok(!res.stdout.includes(BEL), "Raw BEL byte leaked into stdout.");
    assert.match(res.stdout, /Safe prefix \?\]52;c;ZXZpbA==\? and \?\[2Jcleaned suffix\./u);
    return { sanitizedOutput: res.stdout.trim() };
  });

  await runStep("side threads lifecycle: start, list, rename, close, reopen, delete", async () => {
    const started = await execCli(["threads", "start", "Atlas", "Investigate latency spike", "--json"], ownerCliHome);
    assert.equal(started.exitCode, 0, started.stderr);
    const { taskId } = threadStartedSchema.parse(JSON.parse(started.stdout));
    assert.ok(taskId);

    const renamed = await execCli(["threads", "rename", "Atlas", taskId, "Latency Audit"], ownerCliHome);
    assert.equal(renamed.exitCode, 0, renamed.stderr);

    const listed = await execCli(["threads", "list", "Atlas", "--json"], ownerCliHome);
    assert.equal(listed.exitCode, 0, listed.stderr);
    const tasks = threadListSchema.parse(JSON.parse(listed.stdout));
    assert.equal(tasks.find((t) => t.id === taskId)?.title, "Latency Audit");

    const closed = await execCli(["threads", "close", "Atlas", taskId], ownerCliHome);
    assert.equal(closed.exitCode, 0, closed.stderr);

    const reopened = await execCli(["threads", "reopen", "Atlas", taskId], ownerCliHome);
    assert.equal(reopened.exitCode, 0, reopened.stderr);

    const deleted = await execCli(["threads", "delete", "Atlas", taskId], ownerCliHome);
    assert.equal(deleted.exitCode, 0, deleted.stderr);
    return { taskId };
  });

  await runStep("channels lifecycle: create, list, read, send", async () => {
    const created = await execCli(
      ["channels", "create", "--name", "engineering", "--members", "Atlas,Nova", "--json"],
      ownerCliHome,
    );
    assert.equal(created.exitCode, 0, created.stderr);
    const { channelId } = channelCreatedSchema.parse(JSON.parse(created.stdout));

    const listRes = await execCli(["channels", "list", "--json"], ownerCliHome);
    assert.equal(listRes.exitCode, 0, listRes.stderr);
    const channels = channelListSchema.parse(JSON.parse(listRes.stdout));
    assert.equal(channels[0]?.name, "engineering");

    const sent = await execCli(
      ["channels", "send", "engineering", "@Atlas check release status", "--json"],
      ownerCliHome,
    );
    assert.equal(sent.exitCode, 0, sent.stderr);

    const read = await execCli(["channels", "read", "engineering", "--json"], ownerCliHome);
    assert.equal(read.exitCode, 0, read.stderr);
    return { channelId };
  });

  await runStep("approvals and prompts list and respond via CLI", async () => {
    pendingApprovals.set("req-app-1", {
      requestId: "req-app-1",
      agentId: seededAgent.id,
      threadId: `thread-${seededAgent.id}`,
      turnId: "turn-99",
      kind: "command",
      command: "git status -sb",
      cwd: "/workspace",
      reason: "Check working tree",
      grantRoot: null,
      permissions: null,
    });
    pendingQuestions.set("req-prompt-1", {
      requestId: "req-prompt-1",
      agentId: seededAgent.id,
      threadId: `thread-${seededAgent.id}`,
      turnId: "turn-99",
      questions: [
        {
          id: "db_engine",
          header: "Database",
          question: "Select target database",
          isSecret: false,
          options: [
            { label: "SQLite", description: "Local embedded DB" },
            { label: "PostgreSQL", description: "Server DB" },
          ],
        },
      ],
    });

    const appList = await execCli(["approvals", "list", "--json"], ownerCliHome);
    assert.equal(appList.exitCode, 0, appList.stderr);
    const approvals = requestListSchema.parse(JSON.parse(appList.stdout));
    assert.equal(approvals[0]?.requestId, "req-app-1");

    const appAccept = await execCli(["approvals", "accept", "req-app-1", "--json"], ownerCliHome);
    assert.equal(appAccept.exitCode, 0, appAccept.stderr);
    assert.equal(acceptedApprovals.at(-1)?.decision, "accept");

    const prList = await execCli(["prompts", "list", "--json"], ownerCliHome);
    assert.equal(prList.exitCode, 0, prList.stderr);
    const prompts = requestListSchema.parse(JSON.parse(prList.stdout));
    assert.equal(prompts[0]?.requestId, "req-prompt-1");

    const prAnswer = await execCli(
      ["prompts", "answer", "req-prompt-1", "--question", "db_engine=SQLite", "--json"],
      ownerCliHome,
    );
    assert.equal(prAnswer.exitCode, 0, prAnswer.stderr);
    assert.deepEqual(answeredPrompts.at(-1)?.answers, { db_engine: ["SQLite"] });
    return { approvalsHandled: acceptedApprovals.length, promptsHandled: answeredPrompts.length };
  });

  await runStep(
    "interactive TUI renders split panes, handles slash commands and messages, and exits cleanly",
    async () => {
      const tuiIn = new TestInputStream();
      tuiIn.isTTY = true;

      let renderedBuffer = "";
      const tuiOut = new TestOutputStream();
      tuiOut.isTTY = true;
      tuiOut.columns = 110;
      tuiOut.rows = 32;
      tuiOut.on("data", (chunk: Buffer) => {
        renderedBuffer += chunk.toString("utf8");
      });

      const tuiErr = new TestOutputStream();
      tuiErr.isTTY = true;

      const tuiPromise = runCli(["tui", "--agent", "Atlas"], {
        homeDirectory: ownerCliHome,
        io: {
          stdin: tuiIn,
          stdout: tuiOut,
          stderr: tuiErr,
        },
      });

      const waitForRender = async (pattern: RegExp) => {
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline) {
          if (pattern.test(stripAnsi(renderedBuffer))) return;
          await new Promise((r) => setTimeout(r, 25));
        }
        throw new Error(`TUI output did not match ${String(pattern)}.`);
      };

      await waitForRender(/OpenBot E2E Host/u);
      await waitForRender(/Atlas/u);

      tuiIn.write("/help\r");
      await waitForRender(/OpenBot TUI Keyboard & Slash Commands/u);

      tuiIn.write(ESC);
      tuiIn.write("Hello from interactive TUI\r");
      await waitForRender(/Ack: Hello from interactive TUI/u);

      tuiIn.write("/quit\r");
      const exitCode = await tuiPromise;
      assert.equal(exitCode, 0);
      assert.ok(tuiIn.rawModeCalls >= 2, "Expected raw mode to be enabled on enter and restored on exit.");
      assert.ok(renderedBuffer.includes(`${ESC}[?1049h`), "Expected alternate screen enter sequence.");
      assert.ok(renderedBuffer.includes(`${ESC}[?1049l`), "Expected alternate screen exit sequence.");
      return { rawModeCalls: tuiIn.rawModeCalls, bytesRendered: Buffer.byteLength(renderedBuffer, "utf8") };
    },
  );

  report.passed = true;
} finally {
  const reportFile = join(OUT, "report.json");
  writeFileSync(reportFile, `${JSON.stringify(report, null, 2)}\n`);
  await Effect.runPromise(server.stop()).catch(() => undefined);
  await Effect.runPromise(channelService.stop()).catch(() => undefined);
  database.close();
  await rm(workRoot, { recursive: true, force: true }).catch(() => undefined);
}

assert.ok(report.passed, "CLI E2E suite did not pass.");
logger.info(`CLI E2E report written to ${join(OUT, "report.json")}`);
