import { randomBytes, verify } from "node:crypto";
import type {
  AgentEvent,
  ServerCompatibility,
  TeamMemberSummary,
  TeamRealtimeEvent,
  TeamRole,
} from "@openbot/contracts/ipc";
import { decodeRecord, nullableString, requiredBoolean, requiredString } from "@openbot/contracts/ipc-decoding";
import { isDynamicRecord, isOneOf, isString } from "@openbot/contracts/runtime-values";
import { TEAM_API_ROUTES } from "@openbot/contracts/team-api-routes";
import {
  decodeTeamProtocolSupportExpanded,
  isAgentCreateRoute,
  supportsTeamCapability,
  supportsTeamSemanticTags,
  TEAM_AGENT_CREATE_MODEL_CAPABILITY,
  TEAM_BOOTSTRAP_CAPABILITIES,
  TEAM_WEB_CLIENT_PROTOCOL,
  type TeamCurrentCapability,
  teamCapabilitiesForProtocol,
  teamCapabilityHeaders,
} from "@openbot/contracts/team-protocol/current";
import type { HostAppearanceEvent } from "@openbot/contracts/team-protocol/host-appearance-v1";
import type { HostRestartEvent } from "@openbot/contracts/team-protocol/host-update-v1";
import { teamHttpCodec } from "@openbot/contracts/team-protocol/http-codecs";
import type { LiveVoiceEvent } from "@openbot/contracts/team-protocol/live-voice-v1";
import type { MachineAlertEvent } from "@openbot/contracts/team-protocol/machine-resources-v1";
import { optionalTeamEvent, optionalTeamEventToCurrent } from "@openbot/contracts/team-protocol/optional-events";
import {
  addPromptQuestionDetails,
  TEAM_PROMPT_DETAIL_CAPABILITY,
} from "@openbot/contracts/team-protocol/prompt-detail-v1";
import {
  decodeServerSafeModeReason,
  SERVER_SAFE_MODE_CAPABILITY,
  SERVER_SAFE_MODE_ROUTES,
} from "@openbot/contracts/team-protocol/server-safe-mode-v1";
import { teamSideRouteCodec } from "@openbot/contracts/team-protocol/side-routes";
import { addSkillSuggestionNames, SKILL_LEARNING_CAPABILITY } from "@openbot/contracts/team-protocol/skill-learning-v1";
import {
  highestCommonTeamProtocol,
  TEAM_APP_VERSION_HEADER,
  TEAM_PROTOCOL_V1_WEBSOCKET,
  TEAM_PROTOCOL_VERSION_HEADER,
  teamProtocolUpdateDirection,
} from "@openbot/contracts/team-protocol/v1";
import {
  encodeTeamProtocolV1CurrentClientEvent,
  type TeamProtocolV1CurrentClientEvent,
} from "@openbot/contracts/team-protocol/v1-adapter";
import type { TeamProtocolV2Json } from "@openbot/contracts/team-protocol/v2";
import { decodeTeamProtocolV8BaseCurrentEvent } from "@openbot/contracts/team-protocol/v8-base-adapter";
import { sourceText } from "@openbot/i18n/source";
import { registerSecretValue } from "@openbot/logging";
import { runTeamEffect } from "@openbot/team-client";
import type { RemoteFileUpload } from "@openbot/team-client/remote-peer";
import type { TeamApiRequest } from "@openbot/team-client/team-api-requests";
import { Effect } from "effect";
import WebSocket from "ws";
import type { ResolvedServerTarget, StoredCliServer } from "./config-store";
import { CliAuthError, CliConnectionError, CliProtocolError } from "./errors";

export const CLI_APP_VERSION = "0.80.0";
const HTTP_TIMEOUT_MS = 20_000;
const EVENT_PAYLOAD_LIMIT_BYTES = 1024 * 1024;

export type CliRealtimeEvent =
  | AgentEvent
  | TeamRealtimeEvent
  | HostRestartEvent
  | HostAppearanceEvent
  | MachineAlertEvent
  | LiveVoiceEvent;

