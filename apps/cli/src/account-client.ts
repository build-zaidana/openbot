import { randomUUID } from "node:crypto";
import { OPENBOT_CONTROL_PLANE_ORIGIN } from "@openbot/contracts/invite-links";
import { isDynamicRecord, isString } from "@openbot/contracts/runtime-values";
import { sourceText } from "@openbot/i18n/source";
import { registerSecretValue } from "@openbot/logging";
import { verifyEd25519Base64Url } from "@openbot/team-client/ed25519";
import {
  RemoteTeamDirectoryClient,
  type RemoteTeamHost,
  type RemoteTeamInvite,
  type RemoteTeamMember,
} from "@openbot/team-client/remote-directory";
import { Effect } from "effect";
import type { CliConfigStoreApi, StoredCliAccount } from "./config-store";
import { CliAuthError, type CliConfigError, CliConnectionError } from "./errors";

const DEFAULT_API_URL = process.env.OPENBOT_API_URL?.trim() || OPENBOT_CONTROL_PLANE_ORIGIN;
const ACCOUNT_TIMEOUT_MS = 20_000;
const CLI_DEVICE_NAME = "OpenBot CLI";

export interface EmailSignInChallenge {
  challengeId: string;
  resendAt: number;
  expiresAt: number;
  developmentCode?: string | undefined;
}

export interface AccountUserSummary {
  id: string;
  email: string;
  name: string | null;
}

function decodeAccountUser(value: unknown): AccountUserSummary | null {
  if (!isDynamicRecord(value)) return null;
  const candidate = isDynamicRecord(value.user) ? value.user : value;
  if (!isString(candidate.id) || !candidate.id || !isString(candidate.email) || !candidate.email) {
    return null;
  }
  const name = candidate.name === null ? null : isString(candidate.name) ? candidate.name : null;
  return {
    id: candidate.id,
    email: candidate.email,
    name,
  };
}

function accountRequest(
  apiUrl: string,
  path: string,
  init: {
    method: "GET" | "POST" | "PUT" | "DELETE";
    body?: Record<string, string | number | boolean | null> | undefined;
    token?: string | undefined;
    idempotencyKey?: string | undefined;
  },
): Effect.Effect<{ status: number; ok: boolean; body: unknown }, CliConnectionError> {
  return Effect.tryPromise({
    try: async () => {
      const response = await fetch(new URL(path, apiUrl), {
        method: init.method,
        cache: "no-store",
        headers: {
          Accept: "application/json",
          ...(init.body ? { "Content-Type": "application/json" } : {}),
          ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}),
          ...(init.idempotencyKey ? { "Idempotency-Key": init.idempotencyKey } : {}),
        },
        ...(init.body ? { body: JSON.stringify(init.body) } : {}),
        signal: AbortSignal.timeout(ACCOUNT_TIMEOUT_MS),
      });
      const body = await response.json().catch(() => null);
      return { status: response.status, ok: response.ok, body };
    },
    catch: (cause) =>
      new CliConnectionError({
        message: cause instanceof Error ? cause.message : sourceText("error.remote.directoryUnreachable"),
      }),
  });
}

function parseAccountError(body: unknown, fallback: string): { code: string | null; message: string } {
  if (isDynamicRecord(body) && isDynamicRecord(body.error)) {
    const code = isString(body.error.code) ? body.error.code : null;
    const message = isString(body.error.message) ? body.error.message : fallback;
    return { code, message };
  }
  return { code: null, message: fallback };
}

