import { createInterface } from "node:readline/promises";
import type { AgentReasoningEffort, AttachmentSummary } from "@openbot/contracts/ipc";
import { Effect, Result } from "effect";
import {
  createCloudInvite,
  listCloudHosts,
  listCloudInvites,
  listCloudMembers,
  logoutAccountSession,
  readAccountSession,
  startAccountEmailSignIn,
  verifyAccountEmailCode,
} from "./account-client";
import {
  booleanFlag,
  helpText,
  numberFlag,
  type ParsedCliArgs,
  parseCliArgs,
  requiredStringFlag,
  stringFlag,
} from "./args";
import { CliConfigStore, type CliConfigStoreApi, type ResolvedServerTarget } from "./config-store";
import { CliUsageError, formatCliError } from "./errors";
import {
  addTeamServerWithToken,
  CLI_APP_VERSION,
  type ConnectedTeamSession,
  compatibilitySummary,
  connectToTeamServer,
  joinTeamServerWithInvite,
  loginToTeamServer,
} from "./team-http-client";
import { colorsEnabled, padPlainEnd, sanitizeTerminalText, style, truncatePlain } from "./terminal-safety";
import { type CliReadableStream, type CliWritableStream, runInteractiveTui } from "./tui/controller";
import { renderMarkdownLines } from "./tui/markdown";
import {
  CliWorkspaceSession,
  isVisibleConversationMessage,
  matchAgentByQuery,
  matchChannelByQuery,
} from "./workspace-session";

export interface CliIoStreams {
  stdin: CliReadableStream;
  stdout: CliWritableStream;
  stderr: CliWritableStream;
}

function writeLine(stream: CliWritableStream, text = ""): void {
  stream.write(`${text}\n`);
}

function writeJson(stream: CliWritableStream, value: unknown): void {
  stream.write(`${JSON.stringify(value, null, 2)}\n`);
}

function isReasoningEffort(value: string): value is AgentReasoningEffort {
  return value === "low" || value === "medium" || value === "high" || value === "xhigh";
}

async function runEffectBoundary<A, E>(operation: Effect.Effect<A, E>): Promise<A> {
  const result = await Effect.runPromise(Effect.result(operation));
  if (Result.isFailure(result)) {
    throw result.failure;
  }
  return result.success;
}

async function readPipedStdin(stdin: CliReadableStream): Promise<string> {
  if (stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}

async function promptLine(io: CliIoStreams, promptText: string): Promise<string> {
  if (io.stdin !== process.stdin || io.stderr !== process.stderr) {
    io.stderr.write(promptText);
    return readPipedStdin(io.stdin);
  }
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return (await rl.question(promptText)).trim();
  } finally {
    rl.close();
  }
}

async function resolveAndConnect(store: CliConfigStoreApi, args: ParsedCliArgs): Promise<ConnectedTeamSession> {
  const target: ResolvedServerTarget = await runEffectBoundary(
    store.resolveTarget({
      serverSelector: stringFlag(args, "server"),
      url: stringFlag(args, "url"),
      token: stringFlag(args, "token"),
      useDev: booleanFlag(args, "dev"),
    }),
  );
  return runEffectBoundary(connectToTeamServer(target));
}

function renderTable(
  stdout: CliWritableStream,
  headers: readonly string[],
  rows: ReadonlyArray<readonly string[]>,
  color: boolean,
): void {
  const widths = headers.map((header, colIdx) => {
    let max = header.length;
    for (const row of rows) {
      const cell = row[colIdx] ?? "";
      if (cell.length > max) max = cell.length;
    }
    return Math.min(44, max);
  });

  const headerLine = headers
    .map((header, idx) => style.bold(padPlainEnd(header, widths[idx] ?? header.length), color))
    .join("  ");
  writeLine(stdout, headerLine);
  writeLine(stdout, style.dim(widths.map((w) => "─".repeat(w)).join("  "), color));
  for (const row of rows) {
    const line = headers.map((_, idx) => padPlainEnd(row[idx] ?? "", widths[idx] ?? 10)).join("  ");
    writeLine(stdout, line);
  }
}