export interface VerifiedServerIdentity {
  serverId: string;
  serverName: string;
  fingerprint: string;
  publicKey: string;
  logoVersion: string | null;
}

export interface NegotiatedHostInfo {
  appVersion: string;
  negotiatedProtocol: number;
  capabilities: string[];
}

interface RawJsonRequestOptions {
  method?: string | undefined;
  body?: unknown;
  token?: string | undefined;
  protocol?: number | undefined;
  capabilities?: readonly TeamCurrentCapability[] | undefined;
  preserveSemanticTags?: boolean | undefined;
  agentCreateModel?: boolean | undefined;
  timeoutMs?: number | undefined;
}

function normalizeServerUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl.trim());
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Server URL must start with http:// or https://.");
  }
  return parsed.origin;
}

function decodeIdentityProof(value: unknown): VerifiedServerIdentity & { challenge: string; signature: string } {
  const record = decodeRecord(value, "server identity");
  return {
    serverId: requiredString(record, "serverId"),
    serverName: requiredString(record, "serverName"),
    fingerprint: requiredString(record, "fingerprint"),
    publicKey: requiredString(record, "publicKey"),
    challenge: requiredString(record, "challenge"),
    signature: requiredString(record, "signature"),
    logoVersion: record.logoVersion === undefined ? null : nullableString(record, "logoVersion"),
  };
}

export function decodeTeamMemberSummary(value: unknown): TeamMemberSummary {
  const record = decodeRecord(value, "team member");
  const role = requiredString(record, "role");
  if (!isOneOf(["owner", "admin", "member"] as const, role)) {
    throw new Error("Invalid team member role.");
  }
  return {
    id: requiredString(record, "id"),
    username: requiredString(record, "username"),
    email: nullableString(record, "email"),
    name: nullableString(record, "name"),
    avatarUrl: nullableString(record, "avatarUrl"),
    role,
    createdAt: requiredString(record, "createdAt"),
    disabled: requiredBoolean(record, "disabled"),
  };
}

function decodeLoginResponse(value: unknown): { member: TeamMemberSummary; sessionToken: string } {
  const record = decodeRecord(value, "login response");
  const sessionToken = requiredString(record, "sessionToken");
  registerSecretValue(sessionToken, { allowShort: true });
  return {
    member: decodeTeamMemberSummary(record.member),
    sessionToken,
  };
}

function decodeJoinResponse(value: unknown): { role: TeamRole; username: string; sessionToken: string } {
  const record = decodeRecord(value, "join response");
  const member = decodeRecord(record.member, "member");
  const role = requiredString(member, "role");
  if (!isOneOf(["owner", "admin", "member"] as const, role)) {
    throw new Error("Invalid joined member role.");
  }
  const username = isString(member.username) ? member.username : "member";
  const sessionToken = requiredString(record, "sessionToken");
  registerSecretValue(sessionToken, { allowShort: true });
  return { role, username, sessionToken };
}

