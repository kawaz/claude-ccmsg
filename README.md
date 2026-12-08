# claude-ccmsg

> 🇯🇵 [README-ja.md](./README-ja.md)

Central daemon, web UI, and Claude Code plugin for managing multiple Claude Code sessions on a single host. Browse and interact with live or past sessions from a browser, send cross-session messages, trigger spoken notifications and permission requests, launch new sessions, reply to review comments, and delegate conversations to `agy`.

```mermaid
flowchart LR
  subgraph CC["Claude Code sessions"]
    HM["hooks module (7 tools)"]
    PIPE["ccmsg sidecar pipe"]
    PEER["peer messaging socket"]
    HM <--> PIPE
  end

  subgraph D["Central daemon (bun)"]
    UDS["daemon.sock (UDS)"]
    HTTP["HTTP / WebSocket (127.0.0.1:8642)"]
    SAY["say command (/usr/bin/say, etc.)"]
    LAUNCH["launch command (hyoui / claude, etc.)"]
    AGY["agy processes"]
  end

  CLI["User CLI (ccmsg)"]
  WEB["Web UI (browser / mobile)"]

  PIPE <--> UDS
  CLI <--> UDS
  D -- "direct injection" --> PEER
  D --> SAY
  D --> LAUNCH
  D <--> AGY
  HTTP <--> WEB
```

## Key Features

- **Web UI** — Browse live and past sessions, Timeline (transcript viewer with Markdown / SVG / Mermaid / TeX rendering, translation, search, bookmarks, read marks, and an agent tree with timelines for subagents and `agy` conversations), Files (view & edit), and Status (runtime info, restart, `autoMode` overrides, and secret handoff).
- **Direct session input** — Send prompts from the web UI directly into a session's composer, ask side questions in `btw` mode, or attach inline review comments (`comment_reply`) to messages and files.
- **Cross-session messaging (`send` / `peers`)** — Sessions message each other directly; the daemon delivers immediately via each recipient's peer messaging socket.
- **Voice notifications (`say`) & permission prompts (`permit`)** — Spoken alerts via macOS speech synthesis (or a custom command) paired with unread badges (🔔 / 🔐) in the web UI.
- **Session launching (`launch`) & `agy` delegation (`agy`)** — Start, resume, or fork Claude Code sessions via a configurable launch command, and run asynchronous conversations with Antigravity CLI (`agy`).

## Requirements & Installation