async function handleServerCommand(
  store: CliConfigStoreApi,
  sub: string,
  rest: readonly string[],
  args: ParsedCliArgs,
  io: CliIoStreams,
  color: boolean,
): Promise<void> {
  const asJson = booleanFlag(args, "json");

  switch (sub) {
    case "list":
    case "ls":
    case "": {
      const [config, dev] = await Promise.all([
        runEffectBoundary(store.load()),
        runEffectBoundary(store.readDevServer()),
      ]);
      const publicServers = config.servers.map((srv) => ({
        id: srv.id,
        name: sanitizeTerminalText(srv.name),
        apiUrl: sanitizeTerminalText(srv.apiUrl),
        username: sanitizeTerminalText(srv.username),
        role: srv.role,
        fingerprint: sanitizeTerminalText(srv.fingerprint),
        active: config.activeServerId === srv.id,
      }));
      const devSummary = dev
        ? {
            id: dev.id,
            name: sanitizeTerminalText(dev.name),
            apiUrl: sanitizeTerminalText(dev.apiUrl),
            username: sanitizeTerminalText(dev.username),
            role: dev.role,
            fingerprint: dev.fingerprint ? sanitizeTerminalText(dev.fingerprint) : null,
          }
        : null;

      if (asJson) {
        writeJson(io.stdout, { servers: publicServers, devServer: devSummary });
        return;
      }
      if (publicServers.length === 0 && !devSummary) {
        writeLine(io.stdout, "No saved servers. Add one with `openbot server login` or `openbot server add`.");
        return;
      }
      if (publicServers.length > 0) {
        renderTable(
          io.stdout,
          ["ACTIVE", "NAME", "ID", "ROLE", "USER", "URL"],
          publicServers.map((srv) => [
            srv.active ? "*" : "",
            srv.name,
            srv.id.slice(0, 12),
            srv.role,
            srv.username,
            srv.apiUrl,
          ]),
          color,
        );
      }
      if (devSummary) {
        writeLine(
          io.stdout,
          `${style.cyan("Local Dev Host:", color)} ${devSummary.name} (${devSummary.apiUrl}) — pass --dev to use`,
        );
      }
      return;
    }
    case "login": {
      const url = requiredStringFlag(args, "url");
      const username = requiredStringFlag(args, "username");
      const password = stringFlag(args, "password") ?? (await promptLine(io, "Password: "));
      if (!password) throw new CliUsageError({ message: "Missing --password." });
      const saved = await runEffectBoundary(
        loginToTeamServer({
          url,
          username,
          password,
          alias: stringFlag(args, "name"),
        }),
      );
      await runEffectBoundary(store.upsertServer(saved, true));
      if (asJson) {
        writeJson(io.stdout, {
          id: saved.id,
          name: sanitizeTerminalText(saved.name),
          apiUrl: sanitizeTerminalText(saved.apiUrl),
          username: sanitizeTerminalText(saved.username),
          role: saved.role,
          fingerprint: sanitizeTerminalText(saved.fingerprint),
        });
      } else {
        writeLine(
          io.stdout,
          `${style.green("✓", color)} Signed in to ${style.bold(sanitizeTerminalText(saved.name), color)} (${sanitizeTerminalText(saved.apiUrl)}) as ${sanitizeTerminalText(saved.username)} (${saved.role}).`,
        );
      }
      return;
    }
    case "join": {
      const url = requiredStringFlag(args, "url");
      const inviteToken = requiredStringFlag(args, "invite");
      const username = requiredStringFlag(args, "username");
      const password = stringFlag(args, "password") ?? (await promptLine(io, "Password: "));
      if (!password) throw new CliUsageError({ message: "Missing --password." });
      const joined = await runEffectBoundary(
        joinTeamServerWithInvite({
          url,
          inviteToken,
          username,
          password,
          alias: stringFlag(args, "name"),
        }),
      );
      await runEffectBoundary(store.upsertServer(joined, true));
      if (asJson) {
        writeJson(io.stdout, {
          id: joined.id,
          name: sanitizeTerminalText(joined.name),
          apiUrl: sanitizeTerminalText(joined.apiUrl),
          username: sanitizeTerminalText(joined.username),
          role: joined.role,
          fingerprint: sanitizeTerminalText(joined.fingerprint),
        });
      } else {
        writeLine(
          io.stdout,
          `${style.green("✓", color)} Joined ${style.bold(sanitizeTerminalText(joined.name), color)} as ${sanitizeTerminalText(joined.username)} (${joined.role}).`,
        );
      }
      return;
    }
    case "add": {
      const url = requiredStringFlag(args, "url");
      const sessionToken = requiredStringFlag(args, "token");
      const saved = await runEffectBoundary(
        addTeamServerWithToken({
          url,
          sessionToken,
          alias: stringFlag(args, "name"),
        }),
      );
      await runEffectBoundary(store.upsertServer(saved, true));
      if (asJson) {
        writeJson(io.stdout, {
          id: saved.id,
          name: sanitizeTerminalText(saved.name),
          apiUrl: sanitizeTerminalText(saved.apiUrl),
          username: sanitizeTerminalText(saved.username),
          role: saved.role,
          fingerprint: sanitizeTerminalText(saved.fingerprint),
        });
      } else {
        writeLine(
          io.stdout,
          `${style.green("✓", color)} Added server ${style.bold(sanitizeTerminalText(saved.name), color)} (${sanitizeTerminalText(saved.apiUrl)}).`,
        );
      }
      return;
    }
    case "dev": {
      const dev = await runEffectBoundary(store.readDevServer());
      if (!dev?.fingerprint || !dev.publicKey) {
        throw new CliUsageError({
          message: "No local OpenBot dev host connection file found. Start dev host with `bun run dev:test-client`.",
        });
      }
      await runEffectBoundary(
        store.upsertServer(
          {
            id: dev.id,
            name: dev.name,
            apiUrl: dev.apiUrl,
            sessionToken: dev.sessionToken,
            username: dev.username,
            role: dev.role,
            fingerprint: dev.fingerprint,
            publicKey: dev.publicKey,
            addedAt: new Date().toISOString(),
          },
          true,
        ),
      );
      if (asJson) {
        writeJson(io.stdout, {
          id: dev.id,
          name: sanitizeTerminalText(dev.name),
          apiUrl: sanitizeTerminalText(dev.apiUrl),
          username: sanitizeTerminalText(dev.username),
          role: dev.role,
        });
      } else {
        writeLine(
          io.stdout,
          `${style.green("✓", color)} Linked local dev server ${style.bold(sanitizeTerminalText(dev.name), color)} (${sanitizeTerminalText(dev.apiUrl)}).`,
        );
      }
      return;
    }
    case "use": {
      const selector = rest[0];
      if (!selector) throw new CliUsageError({ message: "Usage: openbot server use <name|id>" });
      const selected = await runEffectBoundary(store.selectServer(selector));
      writeLine(io.stdout, `Active server set to ${sanitizeTerminalText(selected.name)} (${selected.id}).`);
      return;
    }
    case "remove":
    case "rm": {
      const selector = rest[0];
      if (!selector) throw new CliUsageError({ message: "Usage: openbot server remove <name|id>" });
      const removed = await runEffectBoundary(store.removeServer(selector));
      writeLine(io.stdout, `Removed server ${sanitizeTerminalText(removed.name)} (${removed.id}).`);
      return;
    }
    case "status": {
      const session = await resolveAndConnect(store, args);
      const summary = compatibilitySummary(session);
      const payload = {
        serverId: session.identity.serverId,
        serverName: sanitizeTerminalText(session.identity.serverName),
        apiUrl: sanitizeTerminalText(session.target.apiUrl),
        fingerprint: sanitizeTerminalText(session.identity.fingerprint),
        hostVersion: sanitizeTerminalText(session.compatibility.appVersion),
        negotiatedProtocol: session.compatibility.negotiatedProtocol,
        capabilityCount: summary.capabilities.length,
        member: {
          id: session.member.id,
          username: sanitizeTerminalText(session.member.username),
          role: session.member.role,
        },
      };
      if (asJson) {
        writeJson(io.stdout, payload);
      } else {
        writeLine(io.stdout, `${style.bold("Server:", color)} ${payload.serverName} (online)`);
        writeLine(io.stdout, `${style.bold("URL:", color)} ${payload.apiUrl}`);
        writeLine(io.stdout, `${style.bold("Host Version:", color)} ${payload.hostVersion}`);
        writeLine(
          io.stdout,
          `${style.bold("Protocol:", color)} v${payload.negotiatedProtocol} (${payload.capabilityCount} capabilities)`,
        );
        writeLine(io.stdout, `${style.bold("Member:", color)} ${payload.member.username} (${payload.member.role})`);
        writeLine(io.stdout, `${style.bold("Fingerprint:", color)} ${payload.fingerprint}`);
      }
      return;
    }
    default:
      throw new CliUsageError({ message: `Unknown server subcommand "${sub}".` });
  }
}

async function handleAuthCommand(
  store: CliConfigStoreApi,
  sub: string,
  args: ParsedCliArgs,
  io: CliIoStreams,
  color: boolean,
): Promise<void> {
  const asJson = booleanFlag(args, "json");
  switch (sub) {
    case "login": {
      const email = stringFlag(args, "email") ?? (await promptLine(io, "Email: "));
      if (!email) throw new CliUsageError({ message: "Missing --email." });
      const apiUrl = stringFlag(args, "api-url");
      const challenge = await runEffectBoundary(startAccountEmailSignIn(email, apiUrl));
      const providedCode =
        stringFlag(args, "code") ??
        challenge.developmentCode ??
        (await promptLine(io, `Verification code sent to ${sanitizeTerminalText(email)}: `));
      if (!providedCode) throw new CliUsageError({ message: "Missing verification code." });
      const account = await runEffectBoundary(
        verifyAccountEmailCode(store, {
          challengeId: challenge.challengeId,
          code: providedCode,
          apiUrl,
        }),
      );
      if (asJson) {
        writeJson(io.stdout, {
          apiUrl: sanitizeTerminalText(account.apiUrl),
          user: {
            id: account.user.id,
            email: sanitizeTerminalText(account.user.email),
            name: account.user.name ? sanitizeTerminalText(account.user.name) : null,
          },
        });
      } else {
        writeLine(
          io.stdout,
          `${style.green("✓", color)} Signed in to OpenBot Cloud as ${style.bold(sanitizeTerminalText(account.user.email), color)}.`,
        );
      }
      return;
    }
    case "status":
    case "whoami":
    case "": {
      const config = await runEffectBoundary(store.load());
      if (!config.account) {
        if (asJson) writeJson(io.stdout, { signedIn: false, user: null });
        else writeLine(io.stdout, "Account: signed out");
        return;
      }
      const liveUser = await runEffectBoundary(readAccountSession(config.account)).catch(
        () => config.account?.user ?? null,
      );
      if (!liveUser) {
        if (asJson) writeJson(io.stdout, { signedIn: false, user: null });
        else writeLine(io.stdout, "Account: session expired (run `openbot auth login`)");
        return;
      }
      if (asJson) {
        writeJson(io.stdout, {
          signedIn: true,
          apiUrl: sanitizeTerminalText(config.account.apiUrl),
          user: {
            id: liveUser.id,
            email: sanitizeTerminalText(liveUser.email),
            name: liveUser.name ? sanitizeTerminalText(liveUser.name) : null,
          },
        });
      } else {
        writeLine(io.stdout, `Account: ${sanitizeTerminalText(liveUser.email)}`);
        writeLine(io.stdout, `Service: ${sanitizeTerminalText(config.account.apiUrl)}`);
      }
      return;
    }
    case "logout": {
      const ended = await runEffectBoundary(logoutAccountSession(store));
      writeLine(io.stdout, ended ? "Signed out of OpenBot Cloud." : "Already signed out.");
      return;
    }
    default:
      throw new CliUsageError({ message: `Unknown auth subcommand "${sub}".` });
  }
}

