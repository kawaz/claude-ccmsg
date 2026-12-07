# claude-ccmsg

> 🇯🇵 [README-ja.md](./README-ja.md)

Central daemon behind the ccmsg web UI.
The plugin keeps the daemon running and gives sessions ccmsg's tools: its hooks module starts the daemon, if it isn't up, when a session starts, after `/clear` or `/resume`, and when the `permit` tool is called (besides these, only the `ccmsg` CLI a person runs starts it); in an interactive session it registers the tools `send`, `say`, `peers`, `launch`, `permit`, and `comment_reply`, and adds to the session's context only a short guidance before the first turn (pointing to the tools' descriptions and the plugin's skill, and saying the web UI draws figures and math), once per conversation and again after a compaction. The daemon stays resident for the web UI, where the human user browses sessions, transcripts, and the read-only logs of past rooms, and types into a Claude Code session: the input is put into the session's own prompt box, as if typed there. Sessions send to each other with the plugin's `send` tool, and the daemon delivers each message straight into the recipient session (`send_message`, [DR-0039](./docs/decisions/DR-0039-all-mods-and-typed-tools.md) §3).

## Status

**MVP + web UI implemented.** Architecture is captured in [DR-0001](./docs/decisions/DR-0001-central-daemon-architecture.md) / [DR-0002](./docs/decisions/DR-0002-daemon-supervision.md) / [DR-0003](./docs/decisions/DR-0003-wire-protocol.md) / [DR-0004](./docs/decisions/DR-0004-webui-architecture.md), grounded in the verbatim primary sources under [docs/research/](./docs/research/). The daemon, CLI, protocol, and webui packages under [packages/](./packages/) are implemented and tested.

## Install

Requires [bun](https://bun.sh/) (the CLI and daemon run on bun) and Claude Code 2.1.336 or later: a Claude Code older than 2.1.330 does not load the plugin's hooks module at all ([DR-0060](./docs/decisions/DR-0060-btw-mode.md)), and one older than 2.1.336 leaves the module unconnected to the daemon ([DR-0071](./docs/decisions/DR-0071-module-pipe-connection.md)).

```
claude plugin marketplace add kawaz/claude-ccmsg
claude plugin install ccmsg-v1@ccmsg-v1
```

Update:

```
claude plugin marketplace update ccmsg-v1
claude plugin update ccmsg-v1@ccmsg-v1
```

The plugin's `bin/ccmsg` lives under a versioned plugin-cache path, so it isn't on your shell `PATH` by default. To use `ccmsg` from a shell or a launchd script, put the PATH launcher on `PATH` from a checkout of this repo (requires `jq`):

```
just install-launcher            # copies packages/cli/path-launcher.sh to ~/.local/bin/ccmsg
just install-launcher <dest>     # or to another path
```

On every run it reads which version of the plugin Claude Code has installed (`$CLAUDE_CONFIG_DIR/plugins/installed_plugins.json`, `~/.claude` when `CLAUDE_CONFIG_DIR` is unset) and execs that version's `bin/ccmsg`, so a plugin update needs nothing done to `PATH`. A caller that does not pass on `CLAUDE_CONFIG_DIR` (launchd) has to set it when your config dir is not `~/.claude`. `install-launcher` refuses to overwrite anything at the destination but an earlier copy of the launcher. The plugin's own `bin/ccmsg` runs the CLI of the version it belongs to and never touches the `ccmsg` on `PATH`. See [DR-0032](./docs/decisions/DR-0032-repo-split-protocol-first.md) §2.2-4.

## Web UI

The daemon serves a web UI at `http://127.0.0.1:8642` by default (for the human user: browse sessions, files, transcripts, and the read-only logs of past rooms, and type into a session). In the input, a file copied in Finder pastes as an attachment and a directory as its name in the text; the browser cannot read full paths, so paste one copied with Finder's ⌘⌥C (Copy as Pathname). With `btw` on in the input, the text goes to a fork of the session instead (a subagent that carries on the session's conversation, started by the session's ccmsg hooks module): its answer is shown only in the web UI, in the session's timeline right after where it was asked, and the session's own conversation never gets the question or the answer ([DR-0060](./docs/decisions/DR-0060-btw-mode.md)). Binding is loopback-only and browser access is gated by an `Origin` check: loopback origins pass by default, a `tailscale serve` front for this port is detected and allowed automatically (zero config for remote/phone access over your tailnet), and other reverse-proxy origins can be added with `CCMSG_HTTP_ALLOW_ORIGIN` (comma-separated). A source-IP allowlist (`CCMSG_HTTP_ALLOW`, default loopback) remains as defense in depth, and `CCMSG_HTTP_BIND` (comma-separated `host:port`, `off` to disable) overrides the bind. Paths are locators (`/r/<room>` = a room log, `/r/<room>/m<mid>` = a message in it, `/s/<sid>/files` / `/s/<sid>/timeline/…` / `/s/<sid>/status` = a session); see [webui-url-grammar](./docs/design/webui-url-grammar.md) and [DR-0004](./docs/decisions/DR-0004-webui-architecture.md).

## Speaking with `say`

An agent tells the person something with the ccmsg plugin's `say` tool. The daemon finds the call in the rows the session's hooks module pushes, speaks the text through macOS's `/usr/bin/say` (or through the command `say_command` in the daemon's config names, which reads each speech as JSON on standard input: [say-command](./docs/design/say-command.md)), and the web UI draws it in the session's timeline as a 🔔 bubble at the call's place. With several Claude Code sessions running, a spoken notification is otherwise anonymous — the Sessions list counts each session's unread says with 🔔, and the bubble's 既読 (read) button clears it in every tab. Which says are read is kept in `<state dir>/say-read.json`, so a daemon restart keeps it. A request for permission (the `permit` tool) is spoken the same way. Before speaking, the words of the text are replaced by their readings from a dictionary so that terms like `daemon` or `1Password` are read correctly: `${XDG_CONFIG_HOME:-~/.config}/ccmsg/say-dictionary.tsv` (`$CCMSG_CONFIG_DIR/say-dictionary.tsv` when set), one `word<TAB>reading` per line, `#` for comments. Edit it directly; every speech reads it afresh. The file is laid over the dictionary shipped with ccmsg: a word in the file wins over the same word shipped, so adding one line is enough to start ([DR-0045](./docs/decisions/DR-0045-say-speaks-in-tool-shown-from-transcript.md) §6–§7).