export const requestTeamJson = Effect.fn("CliTeamHttp.requestJson")(function* <T>(
  apiUrl: string,
  path: string,
  decode: (value: unknown) => T,
  options: RawJsonRequestOptions = {},
): Effect.fn.Return<T, CliAuthError | CliConnectionError | CliProtocolError> {
  const method = options.method ?? (options.body === undefined ? "GET" : "POST");
  const sideRoute = teamSideRouteCodec(path);
  const codec = teamHttpCodec(options.protocol);

  const serializedBody = yield* Effect.try({
    try: () =>
      options.body === undefined
        ? undefined
        : sideRoute
          ? JSON.stringify(
              sideRoute.request(path, options.body, {
                channelIsolation: true,
                channelPicture: true,
                channelBrowser: true,
                providerManyAccounts: true,
              }),
            )
          : codec.encodeRequest(method, path, options.body, {
              ...(options.preserveSemanticTags === undefined
                ? {}
                : { preserveSemanticTags: options.preserveSemanticTags }),
              ...(options.agentCreateModel === undefined ? {} : { agentCreateModel: options.agentCreateModel }),
            }),
    catch: (cause) =>
      new CliProtocolError({
        message: cause instanceof Error ? cause.message : sourceText("error.remote.unsafeData"),
        code: "protocol_error",
      }),
  });

  const response = yield* Effect.tryPromise({
    try: () =>
      fetch(new URL(path, apiUrl), {
        method,
        headers: {
          Accept: "application/json",
          ...(serializedBody === undefined ? {} : { "Content-Type": "application/json" }),
          ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
          ...(options.protocol ? { [TEAM_PROTOCOL_VERSION_HEADER]: String(options.protocol) } : {}),
          [TEAM_APP_VERSION_HEADER]: CLI_APP_VERSION,
          ...(options.capabilities ? teamCapabilityHeaders(options.protocol, options.capabilities) : {}),
        },
        ...(serializedBody === undefined ? {} : { body: serializedBody }),
        signal: AbortSignal.timeout(options.timeoutMs ?? HTTP_TIMEOUT_MS),
      }),
    catch: (cause) =>
      new CliConnectionError({
        message: cause instanceof Error ? cause.message : "Could not reach the OpenBot server.",
      }),
  });

  let rawBody: unknown;
  if (response.status !== 204) {
    rawBody = yield* Effect.tryPromise({
      try: () => response.json(),
      catch: () => null,
    }).pipe(Effect.catch(() => Effect.succeed(null)));
  }

  if (rawBody !== undefined && rawBody !== null) {
    const inputValue = rawBody;
    const decodedWire = yield* Effect.try({
      try: () =>
        sideRoute
          ? sideRoute.response(path, response.status, inputValue, {
              historyExtent: true,
              channelAttention: true,
              agentTaskUiBlocks: true,
              channelIsolation: true,
              channelPicture: true,
              channelBrowser: true,
              channelSeenSubtasks: true,
              channelTaskWaits: true,
              mcpManyServers: true,
              providerManyAccounts: true,
              routineResultsWhatsApp: true,
              storageWorkflowFiles: true,
            })
          : codec.decodeResponse(method, path, response.status, inputValue),
      catch: (cause) =>
        new CliProtocolError({
          message: cause instanceof Error ? cause.message : sourceText("error.remote.unsafeData"),
          code: "protocol_error",
        }),
    }).pipe(
      Effect.catch((protocolFailure) => {
        if (!response.ok) return Effect.succeed(inputValue);
        return Effect.fail(protocolFailure);
      }),
    );

    if (options.capabilities?.includes(SKILL_LEARNING_CAPABILITY)) addSkillSuggestionNames(decodedWire, inputValue);
    if (options.capabilities?.includes(TEAM_PROMPT_DETAIL_CAPABILITY))
      addPromptQuestionDetails(decodedWire, inputValue);
    rawBody = decodedWire;
  }

  if (!response.ok) {
    const message =
      isDynamicRecord(rawBody) && isString(rawBody.error)
        ? rawBody.error
        : sourceText("error.remote.requestFailedStatus", { status: response.status });
    const code = isDynamicRecord(rawBody) && isString(rawBody.code) ? rawBody.code : null;
    if (response.status === 401 || response.status === 403) {
      return yield* new CliAuthError({ message, code });
    }
    return yield* new CliConnectionError({ message, status: response.status, code });
  }

  return yield* Effect.try({
    try: () => decode(rawBody),
    catch: (cause) =>
      new CliProtocolError({
        message: cause instanceof Error ? cause.message : sourceText("error.remote.unsafeData"),
        code: "protocol_error",
      }),
  });
});

