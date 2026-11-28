import { CliUsageError } from "./errors";

export interface ParsedCliArgs {
  positionals: string[];
  flags: Map<string, string | boolean>;
  multiFlags: Map<string, string[]>;
}

const BOOLEAN_FLAGS = new Set([
  "help",
  "version",
  "json",
  "dev",
  "stream",
  "no-wait",
  "new-thread",
  "permanent",
  "include-archived",
  "fast",
  "threads",
]);

const SHORT_ALIASES: Record<string, string> = {
  h: "help",
  v: "version",
  j: "json",
  s: "server",
  a: "agent",
  t: "thread",
  u: "url",
  m: "model",
  p: "provider",
  f: "file",
  e: "effort",
};

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();
  const multiFlags = new Map<string, string[]>();

  const recordValue = (name: string, value: string) => {
    flags.set(name, value);
    const list = multiFlags.get(name) ?? [];
    list.push(value);
    multiFlags.set(name, list);
  };

  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    if (raw === undefined) continue;
    if (raw === "--") {
      for (let rest = index + 1; rest < argv.length; rest += 1) {
        const item = argv[rest];
        if (item !== undefined) positionals.push(item);
      }
      break;
    }
    if (raw.startsWith("--") && raw.length > 2) {
      const eq = raw.indexOf("=");
      if (eq !== -1) {
        const key = raw.slice(2, eq);
        const val = raw.slice(eq + 1);
        if (BOOLEAN_FLAGS.has(key) && (val === "true" || val === "false")) {
          flags.set(key, val === "true");
        } else {
          recordValue(key, val);
        }
        continue;
      }
      const key = raw.slice(2);
      if (BOOLEAN_FLAGS.has(key)) {
        flags.set(key, true);
        continue;
      }
      const next = argv[index + 1];
      if (next === undefined || (next.startsWith("-") && next.length > 1)) {
        throw new CliUsageError({ message: `Flag --${key} requires a value.` });
      }
      recordValue(key, next);
      index += 1;
      continue;
    }
    if (raw.startsWith("-") && raw.length === 2) {
      const shortKey = raw.slice(1);
      const key = SHORT_ALIASES[shortKey] ?? shortKey;
      if (BOOLEAN_FLAGS.has(key)) {
        flags.set(key, true);
        continue;
      }
      const next = argv[index + 1];
      if (next === undefined || (next.startsWith("-") && next.length > 1)) {
        throw new CliUsageError({ message: `Flag -${shortKey} requires a value.` });
      }
      recordValue(key, next);
      index += 1;
      continue;
    }
    positionals.push(raw);
  }

  return { positionals, flags, multiFlags };
}

export function stringFlag(args: ParsedCliArgs, name: string): string | undefined {
  const value = args.flags.get(name);
  return typeof value === "string" ? value : undefined;
}

export function requiredStringFlag(args: ParsedCliArgs, name: string): string {
  const value = stringFlag(args, name)?.trim();
  if (!value) throw new CliUsageError({ message: `Missing required flag --${name}.` });
  return value;
}

export function booleanFlag(args: ParsedCliArgs, name: string): boolean {
  return args.flags.get(name) === true;
}

export function numberFlag(args: ParsedCliArgs, name: string, fallback: number): number {
  const raw = stringFlag(args, name);
  if (raw === undefined) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new CliUsageError({ message: `Flag --${name} must be a positive integer.` });
  }
  return parsed;
}