async function handleCloudCommand(
  store: CliConfigStoreApi,
  sub: string,
  rest: readonly string[],
  args: ParsedCliArgs,
  io: CliIoStreams,
  color: boolean,
): Promise<void> {
  const asJson = booleanFlag(args, "json");
  switch (sub) {
    case "hosts":
    case "": {
      const hosts = await runEffectBoundary(listCloudHosts(store));
      if (asJson) {
        writeJson(io.stdout, hosts);
        return;
      }
      if (hosts.length === 0) {
        writeLine(io.stdout, "No cloud hosts registered on this account.");
        return;
      }
      renderTable(
        io.stdout,
        ["NAME", "HOST ID", "ROLE", "HOSTED"],
        hosts.map((host) => [
          sanitizeTerminalText(host.name),
          sanitizeTerminalText(host.hostId),
          host.role,
          host.hosted ? "yes" : "no",
        ]),
        color,
      );
      return;
    }
    case "members": {
      const hostId = rest[0];
      if (!hostId) throw new CliUsageError({ message: "Usage: openbot cloud members <hostId>" });
      const members = await runEffectBoundary(listCloudMembers(store, hostId));
      if (asJson) {
        writeJson(io.stdout, members);
        return;
      }
      renderTable(
        io.stdout,
        ["EMAIL", "NAME", "ROLE", "STATUS"],
        members.map((m) => [sanitizeTerminalText(m.email), sanitizeTerminalText(m.name ?? "-"), m.role, m.status]),
        color,
      );
      return;
    }
    case "invites": {
      const hostId = rest[0];
      if (!hostId) throw new CliUsageError({ message: "Usage: openbot cloud invites <hostId>" });
      const invites = await runEffectBoundary(listCloudInvites(store, hostId));
      if (asJson) {
        writeJson(io.stdout, invites);
        return;
      }
      renderTable(
        io.stdout,
        ["INVITE ID", "ROLE", "EMAIL", "USES", "PERMANENT"],
        invites.map((inv) => [
          sanitizeTerminalText(inv.inviteId),
          inv.role,
          sanitizeTerminalText(inv.email ?? "*"),
          String(inv.useCount),
          inv.permanent ? "yes" : "no",
        ]),
        color,
      );
      return;
    }
    case "invite": {
      const hostId = rest[0];
      if (!hostId) throw new CliUsageError({ message: "Usage: openbot cloud invite <hostId> [--role member|admin]" });
      const roleFlag = stringFlag(args, "role") ?? "member";
      if (roleFlag !== "admin" && roleFlag !== "member") {
        throw new CliUsageError({ message: "--role must be member or admin." });
      }
      const created = await runEffectBoundary(
        createCloudInvite(store, {
          hostId,
          role: roleFlag,
          permanent: booleanFlag(args, "permanent"),
        }),
      );
      if (asJson) {
        writeJson(io.stdout, created);
      } else {
        writeLine(io.stdout, `Invite ID: ${sanitizeTerminalText(created.inviteId)}`);
        writeLine(io.stdout, `Invite URL: ${sanitizeTerminalText(created.inviteUrl)}`);
      }
      return;
    }
    default:
      throw new CliUsageError({ message: `Unknown cloud subcommand "${sub}".` });
  }
}

async function handleAgentsCommand(
  store: CliConfigStoreApi,
  sub: string,
  rest: readonly string[],
  args: ParsedCliArgs,
  io: CliIoStreams,
  color: boolean,
): Promise<void> {
  const asJson = booleanFlag(args, "json");
  const session = await resolveAndConnect(store, args);
  const ws = new CliWorkspaceSession(session);
  try {
    await ws.refreshWorkspace();
    switch (sub) {
      case "list":
      case "ls":
      case "": {
        if (asJson) {
          writeJson(
            io.stdout,
            ws.state.agents.map((agent) => ({
              ...agent,
              unreadCount: ws.state.unreadByAgent[agent.id] ?? 0,
            })),
          );
          return;
        }
        if (ws.state.agents.length === 0) {
          writeLine(
            io.stdout,
            "No agents found on this server. Create one with `openbot agents create --name <name>`.",
          );
          return;
        }
        renderTable(
          io.stdout,
          ["NAME", "ID", "MODEL", "UNREAD", "PREVIEW"],
          ws.state.agents.map((agent) => [
            sanitizeTerminalText(agent.name),
            agent.id.slice(0, 12),
            sanitizeTerminalText(`${agent.provider}/${agent.model}`),
            String(ws.state.unreadByAgent[agent.id] ?? 0),
            truncatePlain(agent.preview || "-", 36),
          ]),
          color,
        );
        return;
      }
      case "models": {
        const { models, status } = await ws.listModelCatalog();
        const availableSet: ReadonlySet<string> = new Set(
          (status?.providers ?? []).filter((p) => p.state === "available").map((p) => p.id),
        );
        if (asJson) {
          writeJson(io.stdout, {
            models,
            providers: status?.providers ?? [],
          });
          return;
        }
        if (models.length === 0) {
          writeLine(io.stdout, "No models advertised by this server.");
          return;
        }
        renderTable(
          io.stdout,
          ["READY", "PROVIDER", "MODEL ID", "NAME", "EFFORT"],
          models.map((m) => [
            availableSet.has(m.provider) ? "yes" : "no",
            sanitizeTerminalText(m.provider),
            sanitizeTerminalText(m.id),
            truncatePlain(m.name || m.id, 30),
            m.defaultReasoningEffort,
          ]),
          color,
        );
        return;
      }
      case "model": {
        const query = rest[0];
        const modelSpec = rest[1];
        if (!query) {
          throw new CliUsageError({
            message: "Usage: openbot agents model <agent> <provider/model> [--effort low|medium|high|xhigh] [--fast]",
          });
        }
        const agent = matchAgentByQuery(ws.state.agents, query);
        if (!agent) throw new CliUsageError({ message: `Agent "${query}" was not found.` });

        let provider = stringFlag(args, "provider");
        let model = stringFlag(args, "model");
        if (modelSpec) {
          const slash = modelSpec.indexOf("/");
          if (slash <= 0) {
            throw new CliUsageError({ message: `Expected <provider/model>, got "${modelSpec}".` });
          }
          provider = modelSpec.slice(0, slash);
          model = modelSpec.slice(slash + 1);
        }
        const effortRaw = stringFlag(args, "effort");
        if (effortRaw !== undefined && !isReasoningEffort(effortRaw)) {
          throw new CliUsageError({ message: "--effort must be low, medium, high, or xhigh." });
        }
        const fastFlag = args.flags.has("fast") ? booleanFlag(args, "fast") : undefined;

        await ws.updateAgentModel({
          agentId: agent.id,
          provider,
          model,
          reasoningEffort: effortRaw,
          fastMode: fastFlag,
        });
        const updated = ws.state.agents.find((a) => a.id === agent.id) ?? agent;
        if (asJson) {
          writeJson(io.stdout, {
            agentId: updated.id,
            provider: updated.provider,
            model: updated.model,
            reasoningEffort: updated.reasoningEffort,
            fastMode: fastFlag ?? null,
          });
        } else {
          writeLine(
            io.stdout,
            `${style.green("✓", color)} Updated ${sanitizeTerminalText(updated.name)} -> ${sanitizeTerminalText(`${updated.provider}/${updated.model}`)} (${updated.reasoningEffort}).`,
          );
        }
        return;
      }
      case "compact": {
        const query = rest[0];
        if (!query) throw new CliUsageError({ message: "Usage: openbot agents compact <agent> [--thread <taskId>]" });
        const agent = matchAgentByQuery(ws.state.agents, query);
        if (!agent) throw new CliUsageError({ message: `Agent "${query}" was not found.` });
        const taskId = stringFlag(args, "thread") ?? null;
        await ws.compactContext(agent.id, taskId);
        if (asJson) {
          writeJson(io.stdout, { compacted: true, agentId: agent.id, taskId });
        } else {
          writeLine(io.stdout, `${style.green("✓", color)} Compacted context for ${sanitizeTerminalText(agent.name)}.`);
        }
        return;
      }
      case "info": {
        const query = rest[0];
        if (!query) throw new CliUsageError({ message: "Usage: openbot agents info <agent>" });
        const agent = matchAgentByQuery(ws.state.agents, query);
        if (!agent) throw new CliUsageError({ message: `Agent "${query}" was not found.` });
        const [skills, threads] = await Promise.all([
          ws.listSkills(agent.id).catch(() => []),
          ws.loadAgentThreads(agent.id).catch(() => []),
        ]);
        if (asJson) {
          writeJson(io.stdout, { agent, skills, threads });
          return;
        }
        writeLine(io.stdout, `${style.bold("Name:", color)} ${sanitizeTerminalText(agent.name)}`);
        writeLine(io.stdout, `${style.bold("ID:", color)} ${agent.id}`);
        writeLine(
          io.stdout,
          `${style.bold("Provider/Model:", color)} ${sanitizeTerminalText(`${agent.provider}/${agent.model}`)} (${agent.reasoningEffort})`,
        );
        writeLine(io.stdout, `${style.bold("Description:", color)} ${sanitizeTerminalText(agent.description || "-")}`);
        writeLine(io.stdout, `${style.bold("Skills:", color)} ${skills.length}`);
        writeLine(io.stdout, `${style.bold("Side Threads:", color)} ${threads.length}`);
        return;
      }
      case "create": {
        const name = stringFlag(args, "name") ?? rest[0];
        if (!name?.trim()) throw new CliUsageError({ message: "Usage: openbot agents create --name <name>" });
        const created = await ws.createAgent({
          name,
          description: stringFlag(args, "purpose") ?? stringFlag(args, "description"),
          provider: stringFlag(args, "provider"),
          model: stringFlag(args, "model"),
        });
        if (asJson) {
          writeJson(io.stdout, created);
        } else {
          writeLine(
            io.stdout,
            `${style.green("✓", color)} Created agent ${style.bold(sanitizeTerminalText(created.name), color)} (${created.id}).`,
          );
        }
        return;
      }
      case "clear": {
        const query = rest[0];
        if (!query) throw new CliUsageError({ message: "Usage: openbot agents clear <agent>" });
        const agent = matchAgentByQuery(ws.state.agents, query);
        if (!agent) throw new CliUsageError({ message: `Agent "${query}" was not found.` });
        await ws.clearContext(agent.id);
        writeLine(io.stdout, `Cleared context for ${sanitizeTerminalText(agent.name)}.`);
        return;
      }
      case "delete":
      case "rm": {
        const query = rest[0];
        if (!query) throw new CliUsageError({ message: "Usage: openbot agents delete <agent>" });
        const agent = matchAgentByQuery(ws.state.agents, query);
        if (!agent) throw new CliUsageError({ message: `Agent "${query}" was not found.` });
        await ws.deleteAgentById(agent.id);
        writeLine(io.stdout, `Deleted agent ${sanitizeTerminalText(agent.name)} (${agent.id}).`);
        return;
      }
      default:
        throw new CliUsageError({ message: `Unknown agents subcommand "${sub}".` });
    }
  } finally {
    ws.dispose();
  }
}