export const negotiateServerCompatibility = Effect.fn("CliTeamHttp.negotiateCompatibility")(function* (
  apiUrl: string,
  token?: string | undefined,
): Effect.fn.Return<NegotiatedHostInfo, CliAuthError | CliConnectionError | CliProtocolError> {
  const initial = yield* requestTeamJson(apiUrl, TEAM_API_ROUTES.compatibility, decodeTeamProtocolSupportExpanded, {
    protocol: 7,
    capabilities: TEAM_BOOTSTRAP_CAPABILITIES,
    token,
  });
  const negotiatedProtocol = highestCommonTeamProtocol(TEAM_WEB_CLIENT_PROTOCOL, initial.protocol);
  if (negotiatedProtocol === null) {
    const direction = teamProtocolUpdateDirection(TEAM_WEB_CLIENT_PROTOCOL, initial.protocol);
    return yield* new CliProtocolError({
      message:
        direction === "client_update_required"
          ? sourceText("error.remote.appUpdateRequired")
          : sourceText("error.team.hostUpdateRequired"),
      code: direction ?? "protocol_error",
    });
  }
  const expanded =
    negotiatedProtocol <= 7
      ? initial
      : yield* requestTeamJson(apiUrl, TEAM_API_ROUTES.compatibility, decodeTeamProtocolSupportExpanded, {
          protocol: negotiatedProtocol,
          capabilities: teamCapabilitiesForProtocol(negotiatedProtocol),
          token,
        });

  if (expanded.capabilities.includes(SERVER_SAFE_MODE_CAPABILITY) && token) {
    const reason = yield* requestTeamJson(apiUrl, SERVER_SAFE_MODE_ROUTES.reason, decodeServerSafeModeReason, {
      token,
      protocol: negotiatedProtocol,
      capabilities: teamCapabilitiesForProtocol(negotiatedProtocol),
    }).pipe(Effect.option);
    const message =
      reason._tag === "Some"
        ? reason.value.reason === "newer_database"
          ? sourceText("error.team.serverSafeModeNewerDatabase", { version: reason.value.appVersion })
          : sourceText("error.team.serverSafeModeStartFailed", { version: reason.value.appVersion })
        : sourceText("error.team.serverSafeMode");
    return yield* new CliProtocolError({ message, code: "server_safe_mode" });
  }

  return {
    appVersion: expanded.appVersion,
    negotiatedProtocol,
    capabilities: expanded.capabilities,
  };
});

export const verifyServerIdentity = Effect.fn("CliTeamHttp.verifyIdentity")(function* (
  apiUrl: string,
  expected?: {
    serverId?: string | null | undefined;
    fingerprint?: string | null | undefined;
    publicKey?: string | null | undefined;
  },
): Effect.fn.Return<
  { identity: VerifiedServerIdentity; compatibility: NegotiatedHostInfo },
  CliAuthError | CliConnectionError | CliProtocolError
> {
  const compatibility = yield* negotiateServerCompatibility(apiUrl);
  const challenge = randomBytes(24).toString("base64url");
  const proof = yield* requestTeamJson(
    apiUrl,
    `${TEAM_API_ROUTES.identity}?challenge=${encodeURIComponent(challenge)}`,
    decodeIdentityProof,
    {
      protocol: compatibility.negotiatedProtocol,
      capabilities: teamCapabilitiesForProtocol(compatibility.negotiatedProtocol),
    },
  );

  const signatureValid = yield* Effect.try({
    try: () =>
      proof.challenge === challenge &&
      verify(null, Buffer.from(challenge), proof.publicKey, Buffer.from(proof.signature, "base64url")),
    catch: () => false,
  }).pipe(Effect.catch(() => Effect.succeed(false)));

  if (!signatureValid) {
    return yield* new CliProtocolError({
      message: sourceText("error.remote.identityNotVerified"),
      code: "identity_verification_failed",
    });
  }
  if (expected?.serverId && proof.serverId !== expected.serverId) {
    return yield* new CliProtocolError({
      message: "Server identity does not match the saved server ID.",
      code: "identity_mismatch",
    });
  }
  if (expected?.fingerprint && proof.fingerprint !== expected.fingerprint) {
    return yield* new CliProtocolError({
      message: "Server key fingerprint changed since this server was pinned.",
      code: "fingerprint_changed",
    });
  }
  if (expected?.publicKey && proof.publicKey !== expected.publicKey) {
    return yield* new CliProtocolError({
      message: "Server public key changed since this server was pinned.",
      code: "public_key_changed",
    });
  }

  return {
    identity: {
      serverId: proof.serverId,
      serverName: proof.serverName,
      fingerprint: proof.fingerprint,
      publicKey: proof.publicKey,
      logoVersion: proof.logoVersion,
    },
    compatibility,
  };
});