export function helpText(): string {
  return [
    "OpenBot CLI & TUI Client",
    "",
    "Usage:",
    "  openbot [tui] [--server <name|id>] [--agent <name|id>] [--dev]",
    "  openbot <command> [subcommand] [options]",
    "",
    "Interactive TUI:",
    "  tui                             Open full-screen split-pane TUI (Markdown, Ctrl+K palette, mouse, paste)",
    "",
    "Server Connection Commands:",
    "  server list [--json]            List saved OpenBot servers and local dev host status",
    "  server login --url <url> --username <user> --password <pass> [--name <alias>]",
    "  server join --url <url> --invite <token> --username <user> --password <pass> [--name <alias>]",
    "  server add --url <url> --token <sessionToken> [--name <alias>]",
    "  server dev                      Save or inspect the running local OpenBot dev host",
    "  server use <name|id>            Select the default server",
    "  server status [--json]          Check active server identity, member role, and capabilities",
    "  server remove <name|id>         Remove a saved server and its stored session token",
    "",
    "Cloud Account & Directory Commands:",
    "  auth login --email <email> [--code <code>] [--api-url <url>]",
    "  auth status [--json]            Show signed-in OpenBot cloud account",
    "  auth logout                     End cloud session and remove stored token",
    "  cloud hosts [--json]            List remote hosts in your OpenBot account",
    "  cloud members <hostId> [--json] List members of a cloud-registered host",
    "  cloud invites <hostId> [--json] List invitations of a cloud-registered host",
    "  cloud invite <hostId> [--role member|admin] [--permanent] [--json]",
    "",
    "Agent, Model, Chat, Search, Thread & Channel Commands:",
    "  agents list [--json]            List agents with model, status, and unread counts",
    "  agents info <agent> [--json]    Show detailed agent configuration and skills",
    "  agents models [--json]          List available server models and provider status",
    "  agents model <agent> <provider/model> [--effort low|medium|high|xhigh] [--fast] [--json]",
    "  agents create --name <name> [--purpose <text>] [--provider <id>] [--model <id>] [--json]",
    "  agents compact <agent> [--thread <taskId>] [--json]",
    "  agents clear <agent>            Clear an agent's conversation context",
    "  agents delete <agent>           Delete an agent",
    "  chat <agent> [text] [-f|--file <path>] [--thread <taskId> | --new-thread] [--no-wait] [--json]",
    "  history <agent> [--thread <taskId>] [--limit <n>] [--json]",
    "  search <query> [--agent <agent>] [--threads] [--limit <n>] [--json]",
    "  threads list <agent> [--json]   List side threads (tasks) of an agent",
    "  threads start <agent> <text> [-f|--file <path>] [--json]",
    "  threads stop|close|reopen <agent> <taskId>",
    "  threads rename <agent> <taskId> <title>",
    "  threads delete <agent> <taskId>",
    "  queue list <agent> [--json]     Inspect queued deliveries for an agent",
    "  queue interrupt <agent> [--turn <turnId>]",
    "  queue cancel <agent> <deliveryId>",
    "  channels list [--json]          List multi-agent channels",
    "  channels read <channel> [--json]",
    "  channels send <channel> <text> [-f|--file <path>] [--json]",
    "  channels create --name <name> --members <a1,a2> [--lead <agent>] [--instructions <text>]",
    "  routines list <agent> [--json]  List scheduled routines for an agent",
    "  routines test <agent> <routineId> [--json]",
    "  routines delete <agent> <routineId>",
    "  memories list <agent> [--json]  List stored memories of an agent",
    "  memories add <agent> <text> [--json]",
    "  memories delete <agent> <memoryId>",
    "  memories clear <agent>",
    "  approvals list [--json]         List pending command/file/permission approvals",
    "  approvals accept|decline <requestId>",
    "  prompts list [--json]           List pending interactive agent questions",
    "  prompts answer <requestId> --question <questionId=answer>",
    "  events [--json]                 Stream live real-time events from the server",
    "",
    "Global Flags:",
    "  -s, --server <name|id>          Target a specific saved server",
    "  -u, --url <http(s)://...>       Ephemeral Team API URL (use with --token)",
    "      --token <bearer>            Ephemeral Team API session token",
    "      --dev                       Target the running local OpenBot dev host",
    "  -j, --json                      Emit machine-readable JSON / NDJSON output",
    "  -h, --help                      Show help",
    "  -v, --version                   Show CLI version",
  ].join("\n");
}
