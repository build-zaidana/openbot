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
  AgentMemory,
  AgentModelOption,
  AgentPromptQuestion,
  AgentRuntimeSnapshot,
  AgentStatus,
  AgentSummary,
  AgentTask,
  AttachmentDataInput,
  ConversationMessage,
  ConversationSnapshot,
  QueueSnapshot,
  Routine,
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
const { CliConfigStore, CliWorkspaceSession, connectToTeamServer, renderMarkdownLines, runCli, stripAnsi } =
  await import("../apps/cli/src/index");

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
const sampleUploadFile = join(workRoot, "deployment-notes.md");
writeFileSync(sampleUploadFile, "# Deployment Notes\n- Canary green\n");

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
const memoriesByAgent = new Map<string, AgentMemory[]>();
const routinesByAgent = new Map<string, Routine[]>();
const uploadedAttachments: AttachmentDataInput[] = [];
const compactedAgents: string[] = [];
const testedRoutines: string[] = [];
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

routinesByAgent.set(seededAgent.id, [
  {
    id: "routine-daily-1",
    agentId: seededAgent.id,
    name: "Daily Canary Audit",
    instruction: "Check canary metrics.",
    active: true,
    timezone: "UTC",
    limitPolicy: "wait",
    missedPolicy: "skip",
    runIn: "chat",
    trigger: {
      id: "trigger-daily-1",
      routineId: "routine-daily-1",
      schedule: { kind: "daily", time: "08:00" },
      nextRunAt: "2026-12-01T08:00:00.000Z",
      createdAt: "2026-11-27T08:00:00.000Z",
      updatedAt: "2026-11-27T08:00:00.000Z",
    },
    createdAt: "2026-11-27T08:00:00.000Z",
    updatedAt: "2026-11-27T08:00:00.000Z",
  },
]);

const E2E_MODELS: AgentModelOption[] = [
  {
    provider: "codex",
    id: "gpt-5.4",
    name: "GPT 5.4",
    description: "Default verification model",
    defaultReasoningEffort: "medium",
    supportedReasoningEfforts: ["low", "medium", "high", "xhigh"],
    fastServiceTier: "priority",
  },
  {
    provider: "claude",
    id: "claude-sonnet-4-5",
    name: "Claude Sonnet 4.5",
    description: "Secondary verification model",
    defaultReasoningEffort: "medium",
    supportedReasoningEfforts: ["low", "medium", "high"],
    fastServiceTier: "fast",
  },
];