async function handleChatCommand(
  store: CliConfigStoreApi,
  rest: readonly string[],
  args: ParsedCliArgs,
  io: CliIoStreams,
  color: boolean,
): Promise<void> {
  const agentQuery = rest[0] ?? stringFlag(args, "agent");
  if (!agentQuery) {
    throw new CliUsageError({ message: "Usage: openbot chat <agent> [message] [--file <path>]" });
  }
  const messageArg = rest.slice(1).join(" ").trim();
  const piped = messageArg.length === 0 ? await readPipedStdin(io.stdin) : "";
  const fullText = messageArg || piped;
  const filePaths = args.multiFlags.get("file") ?? [];

  const session = await resolveAndConnect(store, args);
  const ws = new CliWorkspaceSession(session);
  try {
    await ws.refreshWorkspace();
    const agent = matchAgentByQuery(ws.state.agents, agentQuery);
    if (!agent) throw new CliUsageError({ message: `Agent "${agentQuery}" was not found.` });

    if (!fullText && filePaths.length === 0) {
      if (io.stdin.isTTY && io.stdout.isTTY) {
        await runInteractiveTui(ws, { initialAgentQuery: agent.id, stdin: io.stdin, stdout: io.stdout });
        return;
      }
      throw new CliUsageError({ message: "Provide a message argument, --file <path>, or pipe text via stdin." });
    }

    const asJson = booleanFlag(args, "json");
    const noWait = booleanFlag(args, "no-wait");
    const startNewThread = booleanFlag(args, "new-thread");
    const explicitTaskId = stringFlag(args, "thread") ?? null;

    if (noWait) {
      const sent = await ws.sendAgentMessage(agent.id, fullText, {
        taskId: explicitTaskId,
        startNewThread,
        filePaths,
      });
      if (asJson) {
        writeJson(io.stdout, {
          queued: true,
          agentId: agent.id,
          taskId: sent.taskId,
          attachments: sent.attachments,
        });
      } else {
        writeLine(io.stdout, `Sent message to ${sanitizeTerminalText(agent.name)}.`);
      }
      return;
    }

    const baselineSnapshot = startNewThread
      ? null
      : await ws.readConversationSnapshot(agent.id, explicitTaskId).catch(() => null);
    const knownAssistantIds = new Set(
      (baselineSnapshot?.messages ?? []).filter((m) => m.author !== "user").map((m) => m.id),
    );

    let activeTaskId: string | null = explicitTaskId;
    let streamedAnyDelta = false;
    let finishedReplyText = "";
    let uploadedSummaries: AttachmentSummary[] = [];

    const replyPromise = new Promise<{ taskId: string | null; reply: string }>((resolve, reject) => {
      let streamHandle: ReturnType<ConnectedTeamSession["openEventStream"]> | null = null;
      let settled = false;
      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        streamHandle?.close();
        reject(new Error("Timed out waiting for agent turn completion."));
      }, 180_000);

      const finish = async () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        streamHandle?.close();
        try {
          const finalSnap = await ws.readConversationSnapshot(agent.id, activeTaskId);
          const freshReplies = finalSnap.messages.filter(
            (m) => isVisibleConversationMessage(m) && m.author !== "user" && !knownAssistantIds.has(m.id),
          );
          const text =
            freshReplies.map((m) => m.text).join("\n\n") ||
            finishedReplyText ||
            (finalSnap.messages.filter((m) => m.author !== "user").at(-1)?.text ?? "");
          resolve({ taskId: activeTaskId, reply: text });
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      };

      streamHandle = session.openEventStream({
        onOpen: () => {
          void ws
            .sendAgentMessage(agent.id, fullText, {
              taskId: explicitTaskId,
              startNewThread,
              filePaths,
            })
            .then((sent) => {
              uploadedSummaries = sent.attachments;
              if (sent.taskId) activeTaskId = sent.taskId;
            })
            .catch((sendErr: unknown) => {
              if (settled) return;
              settled = true;
              clearTimeout(timeout);
              streamHandle?.close();
              reject(sendErr instanceof Error ? sendErr : new Error(String(sendErr)));
            });
        },
        onEvent: (event) => {
          if (
            event.type === "conversation-delta" &&
            event.agentId === agent.id &&
            activeTaskId === null &&
            !startNewThread
          ) {
            const cleanDelta = sanitizeTerminalText(event.delta, true);
            finishedReplyText += event.delta;
            streamedAnyDelta = true;
            if (!asJson) io.stdout.write(cleanDelta);
            return;
          }
          if (
            event.type === "agent-task-conversation-delta" &&
            event.agentId === agent.id &&
            (activeTaskId === null || event.taskId === activeTaskId)
          ) {
            const cleanDelta = sanitizeTerminalText(event.delta, true);
            finishedReplyText += event.delta;
            streamedAnyDelta = true;
            if (!asJson) io.stdout.write(cleanDelta);
            return;
          }
          if (event.type === "turn-progress" && event.agentId === agent.id && !asJson && io.stderr.isTTY) {
            const act = event.activity ? `[${sanitizeTerminalText(event.activity)}] ` : "";
            writeLine(io.stderr, style.dim(`  ⟳ ${act}${sanitizeTerminalText(event.detail)}`, color));
            return;
          }
          if (
            event.type === "turn-completed" &&
            event.agentId === agent.id &&
            activeTaskId === null &&
            !event.continues
          ) {
            void finish();
            return;
          }
          if (
            event.type === "thread-turn-completed" &&
            event.turn.agentId === agent.id &&
            (activeTaskId === null || event.taskId === activeTaskId) &&
            !event.turn.continues
          ) {
            activeTaskId = event.taskId;
            void finish();
          }
        },
        onError: (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          streamHandle?.close();
          reject(err);
        },
      });
    });

    const outcome = await replyPromise;
    if (asJson) {
      writeJson(io.stdout, {
        agentId: agent.id,
        agentName: sanitizeTerminalText(agent.name),
        taskId: outcome.taskId,
        attachments: uploadedSummaries,
        reply: sanitizeTerminalText(outcome.reply, true),
      });
    } else if (streamedAnyDelta) {
      if (!outcome.reply.endsWith("\n")) writeLine(io.stdout, "");
    } else if (outcome.reply) {
      const cols = io.stdout.columns && io.stdout.columns > 20 ? io.stdout.columns - 2 : 90;
      for (const line of renderMarkdownLines(outcome.reply, cols, color)) {
        writeLine(io.stdout, line);
      }
    }
  } finally {
    ws.dispose();
  }
}