export const loginToTeamServer = Effect.fn("CliTeamHttp.login")(function* (input: {
  url: string;
  username: string;
  password: string;
  alias?: string | undefined;
}): Effect.fn.Return<StoredCliServer, CliAuthError | CliConnectionError | CliProtocolError> {
  registerSecretValue(input.password, { allowShort: true });
  const apiUrl = yield* Effect.try({
    try: () => normalizeServerUrl(input.url),
    catch: (cause) => new CliConnectionError({ message: cause instanceof Error ? cause.message : "Invalid URL." }),
  });
  const { identity, compatibility } = yield* verifyServerIdentity(apiUrl);
  const authenticated = yield* requestTeamJson(apiUrl, TEAM_API_ROUTES.auth.login, decodeLoginResponse, {
    method: "POST",
    body: {
      username: input.username.trim(),
      password: input.password,
    },
    protocol: compatibility.negotiatedProtocol,
    capabilities: teamCapabilitiesForProtocol(compatibility.negotiatedProtocol),
  });

  return {
    id: identity.serverId,
    name: input.alias?.trim() || identity.serverName,
    apiUrl,
    sessionToken: authenticated.sessionToken,
    username: authenticated.member.username,
    role: authenticated.member.role,
    fingerprint: identity.fingerprint,
    publicKey: identity.publicKey,
    addedAt: new Date().toISOString(),
  };
});

export const joinTeamServerWithInvite = Effect.fn("CliTeamHttp.join")(function* (input: {
  url: string;
  inviteToken: string;
  username: string;
  password: string;
  alias?: string | undefined;
}): Effect.fn.Return<StoredCliServer, CliAuthError | CliConnectionError | CliProtocolError> {
  registerSecretValue(input.inviteToken.trim(), { allowShort: true });
  registerSecretValue(input.password, { allowShort: true });
  const apiUrl = yield* Effect.try({
    try: () => normalizeServerUrl(input.url),
    catch: (cause) => new CliConnectionError({ message: cause instanceof Error ? cause.message : "Invalid URL." }),
  });
  const { identity, compatibility } = yield* verifyServerIdentity(apiUrl);
  const joined = yield* requestTeamJson(apiUrl, TEAM_API_ROUTES.join.server, decodeJoinResponse, {
    method: "POST",
    body: {
      inviteToken: input.inviteToken.trim(),
      username: input.username.trim(),
      password: input.password,
    },
    protocol: compatibility.negotiatedProtocol,
    capabilities: teamCapabilitiesForProtocol(compatibility.negotiatedProtocol),
  });

  return {
    id: identity.serverId,
    name: input.alias?.trim() || identity.serverName,
    apiUrl,
    sessionToken: joined.sessionToken,
    username: input.username.trim() || joined.username,
    role: joined.role,
    fingerprint: identity.fingerprint,
    publicKey: identity.publicKey,
    addedAt: new Date().toISOString(),
  };
});

