import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, posix, win32 } from "node:path";
import type { TeamRole } from "@openbot/contracts/ipc";
import { registerSecretValue } from "@openbot/logging";
import { Context, Effect, Layer } from "effect";
import { z } from "zod";
import { CliConfigError } from "./errors";

const storedServerSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  apiUrl: z.string().url(),
  sessionToken: z.string().min(1),
  username: z.string().min(1),
  role: z.enum(["owner", "admin", "member"]),
  fingerprint: z.string().min(1),
  publicKey: z.string().min(1),
  addedAt: z.string().min(1),
});

const storedAccountUserSchema = z.object({
  id: z.string().min(1),
  email: z.string().min(1),
  name: z.string().nullable(),
});

const storedAccountSchema = z.object({
  apiUrl: z.string().url(),
  sessionToken: z.string().min(1),
  deviceId: z.string().min(1),
  user: storedAccountUserSchema,
  pinnedHostKeys: z.record(z.string(), z.string()),
});

const cliConfigFileSchema = z.object({
  version: z.literal(1),
  activeServerId: z.string().nullable(),
  servers: z.array(storedServerSchema),
  account: storedAccountSchema.nullable(),
});

const devConnectionFileSchema = z.object({
  serverId: z.string().min(1),
  serverName: z.string().min(1),
  apiUrl: z.string().url(),
  fingerprint: z.string().min(1),
  publicKey: z.string().min(1),
  username: z.string().min(1),
  sessionToken: z.string().min(1),
  role: z.enum(["owner", "admin", "member"]).optional(),
});

export type StoredCliServer = z.infer<typeof storedServerSchema>;
export type StoredCliAccount = z.infer<typeof storedAccountSchema>;
export type CliConfigData = z.infer<typeof cliConfigFileSchema>;

export interface ResolvedServerTarget {
  id: string;
  name: string;
  apiUrl: string;
  sessionToken: string;
  username: string;
  role: TeamRole;
  fingerprint: string | null;
  publicKey: string | null;
  source: "saved" | "dev" | "ephemeral";
}

export function resolveCliHomeDirectory(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home = homedir(),
): string {
  const override = env.OPENBOT_CLI_HOME?.trim();
  if (override) {
    const pathApi = platform === "win32" ? win32 : posix;
    return pathApi.isAbsolute(override) ? pathApi.normalize(override) : join(process.cwd(), override);
  }
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim() || win32.join(home, "AppData", "Local");
    return win32.join(localAppData, "OpenBot", "cli");
  }
  if (platform === "darwin") {
    return posix.join(home, "Library", "Application Support", "OpenBot", "cli");
  }
  const xdgConfig = env.XDG_CONFIG_HOME?.trim();
  if (xdgConfig && posix.isAbsolute(xdgConfig)) return posix.join(xdgConfig, "openbot-cli");
  return posix.join(home, ".config", "openbot-cli");
}

export function resolveDevConnectionFilePath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home = homedir(),
): string {
  const stackId = env.OPENBOT_DEV_STACK_ID?.trim();
  const stackName = stackId && /^\d+$/u.test(stackId) ? stackId : "default";
  const override = env.OPENBOT_DEV_REGISTRY_DIR?.trim();
  if (override && isAbsolute(override)) {
    const pathApi = platform === "win32" ? win32 : posix;
    return pathApi.join(pathApi.normalize(override), "remote", `connection-${stackName}.json`);
  }
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim() || win32.join(home, "AppData", "Local");
    return win32.join(localAppData, "OpenBot", "openbot-dev-instances", "remote", `connection-${stackName}.json`);
  }
  if (platform === "darwin") {
    return posix.join(home, "Library", "Caches", "OpenBot", "dev", "remote", `connection-${stackName}.json`);
  }
  const runtimeDir = env.XDG_RUNTIME_DIR?.trim();
  if (runtimeDir && posix.isAbsolute(runtimeDir)) {
    return posix.join(runtimeDir, "openbot-dev", "remote", `connection-${stackName}.json`);
  }
  return posix.join(home, ".cache", "openbot", "dev", "remote", `connection-${stackName}.json`);
}

function emptyConfig(): CliConfigData {
  return {
    version: 1,
    activeServerId: null,
    servers: [],
    account: null,
  };
}

function registerConfigSecrets(config: CliConfigData): void {
  for (const server of config.servers) {
    registerSecretValue(server.sessionToken, { allowShort: true });
  }
  if (config.account) {
    registerSecretValue(config.account.sessionToken, { allowShort: true });
  }
}