export const startAccountEmailSignIn = Effect.fn("CliAccount.startEmailSignIn")(function* (
  email: string,
  apiUrl = DEFAULT_API_URL,
): Effect.fn.Return<EmailSignInChallenge, CliAuthError | CliConnectionError> {
  const normalized = email.trim();
  if (!normalized.includes("@")) {
    return yield* new CliAuthError({ message: "Enter a valid email address.", code: "invalid_email" });
  }
  const answer = yield* accountRequest(apiUrl, "/v1/auth/email/start", {
    method: "POST",
    body: { email: normalized },
    idempotencyKey: randomUUID(),
  });
  if (!answer.ok) {
    const parsed = parseAccountError(answer.body, "Could not start email sign-in.");
    return yield* new CliAuthError({ message: parsed.message, code: parsed.code });
  }
  if (!isDynamicRecord(answer.body) || !isString(answer.body.challengeId) || typeof answer.body.resendAt !== "number") {
    return yield* new CliAuthError({ message: "The account service returned an invalid challenge." });
  }
  return {
    challengeId: answer.body.challengeId,
    resendAt: answer.body.resendAt,
    expiresAt: typeof answer.body.expiresAt === "number" ? answer.body.expiresAt : Date.now() + 600_000,
    ...(isString(answer.body.developmentCode) ? { developmentCode: answer.body.developmentCode } : {}),
  };
});

export const verifyAccountEmailCode = Effect.fn("CliAccount.verifyEmailCode")(function* (
  store: CliConfigStoreApi,
  input: {
    challengeId: string;
    code: string;
    apiUrl?: string | undefined;
  },
): Effect.fn.Return<StoredCliAccount, CliAuthError | CliConfigError | CliConnectionError> {
  const apiUrl = input.apiUrl?.trim() || DEFAULT_API_URL;
  const existing = yield* store.load();
  const deviceId = existing.account?.deviceId ?? randomUUID();
  registerSecretValue(input.code.trim(), { allowShort: true });
  const answer = yield* accountRequest(apiUrl, "/v1/mobile-auth/email/verify", {
    method: "POST",
    body: {
      challengeId: input.challengeId.trim(),
      code: input.code.trim(),
      deviceId,
      deviceName: CLI_DEVICE_NAME,
      platform: "unknown",
    },
  });
  if (!answer.ok) {
    const parsed = parseAccountError(answer.body, "Verification failed.");
    return yield* new CliAuthError({ message: parsed.message, code: parsed.code });
  }
  const user = decodeAccountUser(answer.body);
  if (
    !isDynamicRecord(answer.body) ||
    !isString(answer.body.sessionToken) ||
    answer.body.sessionToken.length === 0 ||
    answer.body.sessionToken.length > 512 ||
    !user
  ) {
    return yield* new CliAuthError({ message: "The account service returned an invalid session." });
  }
  registerSecretValue(answer.body.sessionToken, { allowShort: true });
  const account: StoredCliAccount = {
    apiUrl,
    sessionToken: answer.body.sessionToken,
    deviceId,
    user,
    pinnedHostKeys: existing.account?.user.id === user.id ? existing.account.pinnedHostKeys : {},
  };
  yield* store.saveAccount(account);
  return account;
});

export const readAccountSession = Effect.fn("CliAccount.readSession")(function* (
  account: StoredCliAccount,
): Effect.fn.Return<AccountUserSummary | null, CliConnectionError> {
  const answer = yield* accountRequest(account.apiUrl, "/v1/mobile-auth/session", {
    method: "GET",
    token: account.sessionToken,
  });
  if (answer.status === 401 || answer.status === 403) return null;
  if (!answer.ok) {
    return yield* new CliConnectionError({
      message: "Could not verify the current account session.",
      status: answer.status,
    });
  }
  return decodeAccountUser(answer.body);
});

export const logoutAccountSession = Effect.fn("CliAccount.logout")(function* (
  store: CliConfigStoreApi,
): Effect.fn.Return<boolean, CliConfigError> {
  const current = yield* store.load();
  if (!current.account) return false;
  const account = current.account;
  yield* accountRequest(account.apiUrl, "/v1/mobile-auth/session", {
    method: "DELETE",
    token: account.sessionToken,
  }).pipe(Effect.ignore);
  yield* store.saveAccount(null);
  return true;
});