export const addTeamServerWithToken = Effect.fn("CliTeamHttp.addWithToken")(function* (input: {
  url: string;
  sessionToken: string;
  alias?: string | undefined;
}): Effect.fn.Return<StoredCliServer, CliAuthError | CliConnectionError | CliProtocolError> {
  const token = input.sessionToken.trim();
  registerSecretValue(token, { allowShort: true });
  const apiUrl = yield* Effect.try({
    try: () => normalizeServerUrl(input.url),
    catch: (cause) => new CliConnectionError({ message: cause instanceof Error ? cause.message : "Invalid URL." }),
  });
  const { identity, compatibility } = yield* verifyServerIdentity(apiUrl);
  const member = yield* requestTeamJson(apiUrl, TEAM_API_ROUTES.me, decodeTeamMemberSummary, {
    method: "GET",
    token,
    protocol: compatibility.negotiatedProtocol,
    capabilities: teamCapabilitiesForProtocol(compatibility.negotiatedProtocol),
  });

  return {
    id: identity.serverId,
    name: input.alias?.trim() || identity.serverName,
    apiUrl,
    sessionToken: token,
    username: member.username,
    role: member.role,
    fingerprint: identity.fingerprint,
    publicKey: identity.publicKey,
    addedAt: new Date().toISOString(),
  };
});

export interface ConnectedTeamSession {
  readonly target: ResolvedServerTarget;
  readonly identity: VerifiedServerIdentity;
  readonly compatibility: NegotiatedHostInfo;
  readonly member: TeamMemberSummary;
  requestEffect<T>(
    method: string,
    path: string,
    decode: (value: unknown) => T,
    body?: TeamProtocolV2Json,
  ): Effect.Effect<T, CliAuthError | CliConnectionError | CliProtocolError>;
  readonly teamRequest: TeamApiRequest;
  hasCapability(capability: string): boolean;
  openEventStream(handlers: {
    onOpen?: () => void;
    onEvent: (event: CliRealtimeEvent) => void;
    onClose?: (code: number) => void;
    onError?: (error: Error) => void;
  }): {
    sendControl(event: TeamProtocolV1CurrentClientEvent): void;
    close(): void;
  };
}