export interface CliConfigStoreApi {
  readonly configPath: string;
  load(): Effect.Effect<CliConfigData, CliConfigError>;
  save(config: CliConfigData): Effect.Effect<void, CliConfigError>;
  upsertServer(server: StoredCliServer, makeActive?: boolean): Effect.Effect<CliConfigData, CliConfigError>;
  removeServer(idOrName: string): Effect.Effect<StoredCliServer, CliConfigError>;
  selectServer(idOrName: string): Effect.Effect<StoredCliServer, CliConfigError>;
  saveAccount(account: StoredCliAccount | null): Effect.Effect<CliConfigData, CliConfigError>;
  pinHostKey(hostId: string, publicKey: string): Effect.Effect<void, CliConfigError>;
  readDevServer(): Effect.Effect<ResolvedServerTarget | null, CliConfigError>;
  resolveTarget(options: {
    serverSelector?: string | undefined;
    url?: string | undefined;
    token?: string | undefined;
    useDev?: boolean | undefined;
  }): Effect.Effect<ResolvedServerTarget, CliConfigError>;
}

export class CliConfigStore extends Context.Service<CliConfigStore, CliConfigStoreApi>()(
  "@openbot/cli/CliConfigStore",
) {
  static layer(homeDirectory = resolveCliHomeDirectory()): Layer.Layer<CliConfigStore> {
    const configPath = join(homeDirectory, "config.json");

    const load = Effect.fn("CliConfigStore.load")(function* (): Effect.fn.Return<CliConfigData, CliConfigError> {
      const text = yield* Effect.tryPromise({
        try: () => readFile(configPath, "utf8"),
        catch: (cause) => cause,
      }).pipe(
        Effect.catch((cause) => {
          if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") {
            return Effect.succeed<string | null>(null);
          }
          return Effect.fail(
            new CliConfigError({
              message: `Could not read CLI configuration at ${configPath}: ${cause instanceof Error ? cause.message : String(cause)}`,
            }),
          );
        }),
      );
      if (text === null || text.trim().length === 0) return emptyConfig();
      const parsed = yield* Effect.try({
        try: () => cliConfigFileSchema.parse(JSON.parse(text)),
        catch: (cause) =>
          new CliConfigError({
            message: `CLI configuration at ${configPath} is invalid: ${cause instanceof Error ? cause.message : String(cause)}`,
          }),
      });
      registerConfigSecrets(parsed);
      return parsed;
    });

    const save = Effect.fn("CliConfigStore.save")(function* (
      config: CliConfigData,
    ): Effect.fn.Return<void, CliConfigError> {
      registerConfigSecrets(config);
      const directory = dirname(configPath);
      const tempPath = `${configPath}.tmp-${randomUUID()}`;
      const serialized = `${JSON.stringify(config, null, 2)}\n`;
      yield* Effect.tryPromise({
        try: async () => {
          await mkdir(directory, { recursive: true, mode: 0o700 });
          await writeFile(tempPath, serialized, { encoding: "utf8", mode: 0o600 });
          await chmod(tempPath, 0o600).catch(() => undefined);
          await rename(tempPath, configPath);
        },
        catch: (cause) =>
          new CliConfigError({
            message: `Could not save CLI configuration: ${cause instanceof Error ? cause.message : String(cause)}`,
          }),
      }).pipe(
        Effect.onError(() =>
          Effect.tryPromise({
            try: () => rm(tempPath, { force: true }),
            catch: () => undefined,
          }).pipe(Effect.ignore),
        ),
      );
    });

    const matchServer = (servers: readonly StoredCliServer[], query: string): StoredCliServer | undefined => {
      const normalized = query.trim().toLowerCase();
      return (
        servers.find((server) => server.id === query.trim()) ??
        servers.find((server) => server.name.toLowerCase() === normalized) ??
        servers.find((server) => server.id.toLowerCase().startsWith(normalized))
      );
    };

    const upsertServer = Effect.fn("CliConfigStore.upsertServer")(function* (
      server: StoredCliServer,
      makeActive = true,
    ): Effect.fn.Return<CliConfigData, CliConfigError> {
      const current = yield* load();
      const others = current.servers.filter((candidate) => candidate.id !== server.id);
      const next: CliConfigData = {
        ...current,
        activeServerId: makeActive || current.activeServerId === null ? server.id : current.activeServerId,
        servers: [...others, server],
      };
      yield* save(next);
      return next;
    });

    const removeServer = Effect.fn("CliConfigStore.removeServer")(function* (
      idOrName: string,
    ): Effect.fn.Return<StoredCliServer, CliConfigError> {
      const current = yield* load();
      const target = matchServer(current.servers, idOrName);
      if (!target) {
        return yield* new CliConfigError({ message: `Server "${idOrName}" was not found in saved servers.` });
      }
      const remaining = current.servers.filter((candidate) => candidate.id !== target.id);
      const nextActive = current.activeServerId === target.id ? (remaining[0]?.id ?? null) : current.activeServerId;
      yield* save({
        ...current,
        activeServerId: nextActive,
        servers: remaining,
      });
      return target;
    });

    const selectServer = Effect.fn("CliConfigStore.selectServer")(function* (
      idOrName: string,
    ): Effect.fn.Return<StoredCliServer, CliConfigError> {
      const current = yield* load();
      const target = matchServer(current.servers, idOrName);
      if (!target) {
        return yield* new CliConfigError({ message: `Server "${idOrName}" was not found in saved servers.` });
      }
      yield* save({
        ...current,
        activeServerId: target.id,
      });
      return target;
    });

    const saveAccount = Effect.fn("CliConfigStore.saveAccount")(function* (
      account: StoredCliAccount | null,
    ): Effect.fn.Return<CliConfigData, CliConfigError> {
      const current = yield* load();
      const next: CliConfigData = { ...current, account };
      yield* save(next);
      return next;
    });

    const pinHostKey = Effect.fn("CliConfigStore.pinHostKey")(function* (
      hostId: string,
      publicKey: string,
    ): Effect.fn.Return<void, CliConfigError> {
      const current = yield* load();
      if (!current.account) return;
      if (current.account.pinnedHostKeys[hostId] === publicKey) return;
      yield* save({
        ...current,
        account: {
          ...current.account,
          pinnedHostKeys: {
            ...current.account.pinnedHostKeys,
            [hostId]: publicKey,
          },
        },
      });
    });

    const readDevServer = Effect.fn("CliConfigStore.readDevServer")(function* (): Effect.fn.Return<
      ResolvedServerTarget | null,
      CliConfigError
    > {
      const devPath = resolveDevConnectionFilePath();
      const text = yield* Effect.tryPromise({
        try: () => readFile(devPath, "utf8"),
        catch: () => null,
      }).pipe(Effect.catch(() => Effect.succeed<string | null>(null)));
      if (!text) return null;
      const parsed = devConnectionFileSchema.safeParse(
        (() => {
          try {
            return JSON.parse(text);
          } catch {
            return null;
          }
        })(),
      );
      if (!parsed.success) return null;
      registerSecretValue(parsed.data.sessionToken, { allowShort: true });
      return {
        id: parsed.data.serverId,
        name: parsed.data.serverName,
        apiUrl: parsed.data.apiUrl,
        sessionToken: parsed.data.sessionToken,
        username: parsed.data.username,
        role: parsed.data.role ?? "owner",
        fingerprint: parsed.data.fingerprint,
        publicKey: parsed.data.publicKey,
        source: "dev",
      };
    });

    const resolveTarget = Effect.fn("CliConfigStore.resolveTarget")(function* (options: {
      serverSelector?: string | undefined;
      url?: string | undefined;
      token?: string | undefined;
      useDev?: boolean | undefined;
    }): Effect.fn.Return<ResolvedServerTarget, CliConfigError> {
      const explicitUrl = options.url?.trim() || process.env.OPENBOT_SERVER_URL?.trim();
      const explicitToken = options.token?.trim() || process.env.OPENBOT_SERVER_TOKEN?.trim();
      if (explicitUrl && explicitToken) {
        registerSecretValue(explicitToken, { allowShort: true });
        return {
          id: "ephemeral",
          name: explicitUrl,
          apiUrl: explicitUrl,
          sessionToken: explicitToken,
          username: "cli",
          role: "member",
          fingerprint: null,
          publicKey: null,
          source: "ephemeral",
        };
      }
      if (options.useDev) {
        const dev = yield* readDevServer();
        if (!dev) {
          return yield* new CliConfigError({
            message:
              "No local OpenBot development host connection file was found. Run `bun run dev:test-client` or `openbot server login`.",
          });
        }
        return dev;
      }
      const config = yield* load();
      if (options.serverSelector) {
        const matched = matchServer(config.servers, options.serverSelector);
        if (!matched) {
          return yield* new CliConfigError({ message: `Server "${options.serverSelector}" was not found.` });
        }
        return { ...matched, source: "saved" };
      }
      const active =
        (config.activeServerId ? config.servers.find((server) => server.id === config.activeServerId) : undefined) ??
        config.servers[0];
      if (active) {
        return { ...active, source: "saved" };
      }
      const devFallback = yield* readDevServer();
      if (devFallback) return devFallback;
      return yield* new CliConfigError({
        message:
          "No OpenBot server is configured. Connect with `openbot server login --url <url> --username <user> --password <pass>` or `openbot server add --url <url> --token <token>`.",
      });
    });

    return Layer.succeed(
      CliConfigStore,
      CliConfigStore.of({
        configPath,
        load,
        save,
        upsertServer,
        removeServer,
        selectServer,
        saveAccount,
        pinHostKey,
        readDevServer,
        resolveTarget,
      }),
    );
  }
}