const E2E_STATUS: AgentStatus = {
  phase: "ready",
  cliVersion: "1.0.0",
  auth: { kind: "unknown" },
  capabilities: { chat: "ready", browser: "unavailable", computerUse: "unavailable" },
  message: null,
  fullAccess: true,
  providers: [
    { id: "codex", state: "available", version: "1.0.0", message: null },
    { id: "claude", state: "available", version: "1.0.0", message: null },
  ],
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
    const nextProvider = input.provider === "claude" || input.provider === "codex" ? input.provider : existing.provider;
    const updated: AgentSummary = {
      ...existing,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      provider: nextProvider,
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.reasoningEffort !== undefined ? { reasoningEffort: input.reasoningEffort } : {}),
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
  getMemorySelection: () => ({ selections: [], usedBytes: 0, budgetBytes: 8192 }),
  setMemoryInclusion: () => ({ selections: [], usedBytes: 0, budgetBytes: 8192 }),
  listMemories: (agentId) =>
    [...(memoriesByAgent.get(agentId) ?? [])].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
  createMemory(input) {
    const list = memoriesByAgent.get(input.agentId) ?? [];
    const now = new Date().toISOString();
    const entry: AgentMemory = {
      id: `mem-${String(list.length + 1).padStart(4, "0")}`,
      agentId: input.agentId,
      text: input.text,
      origin: "manual",
      sourceTurnId: null,
      createdAt: now,
      updatedAt: now,
    };
    memoriesByAgent.set(input.agentId, [...list, entry]);
    return entry;
  },
  updateMemory: unusedSync("updateMemory"),
  deleteMemory(input) {
    memoriesByAgent.set(
      input.agentId,
      (memoriesByAgent.get(input.agentId) ?? []).filter((m) => m.id !== input.memoryId),
    );
  },
  clearMemories: (agentId) => {
    memoriesByAgent.set(agentId, []);
  },
  listRoutines: (agentId) => routinesByAgent.get(agentId) ?? [],
  createRoutine: unusedSync("createRoutine"),
  updateRoutine: unusedSync("updateRoutine"),
  deleteRoutine: (input) => {
    routinesByAgent.set(
      input.agentId,
      (routinesByAgent.get(input.agentId) ?? []).filter((r) => r.id !== input.routineId),
    );
    return Effect.void;
  },
  testRoutine: (input) => {
    testedRoutines.push(input.routineId);
    const now = new Date().toISOString();
    return Effect.succeed({
      id: `run-${testedRoutines.length}`,
      agentId: input.agentId,
      routineId: input.routineId,
      triggerId: null,
      kind: "manual" as const,
      source: "test" as const,
      scheduledFor: now,
      routineName: "Daily Canary Audit",
      instruction: "Check canary metrics.",
      status: "queued" as const,
      error: null,
      deliveryId: null,
      createdAt: now,
      updatedAt: now,
    });
  },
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
  searchConversationMessages(query, filterAgentId, _cursor, _limit, includeSideThreads = false) {
    const lower = query.toLowerCase();
    const results: Array<{ agentId: string; message: ConversationMessage; taskId?: string }> = [];
    for (const [agentId, messages] of conversationsByAgent.entries()) {
      if (filterAgentId && filterAgentId !== agentId) continue;
      for (const message of messages) {
        if (message.text.toLowerCase().includes(lower)) {
          results.push({ agentId, message });
        }
      }
    }
    if (includeSideThreads) {
      for (const [agentId, tasks] of threadsByAgent.entries()) {
        if (filterAgentId && filterAgentId !== agentId) continue;
        for (const task of tasks) {
          for (const message of threadMessages.get(task.id) ?? []) {
            if (message.text.toLowerCase().includes(lower)) {
              results.push({ agentId, message, taskId: task.id });
            }
          }
        }
      }
    }
    return { results, total: results.length, nextCursor: null };
  },
  searchConversationFiles: () => ({ results: [], total: 0, nextCursor: null }),
  markConversationRead: (_agentId, _memberId, throughMessageId) =>
    Effect.succeed({ unreadCount: 0, firstUnreadMessageId: null, throughMessageId }),
  markConversationUnread: (_agentId, _memberId, fromMessageId) =>
    Effect.succeed({ unreadCount: 1, firstUnreadMessageId: fromMessageId ?? null, throughMessageId: null }),
  prepareImportedAttachments: (paths, data) =>
    Effect.tap(
      mailbox
        .prepareImportedAttachments(paths, data)
        .pipe(
          Effect.mapError(
            (failure) => new AgentLifecycleFailed({ operation: "prepareImportedAttachments", cause: failure.cause }),
          ),
        ),
      () =>
        Effect.sync(() => {
          uploadedAttachments.push(...data);
        }),
    ),
  discardDraftAttachment: (id) =>
    mailbox
      .discardDraft(id)
      .pipe(
        Effect.mapError(
          (failure) => new AgentLifecycleFailed({ operation: "discardDraftAttachment", cause: failure.cause }),
        ),
      ),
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
    const includesMarkdownDemo = input.text.includes("markdown-demo");
    const chunks = includesEscapeAttack
      ? [`Safe prefix ${ESC}]52;c;ZXZpbA==${BEL}`, ` and ${ESC}[2Jcleaned suffix.`]
      : includesMarkdownDemo
        ? ["# Release Report\n\n```ts\nconst ok = true;\n```\n", "\n- [x] Verified"]
        : [`Ack: ${input.text.replaceAll("\n", " | ").slice(0, 60)}`, " — completed."];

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
  compactAgentContext: (agentId) =>
    Effect.sync(() => {
      compactedAgents.push(agentId);
    }),
  compactTaskContext: (input) =>
    Effect.sync(() => {
      compactedAgents.push(`${input.agentId}:${input.taskId}`);
    }),
  agentIdForRequest: (requestId) =>
    pendingApprovals.get(String(requestId))?.agentId ?? pendingQuestions.get(String(requestId))?.agentId,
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
const modelCatalogSchema = z.object({
  models: z.array(z.object({ provider: z.string(), id: z.string() })),
});
const updatedModelSchema = z.object({
  provider: z.string(),
  model: z.string(),
  reasoningEffort: z.string(),
});
const chatWithFilesSchema = z.object({
  reply: z.string(),
  attachments: z.array(z.object({ id: z.string(), name: z.string() })),
});
const historySchema = z.object({ messages: z.array(z.object({ author: z.string(), text: z.string() })) });
const searchResponseSchema = z.object({
  total: z.number(),
  results: z.array(z.object({ agentId: z.string(), text: z.string(), taskId: z.string().nullable() })),
});
const threadStartedSchema = z.object({ taskId: z.string() });
const threadListSchema = z.array(z.object({ id: z.string(), title: z.string(), state: z.string() }));
const routineListSchema = z.array(z.object({ id: z.string(), name: z.string() }));
const memoryListSchema = z.array(z.object({ id: z.string(), text: z.string() }));
const memoryCreatedSchema = z.object({ id: z.string(), text: z.string() });
const channelCreatedSchema = z.object({ channelId: z.string() });
const channelListSchema = z.array(z.object({ id: z.string(), name: z.string() }));
const requestListSchema = z.array(z.object({ requestId: z.union([z.string(), z.number()]) }));

try {
  await runStep("CLI --version, --help, and terminal Markdown formatter", async () => {
    const ver = await execCli(["--version"], ownerCliHome);
    assert.equal(ver.exitCode, 0);
    assert.match(ver.stdout, /openbot-cli 0\.80\.0/u);

    const help = await execCli(["--help"], ownerCliHome);
    assert.equal(help.exitCode, 0);
    assert.match(help.stdout, /OpenBot CLI & TUI Client/u);
    assert.match(help.stdout, /routines list/u);
    assert.match(help.stdout, /memories list/u);

    const mdLines = renderMarkdownLines(
      "# Title\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n```diff\n+added\n```",
      60,
      true,
    );
    const plainMd = stripAnsi(mdLines.join("\n"));
    assert.match(plainMd, /▍ Title/u);
    assert.match(plainMd, /╭─ diff/u);
    assert.match(plainMd, /┌─────┬─────┐/u);
    return { version: ver.stdout.trim(), markdownLines: mdLines.length };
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

  await runStep("agents list, create, info, models, model switch, and context compaction", async () => {
    const listBefore = await execCli(["agents", "list", "--json"], ownerCliHome);
    assert.equal(listBefore.exitCode, 0, listBefore.stderr);
    const beforeArr = agentListSchema.parse(JSON.parse(listBefore.stdout));
    assert.ok(beforeArr.some((a) => a.name === "Atlas"));

    const catalogRes = await execCli(["agents", "models", "--json"], ownerCliHome);
    assert.equal(catalogRes.exitCode, 0, catalogRes.stderr);
    const catalog = modelCatalogSchema.parse(JSON.parse(catalogRes.stdout));
    assert.equal(catalog.models.length, 2);

    const modelRes = await execCli(
      ["agents", "model", "Atlas", "claude/claude-sonnet-4-5", "--effort", "high", "--json"],
      ownerCliHome,
    );
    assert.equal(modelRes.exitCode, 0, modelRes.stderr);
    const updatedModel = updatedModelSchema.parse(JSON.parse(modelRes.stdout));
    assert.equal(updatedModel.provider, "claude");
    assert.equal(updatedModel.model, "claude-sonnet-4-5");
    assert.equal(updatedModel.reasoningEffort, "high");

    const compactRes = await execCli(["agents", "compact", "Atlas", "--json"], ownerCliHome);
    assert.equal(compactRes.exitCode, 0, compactRes.stderr);
    assert.ok(compactedAgents.includes(seededAgent.id));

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
    return { createdAgentId: nova.id, updatedProvider: updatedModel.provider };
  });

  await runStep("chat streams live deltas, uploads --file attachments, and history reads messages", async () => {
    const chatRes = await execCli(
      ["chat", "Atlas", "Verify deployment pipeline", "--file", sampleUploadFile, "--json"],
      ownerCliHome,
    );
    assert.equal(chatRes.exitCode, 0, chatRes.stderr);
    const chatJson = chatWithFilesSchema.parse(JSON.parse(chatRes.stdout));
    assert.match(chatJson.reply, /Ack: Verify deployment pipeline — completed\./u);
    assert.equal(chatJson.attachments[0]?.name, "deployment-notes.md");
    assert.equal(uploadedAttachments[0]?.name, "deployment-notes.md");

    const historyRes = await execCli(["history", "Atlas", "--json"], ownerCliHome);
    assert.equal(historyRes.exitCode, 0, historyRes.stderr);
    const historyJson = historySchema.parse(JSON.parse(historyRes.stdout));
    assert.equal(historyJson.messages.length, 2);
    return { reply: chatJson.reply, attachmentName: chatJson.attachments[0]?.name };
  });

  await runStep("terminal control sequence injection is sanitized in streamed chat output", async () => {
    const res = await execCli(["chat", "Atlas", "inject-escape check"], ownerCliHome);
    assert.equal(res.exitCode, 0, res.stderr);
    assert.ok(!res.stdout.includes(ESC), "Raw ESC byte leaked into stdout.");
    assert.ok(!res.stdout.includes(BEL), "Raw BEL byte leaked into stdout.");
    assert.match(res.stdout, /Safe prefix \?\]52;c;ZXZpbA==\? and \?\[2Jcleaned suffix\./u);
    return { sanitizedOutput: res.stdout.trim() };
  });

  await runStep("side threads and cross-thread message search", async () => {
    const started = await execCli(["threads", "start", "Atlas", "Investigate latency spike", "--json"], ownerCliHome);
    assert.equal(started.exitCode, 0, started.stderr);
    const { taskId } = threadStartedSchema.parse(JSON.parse(started.stdout));
    assert.ok(taskId);

    const searchMain = await execCli(["search", "deployment", "--json"], ownerCliHome);
    assert.equal(searchMain.exitCode, 0, searchMain.stderr);
    const mainHits = searchResponseSchema.parse(JSON.parse(searchMain.stdout));
    assert.ok(mainHits.total >= 1);

    const searchThreads = await execCli(["search", "latency", "--threads", "--json"], ownerCliHome);
    assert.equal(searchThreads.exitCode, 0, searchThreads.stderr);
    const threadHits = searchResponseSchema.parse(JSON.parse(searchThreads.stdout));
    assert.ok(threadHits.results.some((r) => r.taskId === taskId));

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
    return { taskId, threadHits: threadHits.total };
  });

  await runStep("routines and memories lifecycle via CLI", async () => {
    const rList = await execCli(["routines", "list", "Atlas", "--json"], ownerCliHome);
    assert.equal(rList.exitCode, 0, rList.stderr);
    const routines = routineListSchema.parse(JSON.parse(rList.stdout));
    assert.equal(routines[0]?.id, "routine-daily-1");

    const rTest = await execCli(["routines", "test", "Atlas", "routine-daily-1", "--json"], ownerCliHome);
    assert.equal(rTest.exitCode, 0, rTest.stderr);
    assert.ok(testedRoutines.includes("routine-daily-1"));

    const rDel = await execCli(["routines", "delete", "Atlas", "routine-daily-1", "--json"], ownerCliHome);
    assert.equal(rDel.exitCode, 0, rDel.stderr);

    const mAdd = await execCli(["memories", "add", "Atlas", "Always use Bun 1.4.2", "--json"], ownerCliHome);
    assert.equal(mAdd.exitCode, 0, mAdd.stderr);
    const createdMem = memoryCreatedSchema.parse(JSON.parse(mAdd.stdout));

    const mList = await execCli(["memories", "list", "Atlas", "--json"], ownerCliHome);
    assert.equal(mList.exitCode, 0, mList.stderr);
    const mems = memoryListSchema.parse(JSON.parse(mList.stdout));
    assert.equal(mems.length, 1);
    assert.equal(mems[0]?.id, createdMem.id);

    const mDel = await execCli(["memories", "delete", "Atlas", createdMem.id, "--json"], ownerCliHome);
    assert.equal(mDel.exitCode, 0, mDel.stderr);

    const mClear = await execCli(["memories", "clear", "Atlas", "--json"], ownerCliHome);
    assert.equal(mClear.exitCode, 0, mClear.stderr);
    return { memoryId: createdMem.id };
  });

  await runStep("channels lifecycle: create, list, send with attachment, read", async () => {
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
      ["channels", "send", "engineering", "@Atlas check release status", "--file", sampleUploadFile, "--json"],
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
    "interactive TUI: Markdown blocks, bracketed paste, Ctrl+K palette, Ctrl+A interactive attention, and mouse scroll",
    async () => {
      pendingApprovals.set("req-tui-app", {
        requestId: "req-tui-app",
        agentId: seededAgent.id,
        threadId: `thread-${seededAgent.id}`,
        turnId: "turn-101",
        kind: "command",
        command: "bun run test:cli",
        cwd: "/workspace",
        reason: "Verify CLI suite",
        grantRoot: null,
        permissions: null,
      });

      const tuiIn = new TestInputStream();
      tuiIn.isTTY = true;

      let renderedBuffer = "";
      const tuiOut = new TestOutputStream();
      tuiOut.isTTY = true;
      tuiOut.columns = 115;
      tuiOut.rows = 34;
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
      await waitForRender(/! Approval \(req-tui-app\)/u);

      tuiIn.write("\u000b");
      await waitForRender(/Command Palette/u);
      tuiIn.write(ESC);

      tuiIn.write("\u0001");
      await waitForRender(/Approval Request #req-tui-app/u);
      tuiIn.write("y");
      await waitForRender(/Approved request req-tui-app/u);
      assert.equal(acceptedApprovals.at(-1)?.requestId, "req-tui-app");

      tuiIn.write(`${ESC}[200~Line one\nLine two${ESC}[201~`);
      await new Promise((r) => setTimeout(r, 60));
      assert.ok(
        !stripAnsi(renderedBuffer).includes("Ack: Line one — completed."),
        "Bracketed paste must not submit prematurely on embedded newline.",
      );
      tuiIn.write("\r");
      await waitForRender(/Ack: Line one \| Line two/u);

      tuiIn.write("markdown-demo\r");
      await waitForRender(/╭─ ts/u);
      await waitForRender(/✓ Verified/u);

      tuiIn.write(`${ESC}[<64;60;15M`);
      await new Promise((r) => setTimeout(r, 30));

      tuiIn.write("/quit\r");
      const exitCode = await tuiPromise;
      assert.equal(exitCode, 0);
      assert.ok(tuiIn.rawModeCalls >= 2, "Expected raw mode to be enabled on enter and restored on exit.");
      assert.ok(renderedBuffer.includes(`${ESC}[?2004h`), "Expected bracketed paste enable sequence.");
      assert.ok(renderedBuffer.includes(`${ESC}[?2004l`), "Expected bracketed paste disable sequence.");
      assert.ok(renderedBuffer.includes(`${ESC}[?1006h`), "Expected SGR mouse enable sequence.");
      assert.ok(renderedBuffer.includes(`${ESC}[?1006l`), "Expected SGR mouse disable sequence.");
      return { rawModeCalls: tuiIn.rawModeCalls, bytesRendered: Buffer.byteLength(renderedBuffer, "utf8") };
    },
  );

  await runStep("workspace session reconnects automatically with exponential backoff after stream drop", async () => {
    const storeLayer = CliConfigStore.layer(ownerCliHome);
    const target = await Effect.runPromise(
      CliConfigStore.use((s) => s.resolveTarget({})).pipe(Effect.provide(storeLayer)),
    );
    const baseSession = await Effect.runPromise(connectToTeamServer(target));

    let openCount = 0;
    const handles: Array<ReturnType<typeof baseSession.openEventStream>> = [];
    const wrappedSession: typeof baseSession = {
      ...baseSession,
      openEventStream(handlers) {
        const handle = baseSession.openEventStream({
          ...handlers,
          onOpen: () => {
            openCount += 1;
            handlers.onOpen?.();
          },
        });
        handles.push(handle);
        return handle;
      },
    };

    const ws = new CliWorkspaceSession(wrappedSession, { reconnectBaseMs: 80 });
    try {
      ws.startLiveEvents();
      const waitOnline = async (minOpens: number) => {
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          if (ws.state.connectionState === "online" && openCount >= minOpens) return;
          await new Promise((r) => setTimeout(r, 25));
        }
        throw new Error(`Workspace did not reach online state (openCount=${openCount}).`);
      };

      await waitOnline(1);
      handles[0]?.close();
      await waitOnline(2);
      assert.equal(ws.state.connectionState, "online");
      assert.equal(ws.state.reconnectAttempt, 0);
      return { openCount };
    } finally {
      ws.dispose();
    }
  });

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