function createDirectoryClient(store: CliConfigStoreApi, account: StoredCliAccount): RemoteTeamDirectoryClient {
  const memoryKeys = new Map<string, string>(Object.entries(account.pinnedHostKeys));
  return new RemoteTeamDirectoryClient({
    apiUrl: account.apiUrl,
    token: account.sessionToken,
    fetch: globalThis.fetch,
    hostKeys: {
      get: async (hostId) => memoryKeys.get(hostId) ?? null,
      set: async (hostId, publicKey) => {
        memoryKeys.set(hostId, publicKey);
        await Effect.runPromise(store.pinHostKey(hostId, publicKey)).catch(() => undefined);
      },
    },
    verifyHostKeySignature: verifyEd25519Base64Url,
  });
}

const requireSignedInAccount = Effect.fn("CliAccount.requireAccount")(function* (
  store: CliConfigStoreApi,
): Effect.fn.Return<StoredCliAccount, CliAuthError | CliConfigError> {
  const config = yield* store.load();
  if (!config.account) {
    return yield* new CliAuthError({
      message: "Sign in first with `openbot auth login --email <email>`.",
      code: "authentication_required",
    });
  }
  return config.account;
});

export const listCloudHosts = Effect.fn("CliAccount.listCloudHosts")(function* (
  store: CliConfigStoreApi,
): Effect.fn.Return<RemoteTeamHost[], CliAuthError | CliConfigError | CliConnectionError> {
  const account = yield* requireSignedInAccount(store);
  const directory = createDirectoryClient(store, account);
  return yield* directory
    .listHosts()
    .pipe(Effect.mapError((error) => new CliConnectionError({ message: error.message })));
});

export const listCloudMembers = Effect.fn("CliAccount.listCloudMembers")(function* (
  store: CliConfigStoreApi,
  hostId: string,
): Effect.fn.Return<RemoteTeamMember[], CliAuthError | CliConfigError | CliConnectionError> {
  const account = yield* requireSignedInAccount(store);
  const directory = createDirectoryClient(store, account);
  return yield* directory
    .listMembers(hostId)
    .pipe(Effect.mapError((error) => new CliConnectionError({ message: error.message })));
});

export const listCloudInvites = Effect.fn("CliAccount.listCloudInvites")(function* (
  store: CliConfigStoreApi,
  hostId: string,
): Effect.fn.Return<RemoteTeamInvite[], CliAuthError | CliConfigError | CliConnectionError> {
  const account = yield* requireSignedInAccount(store);
  const directory = createDirectoryClient(store, account);
  return yield* directory
    .listInvites(hostId)
    .pipe(Effect.mapError((error) => new CliConnectionError({ message: error.message })));
});

export const createCloudInvite = Effect.fn("CliAccount.createCloudInvite")(function* (
  store: CliConfigStoreApi,
  input: {
    hostId: string;
    role: "admin" | "member";
    permanent?: boolean | undefined;
  },
): Effect.fn.Return<
  { inviteId: string; inviteUrl: string; expiresAt: number },
  CliAuthError | CliConfigError | CliConnectionError
> {
  const account = yield* requireSignedInAccount(store);
  const directory = createDirectoryClient(store, account);
  const hosts = yield* directory
    .listHosts()
    .pipe(Effect.mapError((error) => new CliConnectionError({ message: error.message })));
  const matched =
    hosts.find((host) => host.hostId === input.hostId) ??
    hosts.find((host) => host.name.toLowerCase() === input.hostId.toLowerCase());
  if (!matched) {
    return yield* new CliConnectionError({ message: `Cloud host "${input.hostId}" was not found.` });
  }
  const created = yield* directory
    .createInvite(matched, {
      role: input.role,
      ...(input.permanent ? { permanent: true } : {}),
    })
    .pipe(Effect.mapError((error) => new CliConnectionError({ message: error.message })));
  registerSecretValue(created.inviteUrl);
  return created;
});