async function handleHistoryCommand(
  store: CliConfigStoreApi,
  rest: readonly string[],
  args: ParsedCliArgs,
  io: CliIoStreams,
  color: boolean,
): Promise<void> {
  const agentQuery = rest[0];
  if (!agentQuery) throw new CliUsageError({ message: "Usage: openbot history <agent> [--thread <taskId>]" });
  const limit = numberFlag(args, "limit", 30);
  const taskId = stringFlag(args, "thread") ?? null;
  const asJson = booleanFlag(args, "json");

  const session = await resolveAndConnect(store, args);
  const ws = new CliWorkspaceSession(session);
  try {
    await ws.refreshWorkspace();
    const agent = matchAgentByQuery(ws.state.agents, agentQuery);
    if (!agent) throw new CliUsageError({ message: `Agent "${agentQuery}" was not found.` });
    const snapshot = await ws.readConversationSnapshot(agent.id, taskId);
    const messages = snapshot.messages.filter(isVisibleConversationMessage).slice(-limit);
    if (asJson) {
      writeJson(io.stdout, { agentId: agent.id, taskId, revision: snapshot.revision, messages });
      return;
    }
    if (messages.length === 0) {
      writeLine(io.stdout, "No messages in this conversation.");
      return;
    }
    const cols = io.stdout.columns && io.stdout.columns > 20 ? io.stdout.columns - 2 : 90;
    for (const msg of messages) {
      const label =
        msg.author === "user"
          ? style.bold(style.green("You", color), color)
          : style.bold(style.cyan(sanitizeTerminalText(agent.name), color), color);
      writeLine(io.stdout, `${label} ${style.dim(msg.createdAt, color)}`);
      if (msg.author === "user") {
        writeLine(io.stdout, sanitizeTerminalText(msg.text, true));
      } else {
        for (const line of renderMarkdownLines(msg.text, cols, color)) {
          writeLine(io.stdout, line);
        }
      }
      writeLine(io.stdout, "");
    }
  } finally {
    ws.dispose();
  }
}

async function handleSearchCommand(
  store: CliConfigStoreApi,
  rest: readonly string[],
  args: ParsedCliArgs,
  io: CliIoStreams,
  color: boolean,
): Promise<void> {
  const query = rest.join(" ").trim();
  if (!query) {
    throw new CliUsageError({ message: "Usage: openbot search <query> [--agent <agent>] [--threads] [--limit <n>]" });
  }
  const asJson = booleanFlag(args, "json");
  const includeSideThreads = booleanFlag(args, "threads");
  const limit = numberFlag(args, "limit", 20);
  const agentQuery = stringFlag(args, "agent");

  const session = await resolveAndConnect(store, args);
  const ws = new CliWorkspaceSession(session);
  try {
    await ws.refreshWorkspace();
    let targetAgentId: string | null = null;
    if (agentQuery) {
      const matched = matchAgentByQuery(ws.state.agents, agentQuery);
      if (!matched) throw new CliUsageError({ message: `Agent "${agentQuery}" was not found.` });
      targetAgentId = matched.id;
    }

    const page = await ws.searchMessages(query, {
      agentId: targetAgentId,
      includeSideThreads,
      limit,
    });

    if (asJson) {
      writeJson(io.stdout, page);
      return;
    }
    if (page.results.length === 0) {
      writeLine(io.stdout, `No messages matched "${sanitizeTerminalText(query)}".`);
      return;
    }
    renderTable(
      io.stdout,
      ["AGENT", "SCOPE", "AUTHOR", "SNIPPET"],
      page.results.map((hit) => {
        const agentName = ws.state.agents.find((a) => a.id === hit.agentId)?.name ?? hit.agentId;
        return [
          sanitizeTerminalText(agentName),
          hit.taskId ? `thread:${hit.taskId.slice(0, 10)}` : "main",
          sanitizeTerminalText(hit.author),
          truncatePlain(hit.text.replaceAll("\n", " "), 44),
        ];
      }),
      color,
    );
  } finally {
    ws.dispose();
  }
}

async function handleThreadsCommand(
  store: CliConfigStoreApi,
  sub: string,
  rest: readonly string[],
  args: ParsedCliArgs,
  io: CliIoStreams,
  color: boolean,
): Promise<void> {
  const asJson = booleanFlag(args, "json");
  const session = await resolveAndConnect(store, args);
  const ws = new CliWorkspaceSession(session);
  try {
    await ws.refreshWorkspace();
    const resolveAgent = (query: string | undefined) => {
      if (!query) throw new CliUsageError({ message: "Missing <agent> argument." });
      const found = matchAgentByQuery(ws.state.agents, query);
      if (!found) throw new CliUsageError({ message: `Agent "${query}" was not found.` });
      return found;
    };

    switch (sub) {
      case "list":
      case "ls": {
        const agent = resolveAgent(rest[0]);
        const tasks = await ws.loadAgentThreads(agent.id);
        if (asJson) {
          writeJson(io.stdout, tasks);
          return;
        }
        if (tasks.length === 0) {
          writeLine(io.stdout, `No side threads for ${sanitizeTerminalText(agent.name)}.`);
          return;
        }
        renderTable(
          io.stdout,
          ["THREAD ID", "STATUS", "TITLE", "UPDATED"],
          tasks.map((task) => [
            task.id,
            task.state,
            truncatePlain(task.title || "Untitled", 36),
            sanitizeTerminalText(task.updatedAt),
          ]),
          color,
        );
        return;
      }
      case "start": {
        const agent = resolveAgent(rest[0]);
        const text = rest.slice(1).join(" ").trim();
        const filePaths = args.multiFlags.get("file") ?? [];
        if (!text && filePaths.length === 0) {
          throw new CliUsageError({ message: "Usage: openbot threads start <agent> <text> [--file <path>]" });
        }
        const started = await ws.sendAgentMessage(agent.id, text, { startNewThread: true, filePaths });
        if (asJson) {
          writeJson(io.stdout, { agentId: agent.id, taskId: started.taskId, attachments: started.attachments });
        } else {
          writeLine(
            io.stdout,
            `${style.green("✓", color)} Started thread ${started.taskId ?? ""} on ${sanitizeTerminalText(agent.name)}.`,
          );
        }
        return;
      }
      case "stop":
      case "close":
      case "reopen": {
        const agent = resolveAgent(rest[0]);
        const taskId = rest[1];
        if (!taskId) throw new CliUsageError({ message: `Usage: openbot threads ${sub} <agent> <taskId>` });
        await ws.controlThread(sub, agent.id, taskId);
        writeLine(io.stdout, `Thread ${sanitizeTerminalText(taskId)}: ${sub} completed.`);
        return;
      }
      case "rename": {
        const agent = resolveAgent(rest[0]);
        const taskId = rest[1];
        const title = rest.slice(2).join(" ").trim();
        if (!taskId || !title) {
          throw new CliUsageError({ message: "Usage: openbot threads rename <agent> <taskId> <title>" });
        }
        await ws.renameThread(agent.id, taskId, title);
        writeLine(io.stdout, `Renamed thread ${sanitizeTerminalText(taskId)} to "${sanitizeTerminalText(title)}".`);
        return;
      }
      case "delete":
      case "rm": {
        const agent = resolveAgent(rest[0]);
        const taskId = rest[1];
        if (!taskId) throw new CliUsageError({ message: "Usage: openbot threads delete <agent> <taskId>" });
        await ws.deleteThread(agent.id, taskId);
        writeLine(io.stdout, `Deleted thread ${sanitizeTerminalText(taskId)}.`);
        return;
      }
      default:
        throw new CliUsageError({ message: `Unknown threads subcommand "${sub}".` });
    }
  } finally {
    ws.dispose();
  }
}

