# `@openbot/cli`

Terminal CLI and full-screen interactive TUI client for OpenBot servers and OpenBot Cloud.

## Quick Start

```bash
bun run cli -- --help

bun run cli -- server login --url http://127.0.0.1:4190 --username owner --password <password>

bun run cli:tui
```

If a local OpenBot dev host is running (`bun run dev:test-client`), connect directly with `--dev` or save it with:

```bash
bun run cli -- server dev
bun run cli:tui -- --dev
```

## Highlights

- **Full Team API v3–v10 Support**: Negotiates protocol capabilities, verifies Ed25519 `/v1/identity` challenge signatures, and streams real-time events over `/v1/events` with automatic exponential-backoff reconnection and state resynchronization.
- **Rich Split-Pane TUI**:
  - Terminal Markdown rendering (fenced code blocks with syntax/diff highlighting, tables, headings, task lists, blockquotes, inline spans).
  - Multi-line composer (`Alt+Enter` / `Ctrl+J`) with **Bracketed Paste Mode** (`CSI ? 2004 h`) so multi-line pastes never auto-submit prematurely.
  - **SGR Mouse Tracking** (mouse wheel scrolling in conversation & sidebar, click-to-select tabs/items, toggleable via `/mouse` for native terminal text copy).
  - **Fuzzy Command Palette (`Ctrl+K` / `Ctrl+P`)** to jump across agents, side threads, channels, model settings, and actions.
  - Live autocomplete popup for `/slash` commands and `@agent` mentions.
  - **Interactive Attention Modal (`Ctrl+A`)**: one-key `Y`/`N` approval responder and interactive arrow-key picker for single/multi-select agent prompts.
  - **Interactive Model & Effort Picker (`/model`)**: filter models, cycle reasoning effort (`low`, `medium`, `high`, `xhigh`), and toggle fast mode (`Ctrl+F`).
- **Security & Secret Redaction**:
  - Stores credentials atomically with `0700`/`0600` permissions (`~/.config/openbot-cli/config.json` or `OPENBOT_CLI_HOME`).
  - Registers all tokens and passwords with `@openbot/logging` redaction.
  - Sanitizes C0/C1/ESC/OSC terminal control sequences on all untrusted server and model output.

## CLI Subcommands

| Area | Examples |
| --- | --- |
| **TUI** | `openbot tui [--agent <name>]` |
| **Servers** | `openbot server list`, `login`, `join`, `add`, `dev`, `use`, `status`, `remove` |
| **Cloud** | `openbot auth login`, `status`, `logout`; `openbot cloud hosts`, `members`, `invites`, `invite` |
| **Agents & Models** | `openbot agents list`, `info`, `models`, `model <agent> <provider/model> --effort high --fast`, `create`, `compact`, `clear`, `delete` |
| **Chat & Files** | `openbot chat <agent> "Review this" --file ./notes.md [--thread <id> \| --new-thread] [--json]` |
| **History & Search** | `openbot history <agent>`, `openbot search "deployment" --threads` |
| **Side Threads** | `openbot threads list`, `start`, `stop`, `close`, `reopen`, `rename`, `delete` |
| **Queues** | `openbot queue list`, `interrupt`, `cancel`, `steer` |
| **Channels** | `openbot channels list`, `read`, `send <ch> "text" --file ./spec.md`, `create` |
| **Routines** | `openbot routines list <agent>`, `test <agent> <id>`, `delete <agent> <id>` |
| **Memories** | `openbot memories list <agent>`, `add <agent> <text>`, `delete <agent> <id>`, `clear <agent>` |
| **Attention & Events** | `openbot approvals list\|accept\|decline`, `openbot prompts list\|answer`, `openbot events --json` |

## Verification

```bash
bun run typecheck:cli
bun run test:cli
```
