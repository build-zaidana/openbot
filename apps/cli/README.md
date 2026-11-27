# OpenBot CLI and TUI (`@openbot/cli`)

`apps/cli` is the terminal client for OpenBot. It connects to OpenBot Team API hosts (local development instances, loopback/LAN hosts, or HTTP/HTTPS Team API endpoints) and to the OpenBot Account Directory.

## Quick start

Run from the repository root:

```bash
bun run cli -- --help
bun run cli -- tui --dev
```

Or connect to an OpenBot server:

```bash
bun run cli -- server login --url http://127.0.0.1:<port> --username <user> --password <password>
bun run cli -- tui
```

## Features

- **Interactive TUI (`openbot tui`)**: Full-screen split-pane terminal workspace with Agents, Side Threads, Multi-Agent Channels, and Pending Attention (Approvals & Prompts), live token streaming, differential ANSI rendering, keyboard navigation, and slash commands (`/agent`, `/thread new`, `/main`, `/channel`, `/new`, `/stop`, `/clear`, `/approve`, `/decline`, `/answer`, `/refresh`, `/help`, `/quit`).
- **Scriptable CLI**: Subcommands for `server`, `auth`, `cloud`, `agents`, `chat`, `history`, `threads`, `queue`, `channels`, `approvals`, `prompts`, and `events`, with `--json` output and piped `stdin` support.
- **Security**:
  - Verifies host Ed25519 challenge-response identity signatures (`/v1/identity?challenge=...`) and pins server public keys and fingerprints.
  - Registers all tokens and passwords with `@openbot/logging` (`registerSecretValue`) and never prints credentials in `server list`, `status`, or error messages.
  - Sanitizes untrusted server and message text against terminal escape injection (CSI, OSC, C0/C1 control sequences).
  - Writes configuration atomically with `0600` file permissions inside a `0700` directory (`OPENBOT_CLI_HOME` overrides the path).