async function handleQueueCommand(
  store: CliConfigStoreApi,
  sub: string,
  rest: readonly string[],
  args: ParsedCliArgs,
  io: CliIoStreams,
  color: boolean,
): Promise<void> {
  const asJson = booleanFlag(args, "json");
  const session = await resolveAndConnect(store, args);
  const ws = new CliWorkspaceSession(session);
  try {
    await ws.refreshWorkspace();
    const query = rest[0];
    if (!query) throw new CliUsageError({ message: "Usage: openbot queue <list|interrupt|cancel|steer> <agent>" });
    const agent = matchAgentByQuery(ws.state.agents, query);
    if (!agent) throw new CliUsageError({ message: `Agent "${query}" was not found.` });

    switch (sub) {
      case "list":
      case "ls": {
        const queue = await ws.readQueue(agent.id);
        if (asJson) {
          writeJson(io.stdout, queue);
          return;
        }
        if (queue.deliveries.length === 0) {
          writeLine(io.stdout, `Queue for ${sanitizeTerminalText(agent.name)} is empty.`);
          return;
        }
        renderTable(
          io.stdout,
          ["DELIVERY ID", "STATUS", "POS", "TEXT"],
          queue.deliveries.map((d) => [
            d.id,
            d.status,
            d.position === null ? "-" : String(d.position),
            truncatePlain(d.text, 40),
          ]),
          color,
        );
        return;
      }
      case "interrupt": {
        await ws.interruptTurn(agent.id, stringFlag(args, "turn"));
        writeLine(io.stdout, `Interrupted active turn for ${sanitizeTerminalText(agent.name)}.`);
        return;
      }
      case "cancel": {
        const deliveryId = rest[1];
        if (!deliveryId) throw new CliUsageError({ message: "Usage: openbot queue cancel <agent> <deliveryId>" });
        await ws.cancelQueueItem(agent.id, deliveryId);
        writeLine(io.stdout, `Cancelled queued delivery ${sanitizeTerminalText(deliveryId)}.`);
        return;
      }
      case "steer": {
        const deliveryId = rest[1];
        const turnId = rest[2];
        if (!deliveryId || !turnId) {
          throw new CliUsageError({ message: "Usage: openbot queue steer <agent> <deliveryId> <expectedTurnId>" });
        }
        await ws.steerQueueItem(agent.id, deliveryId, turnId);
        writeLine(
          io.stdout,
          `Steered delivery ${sanitizeTerminalText(deliveryId)} into turn ${sanitizeTerminalText(turnId)}.`,
        );
        return;
      }
      default:
        throw new CliUsageError({ message: `Unknown queue subcommand "${sub}".` });
    }
  } finally {
    ws.dispose();
  }
}

async function handleChannelsCommand(
  store: CliConfigStoreApi,
  sub: string,
  rest: readonly string[],
  args: ParsedCliArgs,
  io: CliIoStreams,
  color: boolean,
): Promise<void> {
  const asJson = booleanFlag(args, "json");
  const session = await resolveAndConnect(store, args);
  const ws = new CliWorkspaceSession(session);
  try {
    await ws.refreshWorkspace();
    switch (sub) {
      case "list":
      case "ls":
      case "": {
        if (asJson) {
          writeJson(io.stdout, ws.state.channels);
          return;
        }
        if (ws.state.channels.length === 0) {
          writeLine(io.stdout, "No channels on this server.");
          return;
        }
        renderTable(
          io.stdout,
          ["CHANNEL", "ID", "MEMBERS", "ACTIVE TASKS", "UNREAD"],
          ws.state.channels.map((ch) => [
            `#${sanitizeTerminalText(ch.name)}`,
            ch.id.slice(0, 12),
            String(ch.members.length),
            String(ch.activeTasks),
            String(ch.unreadCount),
          ]),
          color,
        );
        return;
      }
      case "read": {
        const query = rest[0];
        if (!query) throw new CliUsageError({ message: "Usage: openbot channels read <channel>" });
        const channel = matchChannelByQuery(ws.state.channels, query);
        if (!channel) throw new CliUsageError({ message: `Channel "${query}" was not found.` });
        await ws.openChannel(channel.id);
        const openView = ws.state.activeView?.kind === "channel" ? ws.state.activeView : null;
        if (asJson) {
          writeJson(io.stdout, {
            channelId: channel.id,
            name: channel.name,
            messages: openView?.messages ?? [],
            tasks: openView?.tasks ?? [],
          });
          return;
        }
        for (const msg of openView?.messages ?? []) {
          writeLine(
            io.stdout,
            `${style.bold(sanitizeTerminalText(msg.author.name || msg.author.kind), color)} ${style.dim(msg.message.createdAt, color)}`,
          );
          writeLine(io.stdout, sanitizeTerminalText(msg.message.text, true));
          writeLine(io.stdout, "");
        }
        return;
      }
      case "send": {
        const query = rest[0];
        const text = rest.slice(1).join(" ").trim();
        const filePaths = args.multiFlags.get("file") ?? [];
        if (!query || (!text && filePaths.length === 0)) {
          throw new CliUsageError({ message: "Usage: openbot channels send <channel> <text> [--file <path>]" });
        }
        const channel = matchChannelByQuery(ws.state.channels, query);
        if (!channel) throw new CliUsageError({ message: `Channel "${query}" was not found.` });
        await ws.sendChannelMessage(channel.id, text, filePaths);
        if (asJson) writeJson(io.stdout, { sent: true, channelId: channel.id });
        else writeLine(io.stdout, `${style.green("✓", color)} Sent message to #${sanitizeTerminalText(channel.name)}.`);
        return;
      }
      case "create": {
        const name = requiredStringFlag(args, "name");
        const membersRaw = requiredStringFlag(args, "members");
        const memberQueries = membersRaw
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean);
        const resolvedIds = memberQueries.map((mq) => {
          const found = matchAgentByQuery(ws.state.agents, mq);
          if (!found) throw new CliUsageError({ message: `Member agent "${mq}" was not found.` });
          return found.id;
        });
        const uniqueIds = [...new Set(resolvedIds)];
        if (uniqueIds.length === 0) throw new CliUsageError({ message: "Provide at least one member agent." });
        const leadQuery = stringFlag(args, "lead");
        const leadAgent = leadQuery ? matchAgentByQuery(ws.state.agents, leadQuery) : undefined;
        const channelId = await ws.createChannel({
          name,
          title: stringFlag(args, "title") ?? "",
          instructions: stringFlag(args, "instructions") ?? "",
          members: uniqueIds.map((agentId) => ({ agentId })),
          leadAgentId: leadAgent && uniqueIds.includes(leadAgent.id) ? leadAgent.id : (uniqueIds[0] ?? null),
        });
        if (asJson) writeJson(io.stdout, { channelId, name });
        else
          writeLine(
            io.stdout,
            `${style.green("✓", color)} Created channel #${sanitizeTerminalText(name)} (${channelId}).`,
          );
        return;
      }
      default:
        throw new CliUsageError({ message: `Unknown channels subcommand "${sub}".` });
    }
  } finally {
    ws.dispose();
  }
}