export const connectToTeamServer = Effect.fn("CliTeamHttp.connect")(function* (
  target: ResolvedServerTarget,
): Effect.fn.Return<ConnectedTeamSession, CliAuthError | CliConnectionError | CliProtocolError> {
  registerSecretValue(target.sessionToken, { allowShort: true });
  const verified = yield* verifyServerIdentity(target.apiUrl, {
    serverId: target.source === "ephemeral" ? null : target.id,
    fingerprint: target.fingerprint,
    publicKey: target.publicKey,
  });
  const capabilities = teamCapabilitiesForProtocol(verified.compatibility.negotiatedProtocol);
  const preserveSemanticTags = supportsTeamSemanticTags(verified.compatibility.capabilities);

  const requestEffect = <T>(
    method: string,
    path: string,
    decode: (value: unknown) => T,
    body?: TeamProtocolV2Json,
  ): Effect.Effect<T, CliAuthError | CliConnectionError | CliProtocolError> =>
    requestTeamJson(target.apiUrl, path, decode, {
      method,
      ...(body === undefined ? {} : { body }),
      token: target.sessionToken,
      protocol: verified.compatibility.negotiatedProtocol,
      capabilities,
      preserveSemanticTags,
      agentCreateModel:
        isAgentCreateRoute(method, path) &&
        verified.compatibility.capabilities.includes(TEAM_AGENT_CREATE_MODEL_CAPABILITY),
    });

  const member = yield* requestEffect("GET", TEAM_API_ROUTES.me, decodeTeamMemberSummary);

  const uploadDraft = <T>(path: string, decode: (value: unknown) => T, upload: RemoteFileUpload): Promise<T> => {
    const bytes = Buffer.from(upload.base64, "base64");
    return fetch(new URL(path, target.apiUrl), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${target.sessionToken}`,
        "Content-Type": upload.mimeType || "application/octet-stream",
        [TEAM_PROTOCOL_VERSION_HEADER]: String(verified.compatibility.negotiatedProtocol),
        [TEAM_APP_VERSION_HEADER]: CLI_APP_VERSION,
        ...teamCapabilityHeaders(verified.compatibility.negotiatedProtocol, capabilities),
      },
      body: bytes,
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    }).then(async (response) => {
      const parsed = await response.json().catch(() => null);
      if (!response.ok) {
        const message = isDynamicRecord(parsed) && isString(parsed.error) ? parsed.error : `HTTP ${response.status}`;
        throw new Error(message);
      }
      return decode(parsed);
    });
  };

  const teamRequest: TeamApiRequest = async <T>(
    method: string,
    path: string,
    decode: (value: unknown) => T,
    body?: TeamProtocolV2Json,
    upload?: RemoteFileUpload,
  ): Promise<T> => {
    if (upload) {
      return uploadDraft(path, decode, upload);
    }
    return runTeamEffect(requestEffect(method, path, decode, body));
  };

  const openEventStream: ConnectedTeamSession["openEventStream"] = (handlers) => {
    const wsUrl = new URL(TEAM_API_ROUTES.events, target.apiUrl);
    wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(wsUrl, [TEAM_PROTOCOL_V1_WEBSOCKET, `openbot-token.${target.sessionToken}`], {
      maxPayload: EVENT_PAYLOAD_LIMIT_BYTES,
    });

    socket.on("open", () => {
      socket.send(
        encodeTeamProtocolV1CurrentClientEvent({
          type: "agent-event-scope",
          includeConversations: true,
          capabilities,
        }),
      );
      if (verified.compatibility.capabilities.includes("agent-runtime-snapshots")) {
        socket.send(encodeTeamProtocolV1CurrentClientEvent({ type: "runtime-snapshot-request" }));
      }
      handlers.onOpen?.();
    });

    socket.on("message", (rawData, isBinary) => {
      if (isBinary) return;
      const text = typeof rawData === "string" ? rawData : rawData.toString("utf8");
      if (Buffer.byteLength(text, "utf8") > EVENT_PAYLOAD_LIMIT_BYTES) return;
      try {
        const parsed = JSON.parse(text);
        const optional = optionalTeamEvent(parsed, { agentTaskUiBlocks: true });
        const decoded = optional
          ? { kind: "known" as const, event: optionalTeamEventToCurrent(optional) }
          : decodeTeamProtocolV8BaseCurrentEvent(parsed);
        if (decoded.kind !== "known") return;
        const event = decoded.event;
        if (supportsTeamCapability(capabilities, SKILL_LEARNING_CAPABILITY)) addSkillSuggestionNames(event, parsed);
        if (supportsTeamCapability(capabilities, TEAM_PROMPT_DETAIL_CAPABILITY)) {
          addPromptQuestionDetails(event, parsed);
        }
        if (event.type === "client-browser-command") return;
        handlers.onEvent(event);
      } catch (error) {
        handlers.onError?.(error instanceof Error ? error : new Error(String(error)));
      }
    });

    socket.on("error", (error) => {
      handlers.onError?.(error instanceof Error ? error : new Error(String(error)));
    });

    socket.on("close", (code) => {
      handlers.onClose?.(code);
    });

    return {
      sendControl(control: TeamProtocolV1CurrentClientEvent) {
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(encodeTeamProtocolV1CurrentClientEvent(control));
        }
      },
      close() {
        if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
          socket.close(1000, "CLI closed");
        }
      },
    };
  };

  return {
    target,
    identity: verified.identity,
    compatibility: verified.compatibility,
    member,
    requestEffect,
    teamRequest,
    hasCapability: (capability: string) => verified.compatibility.capabilities.includes(capability),
    openEventStream,
  };
});

export function compatibilitySummary(session: ConnectedTeamSession): ServerCompatibility {
  return {
    localAppVersion: CLI_APP_VERSION,
    hostAppVersion: session.compatibility.appVersion,
    localProtocol: TEAM_WEB_CLIENT_PROTOCOL,
    hostProtocol: {
      minimum: session.compatibility.negotiatedProtocol,
      maximum: session.compatibility.negotiatedProtocol,
    },
    negotiatedProtocol: session.compatibility.negotiatedProtocol,
    capabilities: session.compatibility.capabilities,
  };
}