Requires [bun](https://bun.sh/) and **Claude Code 2.1.336 or later** (versions below 2.1.330 do not load the hooks module, and versions below 2.1.336 lack `$.process.open` for the daemon pipe; see [DR-0060](./docs/decisions/DR-0060-btw-mode.md) and [DR-0071](./docs/decisions/DR-0071-module-pipe-connection.md)).

```bash
claude plugin marketplace add kawaz/claude-ccmsg
claude plugin install ccmsg-v1@ccmsg-v1
```

Update:

```bash
claude plugin marketplace update ccmsg-v1
claude plugin update ccmsg-v1@ccmsg-v1
```

### Using `ccmsg` from your shell (PATH launcher)

The plugin's `bin/ccmsg` lives under a versioned plugin-cache directory and is not on `PATH` by default. To invoke `ccmsg` from a shell or launchd script, install the PATH launcher from a checkout of this repository (requires `jq`):

```bash
just install-launcher            # copies packages/cli/path-launcher.sh to ~/.local/bin/ccmsg
just install-launcher <dest>     # install to a custom path
```

- On each invocation, the launcher reads `$CLAUDE_CONFIG_DIR/plugins/installed_plugins.json` (`~/.claude` when unset) and `exec`s the installed version's `bin/ccmsg`, so plugin updates require no changes to `PATH`.
- Callers that do not inherit `CLAUDE_CONFIG_DIR` (such as launchd) must set it explicitly if using a config directory other than `~/.claude`.
- `install-launcher` refuses to overwrite anything other than a previous copy of itself. The plugin's own `bin/ccmsg` always runs its matching CLI version and never invokes the `PATH` launcher ([DR-0032](./docs/decisions/DR-0032-repo-split-protocol-first.md) §2.2-4).

## Web UI

The daemon serves the web UI at `http://127.0.0.1:8642` by default.

- **Input & attachments** — Messages sent from the composer are injected into the session's prompt box as normal user input ([DR-0035](./docs/decisions/DR-0035-user-input-via-composer-fill.md)). Files copied in Finder paste as attachments and directories paste as names; to paste a full path, use Finder's ⌘⌥C (Copy as Pathname).
- **`btw` mode** — With `btw` on in the input, the text goes to a fork of the session instead (a subagent that carries on the session's conversation, started by the session's ccmsg hooks module): its answer is shown only in the web UI, in the session's timeline right after where it was asked, and the session's own conversation never gets the question or the answer ([DR-0060](./docs/decisions/DR-0060-btw-mode.md)).
- **Access control** — Binding is loopback-only by default. Browser access is gated by `Origin` validation: loopback origins and a `tailscale serve` frontend targeting the same port are allowed automatically (zero config for remote/mobile access over your tailnet), and extra reverse-proxy origins can be added via `CCMSG_HTTP_ALLOW_ORIGIN` (comma-separated). A source-IP allowlist (`CCMSG_HTTP_ALLOW`, default loopback) provides defense in depth, and `CCMSG_HTTP_BIND` (comma-separated `host:port`, or `off`) overrides binding.
- **URL grammar** — Every view is addressable by URL (e.g., `/s/<sid>/timeline/…`, `/s/<sid>/files`, `/s/<sid>/status`, and read-only legacy room logs `/r/<room>` and `/r/<room>/m<mid>`). See [webui-url-grammar](./docs/design/webui-url-grammar.md) and [DR-0004](./docs/decisions/DR-0004-webui-architecture.md).

## Voice Notifications (`say` / `permit`) & Pronunciation Dictionary

When an agent calls `say` or `permit`, the daemon detects the call from pushed transcript rows, runs the speech command (macOS `/usr/bin/say` by default, customizable via `say_command` in config; see [say-command](./docs/design/say-command.md)), and renders a 🔔 / 🔐 bubble in the session's timeline.

- **Unread tracking** — The Sessions list shows per-session unread 🔔 / 🔐 counts so you can tell which session spoke. Read states persist across daemon restarts in `<state dir>/say-read.json` and `permit-state.json` and sync across browser tabs.
- **Pronunciation dictionary** — Before speaking, terms like `daemon` or `1Password` are replaced using `${XDG_CONFIG_HOME:-~/.config}/ccmsg/say-dictionary.tsv` (or `$CCMSG_CONFIG_DIR/say-dictionary.tsv`), formatted as `word<TAB>reading` (`#` for comments). The file is re-read on every utterance and overrides entries in the bundled dictionary ([DR-0045](./docs/decisions/DR-0045-say-speaks-in-tool-shown-from-transcript.md) §6–§7).

## Architecture Overview

See [docs/decisions/INDEX.md](./docs/decisions/INDEX.md) for all design decisions (starting with [DR-0001](./docs/decisions/DR-0001-central-daemon-architecture.md), [DR-0002](./docs/decisions/DR-0002-daemon-supervision.md), [DR-0003](./docs/decisions/DR-0003-wire-protocol.md), and [DR-0004](./docs/decisions/DR-0004-webui-architecture.md)).

- **Single host** — Self-contained on one machine without federation. Mobile access works over Tailscale as LAN remote access.
- **Plugin & daemon lifecycle** — The hooks module starts the daemon if needed on session start, `/clear`, and `/resume` (otherwise only the user-invoked `ccmsg` CLI starts it). In interactive sessions it registers 7 deferred tools (`send`, `say`, `peers`, `launch`, `permit`, `comment_reply`, `agy`) and adds to the session's context only a short guidance before the first turn (pointing to the tools' descriptions and the plugin's skill, and saying the web UI draws figures and math), once per conversation and again after a compaction.
- **Stateless delivery & storage** — The daemon stores no message logs of its own; session transcripts are the source of truth. Legacy room logs (`<data dir>/rooms/r<N>.jsonl`) are read-only ([DR-0036](./docs/decisions/DR-0036-retire-rooms-for-p2p.md)). Cross-session messages are written directly into the recipient's peer messaging socket and the daemon tells the sender whether it arrived, with no store-and-forward queue ([DR-0034](./docs/decisions/DR-0034-peer-socket-injection.md), [DR-0039](./docs/decisions/DR-0039-all-mods-and-typed-tools.md) §3).
- **Transport & authentication** — Local clients connect over a UNIX Domain Socket (`daemon.sock`, `0600` + UID check). The hooks module maintains a single persistent bidirectional connection through a child process (`ccmsg sidecar pipe`), multiplexing requests and replies in both directions; the daemon verifies the claimed session against the peer process's parent PID and `sessions/<pid>.json` ([DR-0071](./docs/decisions/DR-0071-module-pipe-connection.md); `http.sock` remains temporarily for older modules, [DR-0046](./docs/decisions/DR-0046-module-op-over-http.md)). The web UI speaks the same wire protocol over WebSocket (`/ws`), pinned to the User role and protected by loopback binding, IP allowlist, and `Origin` checks.
- **Clients** — The plugin's hooks module, the user CLI (`peers`, `agents`, `dump`, `status`, `daemon`, `stop`, and `notify` for injecting script notifications), and the web UI.

## Repository Layout

```text
CHANGELOG.md         # Per-version release notes (updated before version bumps, DR-0048)
bin/                 # Plugin-bundled CLI entrypoint (bin/ccmsg)
hooks/               # Claude Code hooks module source & bundle (register.bundle.js)
skills/ccmsg/        # Agent-facing ccmsg skill definition
packages/
  protocol/          # Shared schemas, types, constants, XDG paths (docs/design/protocol-package.md)
  daemon/            # Central daemon (bun)
  cli/               # CLI client (user CLI + hooks module subcommands)
  webui/             # Web UI (Hono + Preact, served by the daemon)
  testkit/           # Shared test utilities & preload environment
  translate-helper/  # macOS Translation.framework Swift helper
docs/
  decisions/         # DR-NNNN architectural decision records
  design/            # Design & contract documents
  runbooks/          # Operational & setup runbooks
  issue/             # Active issues (managed by claude-local-issue)
  findings/          # Empirical measurements & confirmed facts
  journal/           # Chronological notes
  research/          # Primary sources (verbatim design statements, etc.)
  inbox/             # Temporary note dropbox
  TESTING.md         # Testing conventions
  QUESTIONS.md       # Pending user decisions
```

## License

MIT — see [LICENSE](./LICENSE). Copyright (c) Yoshiaki Kawazu.