async function handleRoutinesCommand(
  store: CliConfigStoreApi,
  sub: string,
  rest: readonly string[],
  args: ParsedCliArgs,
  io: CliIoStreams,
  color: boolean,
): Promise<void> {
  const asJson = booleanFlag(args, "json");
  const agentQuery = rest[0];
  if (!agentQuery) {
    throw new CliUsageError({ message: "Usage: openbot routines <list|test|delete> <agent> [routineId]" });
  }
  const session = await resolveAndConnect(store, args);
  const ws = new CliWorkspaceSession(session);
  try {
    await ws.refreshWorkspace();
    const agent = matchAgentByQuery(ws.state.agents, agentQuery);
    if (!agent) throw new CliUsageError({ message: `Agent "${agentQuery}" was not found.` });

    switch (sub) {
      case "list":
      case "ls": {
        const routines = await ws.listRoutines(agent.id);
        if (asJson) {
          writeJson(io.stdout, routines);
          return;
        }
        if (routines.length === 0) {
          writeLine(io.stdout, `No routines scheduled for ${sanitizeTerminalText(agent.name)}.`);
          return;
        }
        renderTable(
          io.stdout,
          ["ROUTINE ID", "ACTIVE", "NAME", "NEXT RUN"],
          routines.map((r) => [
            r.id,
            r.active ? "yes" : "no",
            truncatePlain(r.name, 30),
            sanitizeTerminalText(r.trigger.nextRunAt ?? "-"),
          ]),
          color,
        );
        return;
      }
      case "test":
      case "run": {
        const routineId = rest[1];
        if (!routineId) throw new CliUsageError({ message: "Usage: openbot routines test <agent> <routineId>" });
        const run = await ws.testRoutine(agent.id, routineId);
        if (asJson) writeJson(io.stdout, run);
        else writeLine(io.stdout, `${style.green("✓", color)} Triggered routine test run (${run.id}).`);
        return;
      }
      case "delete":
      case "rm": {
        const routineId = rest[1];
        if (!routineId) throw new CliUsageError({ message: "Usage: openbot routines delete <agent> <routineId>" });
        await ws.deleteRoutine(agent.id, routineId);
        if (asJson) writeJson(io.stdout, { deleted: true, routineId });
        else writeLine(io.stdout, `Deleted routine ${sanitizeTerminalText(routineId)}.`);
        return;
      }
      default:
        throw new CliUsageError({ message: `Unknown routines subcommand "${sub}".` });
    }
  } finally {
    ws.dispose();
  }
}

async function handleMemoriesCommand(
  store: CliConfigStoreApi,
  sub: string,
  rest: readonly string[],
  args: ParsedCliArgs,
  io: CliIoStreams,
  color: boolean,
): Promise<void> {
  const asJson = booleanFlag(args, "json");
  const agentQuery = rest[0];
  if (!agentQuery) {
    throw new CliUsageError({ message: "Usage: openbot memories <list|add|delete|clear> <agent> ..." });
  }
  const session = await resolveAndConnect(store, args);
  const ws = new CliWorkspaceSession(session);
  try {
    await ws.refreshWorkspace();
    const agent = matchAgentByQuery(ws.state.agents, agentQuery);
    if (!agent) throw new CliUsageError({ message: `Agent "${agentQuery}" was not found.` });

    switch (sub) {
      case "list":
      case "ls": {
        const memories = await ws.listMemories(agent.id);
        if (asJson) {
          writeJson(io.stdout, memories);
          return;
        }
        if (memories.length === 0) {
          writeLine(io.stdout, `No memories stored for ${sanitizeTerminalText(agent.name)}.`);
          return;
        }
        renderTable(
          io.stdout,
          ["MEMORY ID", "UPDATED", "TEXT"],
          memories.map((m) => [
            m.id,
            sanitizeTerminalText(m.updatedAt),
            truncatePlain(m.text.replaceAll("\n", " "), 44),
          ]),
          color,
        );
        return;
      }
      case "add":
      case "create": {
        const text = rest.slice(1).join(" ").trim();
        if (!text) throw new CliUsageError({ message: "Usage: openbot memories add <agent> <text>" });
        const created = await ws.createMemory(agent.id, text);
        if (asJson) writeJson(io.stdout, created);
        else writeLine(io.stdout, `${style.green("✓", color)} Added memory ${created.id}.`);
        return;
      }
      case "delete":
      case "rm": {
        const memoryId = rest[1];
        if (!memoryId) throw new CliUsageError({ message: "Usage: openbot memories delete <agent> <memoryId>" });
        await ws.deleteMemory(agent.id, memoryId);
        if (asJson) writeJson(io.stdout, { deleted: true, memoryId });
        else writeLine(io.stdout, `Deleted memory ${sanitizeTerminalText(memoryId)}.`);
        return;
      }
      case "clear": {
        await ws.clearMemories(agent.id);
        if (asJson) writeJson(io.stdout, { cleared: true, agentId: agent.id });
        else writeLine(io.stdout, `Cleared all memories for ${sanitizeTerminalText(agent.name)}.`);
        return;
      }
      default:
        throw new CliUsageError({ message: `Unknown memories subcommand "${sub}".` });
    }
  } finally {
    ws.dispose();
  }
}

async function collectInitialAttention(ws: CliWorkspaceSession): Promise<void> {
  await new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      unsub();
      clearTimeout(timer);
      resolve();
    };
    const unsub = ws.subscribe(() => {
      if (ws.state.connectionState === "online") {
        setTimeout(finish, 120);
      }
    });
    const timer = setTimeout(finish, 1_500);
    ws.startLiveEvents();
  });
}

async function handleApprovalsCommand(
  store: CliConfigStoreApi,
  sub: string,
  rest: readonly string[],
  args: ParsedCliArgs,
  io: CliIoStreams,
  color: boolean,
): Promise<void> {
  const asJson = booleanFlag(args, "json");
  const session = await resolveAndConnect(store, args);
  const ws = new CliWorkspaceSession(session);
  try {
    await ws.refreshWorkspace();
    if (sub === "list" || sub === "ls" || sub === "") {
      await collectInitialAttention(ws);
      if (asJson) {
        writeJson(io.stdout, ws.state.approvals);
        return;
      }
      if (ws.state.approvals.length === 0) {
        writeLine(io.stdout, "No pending approvals.");
        return;
      }
      renderTable(
        io.stdout,
        ["REQUEST ID", "KIND", "AGENT", "DETAIL"],
        ws.state.approvals.map((app) => [
          String(app.requestId),
          app.kind,
          sanitizeTerminalText(ws.state.agents.find((a) => a.id === app.agentId)?.name ?? app.agentId),
          truncatePlain(app.command ?? app.reason ?? "-", 42),
        ]),
        color,
      );
      return;
    }
    if (sub === "accept" || sub === "decline") {
      const requestId = rest[0];
      if (!requestId) throw new CliUsageError({ message: `Usage: openbot approvals ${sub} <requestId>` });
      const parsedId = /^\d+$/u.test(requestId) ? Number(requestId) : requestId;
      await ws.answerApproval(parsedId, sub);
      if (asJson) writeJson(io.stdout, { requestId: parsedId, decision: sub });
      else writeLine(io.stdout, `${style.green("✓", color)} Approval ${sanitizeTerminalText(requestId)}: ${sub}.`);
      return;
    }
    throw new CliUsageError({ message: `Unknown approvals subcommand "${sub}".` });
  } finally {
    ws.dispose();
  }
}