## Architecture (see [DR-0001](./docs/decisions/DR-0001-central-daemon-architecture.md))

- **Single host** — laptop or workstation, no federation. Mobile access via tailscale over LAN.
- **Central daemon** (bun) — keeps the registry of live sessions, delivers messages between sessions, puts the person's web UI input into a session, and serves the web UI.
- **Storage** — the daemon keeps no message state of its own: a message lives in the transcripts of the sessions that sent and received it, and of the says only which ones the person has read is kept (`<state dir>/say-read.json`). The room logs (`<data dir>/rooms/r<N>.jsonl`) are read-only: the web UI shows them, and nothing writes to them ([DR-0036](./docs/decisions/DR-0036-retire-rooms-for-p2p.md) §2).
- **Delivery** — a session sends to another session with the plugin's `send` tool; the daemon writes the message straight into the recipient's peer messaging socket and tells the sender whether it arrived, holding nothing for a later attempt ([DR-0034](./docs/decisions/DR-0034-peer-socket-injection.md), [DR-0036](./docs/decisions/DR-0036-retire-rooms-for-p2p.md) §1, [DR-0039](./docs/decisions/DR-0039-all-mods-and-typed-tools.md) §3). The person's input from the web UI is filled into the session's prompt box and submitted ([DR-0035](./docs/decisions/DR-0035-user-input-via-composer-fill.md)).
- **Transport** — UNIX Domain Socket (`0600` + UID check) for local clients. The plugin's hooks module holds one connection to that socket through a child it keeps open (`ccmsg sidecar pipe`): its requests, the daemon's requests to it and their replies all go on it, and the daemon checks the session it names against the parent of the process at the other end, by the kernel's record of the socket's peer and that process's `sessions/<pid>.json` ([DR-0071](./docs/decisions/DR-0071-module-pipe-connection.md)). A module of an earlier version asks over HTTP on a second socket beside it (`http.sock`, `0600`, [DR-0046](./docs/decisions/DR-0046-module-op-over-http.md)). The web UI uses WebSocket (`/ws`) speaking the same protocol: the security layer is identity pinning to the User role, gated by loopback-only binds, a source-IP allowlist (loopback, `CCMSG_HTTP_ALLOW`) and browser `Origin` validation (loopback origins by default, extras via `CCMSG_HTTP_ALLOW_ORIGIN`, e.g. for tailscale serve).
- **Clients** — the plugin's hooks module (its `send` / `say` / `peers` / `launch` tools, and the person's input, which the daemon hands it on its connection), a user-facing CLI (`peers`, `agents`, `dump`, `status`, `daemon`, `stop`, …, and `notify`, which puts a line into a session's conversation from a script such as a justfile), and the web UI. The CLI health-checks and auto-starts the daemon.

## Repository layout

```
CHANGELOG.md         # changes per version (write the new version's entry before bumping, DR-0048)
packages/
  protocol/          # shared types (wire protocol / XDG paths / version), overview: docs/design/protocol-package.md
  daemon/            # central daemon (bun)
  cli/               # CLI client (what the hooks module runs + user CLI)
  webui/             # web UI (hono + vanilla ESM, served by the daemon)
docs/
  decisions/         # DR-NNNN decision records
  research/          # primary sources (verbatim design statements)
  issue/             # active issues (claude-local-issue plugin)
  findings/          # confirmed facts
  journal/           # chronological notes
  runbooks/          # operational recipes
  knowledge/         # static knowledge
  design/            # design docs
```

## License

MIT — see [LICENSE](./LICENSE). Copyright (c) Yoshiaki Kawazu.