async function handlePromptsCommand(
  store: CliConfigStoreApi,
  sub: string,
  rest: readonly string[],
  args: ParsedCliArgs,
  io: CliIoStreams,
  color: boolean,
): Promise<void> {
  const asJson = booleanFlag(args, "json");
  const session = await resolveAndConnect(store, args);
  const ws = new CliWorkspaceSession(session);
  try {
    await ws.refreshWorkspace();
    if (sub === "list" || sub === "ls" || sub === "") {
      await collectInitialAttention(ws);
      if (asJson) {
        writeJson(io.stdout, ws.state.prompts);
        return;
      }
      if (ws.state.prompts.length === 0) {
        writeLine(io.stdout, "No pending prompts.");
        return;
      }
      for (const prompt of ws.state.prompts) {
        const agentName = ws.state.agents.find((a) => a.id === prompt.agentId)?.name ?? prompt.agentId;
        writeLine(
          io.stdout,
          `${style.bold(`Request ${String(prompt.requestId)}`, color)} (${sanitizeTerminalText(agentName)})`,
        );
        for (const q of prompt.questions) {
          writeLine(io.stdout, `  [${sanitizeTerminalText(q.id)}] ${sanitizeTerminalText(q.question)}`);
        }
      }
      return;
    }
    if (sub === "answer") {
      const requestId = rest[0];
      if (!requestId) {
        throw new CliUsageError({
          message: "Usage: openbot prompts answer <requestId> --question <questionId=answer>",
        });
      }
      const pairs = args.multiFlags.get("question") ?? [];
      if (pairs.length === 0) {
        throw new CliUsageError({ message: "Provide at least one --question <questionId=answer>." });
      }
      const answers: Record<string, string[]> = {};
      for (const pair of pairs) {
        const eq = pair.indexOf("=");
        if (eq <= 0) throw new CliUsageError({ message: `Invalid --question "${pair}"; expected id=value.` });
        const qId = pair.slice(0, eq).trim();
        const qVal = pair.slice(eq + 1);
        const list = answers[qId] ?? [];
        list.push(qVal);
        answers[qId] = list;
      }
      const parsedId = /^\d+$/u.test(requestId) ? Number(requestId) : requestId;
      await ws.answerPrompt(parsedId, answers);
      if (asJson) writeJson(io.stdout, { requestId: parsedId, answered: true });
      else writeLine(io.stdout, `${style.green("✓", color)} Answered prompt ${sanitizeTerminalText(requestId)}.`);
      return;
    }
    throw new CliUsageError({ message: `Unknown prompts subcommand "${sub}".` });
  } finally {
    ws.dispose();
  }
}

async function handleEventsCommand(
  store: CliConfigStoreApi,
  args: ParsedCliArgs,
  io: CliIoStreams,
  color: boolean,
): Promise<void> {
  const asJson = booleanFlag(args, "json");
  const session = await resolveAndConnect(store, args);
  await new Promise<void>((resolve, reject) => {
    const stream = session.openEventStream({
      onOpen: () => {
        if (!asJson) {
          writeLine(
            io.stderr,
            style.dim(
              `Connected to ${sanitizeTerminalText(session.identity.serverName)} event stream (Ctrl+C to stop)…`,
              color,
            ),
          );
        }
      },
      onEvent: (event) => {
        if (asJson) {
          io.stdout.write(`${JSON.stringify(event)}\n`);
        } else {
          writeLine(io.stdout, `${style.cyan(event.type, color)}`);
        }
      },
      onClose: () => {
        cleanup();
        resolve();
      },
      onError: (err) => {
        cleanup();
        reject(err);
      },
    });
    const onSig = () => {
      stream.close();
      cleanup();
      resolve();
    };
    const cleanup = () => {
      process.off("SIGINT", onSig);
      process.off("SIGTERM", onSig);
    };
    process.on("SIGINT", onSig);
    process.on("SIGTERM", onSig);
  });
}

export async function runCli(
  argv: readonly string[],
  options: {
    homeDirectory?: string | undefined;
    io?: Partial<CliIoStreams> | undefined;
  } = {},
): Promise<0 | 1 | 2> {
  const io: CliIoStreams = {
    stdin: options.io?.stdin ?? process.stdin,
    stdout: options.io?.stdout ?? process.stdout,
    stderr: options.io?.stderr ?? process.stderr,
  };
  const color = colorsEnabled(process.env, Boolean(io.stdout.isTTY));

  try {
    const parsed = parseCliArgs(argv);
    if (booleanFlag(parsed, "version")) {
      writeLine(io.stdout, `openbot-cli ${CLI_APP_VERSION}`);
      return 0;
    }
    if (booleanFlag(parsed, "help") || parsed.positionals[0] === "help") {
      writeLine(io.stdout, helpText());
      return 0;
    }

    const storeLayer = CliConfigStore.layer(options.homeDirectory);
    const store = await runEffectBoundary(
      CliConfigStore.use((service) => Effect.succeed(service)).pipe(Effect.provide(storeLayer)),
    );

    const command = parsed.positionals[0] ?? (io.stdin.isTTY && io.stdout.isTTY ? "tui" : "help");
    if (command === "help") {
      writeLine(io.stdout, helpText());
      return 0;
    }

    if (command === "tui") {
      const session = await resolveAndConnect(store, parsed);
      const ws = new CliWorkspaceSession(session);
      try {
        await runInteractiveTui(ws, {
          initialAgentQuery: stringFlag(parsed, "agent") ?? parsed.positionals[1],
          stdin: io.stdin,
          stdout: io.stdout,
        });
      } finally {
        ws.dispose();
      }
      return 0;
    }

    const sub = parsed.positionals[1] ?? "";
    const rest = parsed.positionals.slice(2);

    switch (command) {
      case "server":
      case "servers":
        await handleServerCommand(store, sub, rest, parsed, io, color);
        break;
      case "auth":
        await handleAuthCommand(store, sub, parsed, io, color);
        break;
      case "cloud":
        await handleCloudCommand(store, sub, rest, parsed, io, color);
        break;
      case "agents":
      case "agent":
        await handleAgentsCommand(store, sub, rest, parsed, io, color);
        break;
      case "chat":
      case "send":
        await handleChatCommand(store, parsed.positionals.slice(1), parsed, io, color);
        break;
      case "history":
      case "messages":
        await handleHistoryCommand(store, parsed.positionals.slice(1), parsed, io, color);
        break;
      case "search":
        await handleSearchCommand(store, parsed.positionals.slice(1), parsed, io, color);
        break;
      case "threads":
      case "thread":
      case "tasks":
        await handleThreadsCommand(store, sub, rest, parsed, io, color);
        break;
      case "queue":
        await handleQueueCommand(store, sub, rest, parsed, io, color);
        break;
      case "channels":
      case "channel":
        await handleChannelsCommand(store, sub, rest, parsed, io, color);
        break;
      case "routines":
      case "routine":
        await handleRoutinesCommand(store, sub, rest, parsed, io, color);
        break;
      case "memories":
      case "memory":
        await handleMemoriesCommand(store, sub, rest, parsed, io, color);
        break;
      case "approvals":
      case "approval":
        await handleApprovalsCommand(store, sub, rest, parsed, io, color);
        break;
      case "prompts":
      case "prompt":
        await handlePromptsCommand(store, sub, rest, parsed, io, color);
        break;
      case "events":
        await handleEventsCommand(store, parsed, io, color);
        break;
      default:
        throw new CliUsageError({
          message: `Unknown command "${command}". Run \`openbot --help\` for available commands.`,
        });
    }
    return 0;
  } catch (error) {
    const message = formatCliError(error);
    writeLine(io.stderr, `${style.red("Error:", colorsEnabled(process.env, Boolean(io.stderr.isTTY)))} ${message}`);
    return error instanceof CliUsageError ? 2 : 1;
  }
}
