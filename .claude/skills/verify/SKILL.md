---
name: verify
description: Run an isolated daemon and drive the ccmsg web UI.
---

# Verify ccmsg web UI

When other workers are editing the same working copy, verify your commit in an isolated throwaway workspace under the temp base (`jj workspace add --name <name> -r <commit> <temp base>/ws-<name>`, then `bun install --frozen-lockfile`), and launch both the daemon and `--plugin-dir` from that workspace. Remove it with `jj workspace forget <name>` when done.

## Basic flow

1. Start an isolated foreground daemon on an unused loopback port:

```bash
state_dir=$(mktemp -d)
config_dir=$(mktemp -d)
data_dir=$(mktemp -d)
HOME=$(mktemp -d) \
CCMSG_STATE_DIR="$state_dir" \
CCMSG_CONFIG_DIR="$config_dir" \
CCMSG_DATA_DIR="$data_dir" \
CCMSG_HTTP_BIND=127.0.0.1:18642 \
  bun packages/daemon/src/index.ts --foreground
```

- **Why isolate `HOME`**: Session Search scans `$HOME/.claude*`, so using the real `HOME` reads real config directories' transcripts.
- **Exception (real `claude` launch/restart)**: An isolated `HOME` breaks `apiKeyHelper` authentication. If you only need to keep Session Search off real config directories, narrow `CCMSG_CLAUDE_CONFIG_DIRS` instead of isolating `HOME`. If both constraints conflict, record which one the run prioritized in your findings.
- **Non-default state dir behavior**: A daemon with a non-default `CCMSG_STATE_DIR` serves no Claude config directories automatically—it only tracks sessions that `hello` to it. To expose a fixture config dir, set `CCMSG_CLAUDE_CONFIG_DIRS` (colon-separated absolute paths). Never list a real config dir (`~/.claude*`) there, or the daemon will reach live sessions in it.

2. Open `http://127.0.0.1:18642/` with `playwright-cli` in a fresh named session (pick another port if `18642` is busy).
3. Drive the target user flow. For Session Search, verify the form, daemon response, result click, Timeline state, and `localStorage`-backed pin state.
4. Capture a focused snapshot/screenshot and browser-visible state (`aria-pressed`, counters, highlights, error text).
5. Close the browser session and stop the isolated daemon.

## Start a test session without the trust dialog

A real `claude` started in an unfamiliar cwd pauses at the "Quick safety check" trust dialog before plugins load.

### With an isolated `CLAUDE_CONFIG_DIR`

Seed trust and onboarding flags in `$config_dir/.claude.json` before launching. Always resolve the cwd with `pwd -P` so the key uses `/private/var/...` rather than `/var/...` (`docs/findings/2026-11-02-verify-trust-seed.md`):

```bash
cwd=$(cd "$cwd" && pwd -P)
jq -n --arg p "$cwd" '{theme:"dark",hasCompletedOnboarding:true,projects:{($p):{hasTrustDialogAccepted:true}}}' > "$config_dir/.claude.json"
```

When deriving `$config_dir/settings.json` from a real one, drop `apiKeyHelper`, the `ANTHROPIC_*` keys of `env`, `enabledPlugins`, and `extraKnownMarketplaces`, and load the module under test with `--plugin-dir <workspace>`. Copied `enabledPlugins` / `extraKnownMarketplaces` make Claude Code install the published plugins into the test config dir in the background: the install reloads every module mid-run and the published ccmsg starts its own daemon (`docs/findings/2026-12-10-watch-child-process.md`).

### With a real (logged-in) config dir

Do not overwrite the real `.claude.json`. Instead, borrow a pre-trusted cwd from the pool and release it when finished:

```bash
cwd=$(scripts/verify-cwd.ts acquire)   # empty git repo under ~/.local/state/ccmsg/tmp-test-trusted-dirs/NN
# ... run claude in "$cwd" ...
scripts/verify-cwd.ts release NN
```

Pool design notes (`docs/findings/2026-11-02-verify-cwd-pool.md`):

- The pool lives at a fixed path (not under temp base) because Claude Code keys trust by realpath; stable paths can be trusted once permanently via `scripts/verify-cwd.ts register`.
- Each `NN` is its own git repo inside a parent repo with `.gitignore` `*`, isolating git discovery. The directory holds no durable data and is recreated on demand.

## Safety: never deliver into a session kawaz is using

Even an isolated daemon delivers directly into a real session's harness socket if it receives a `hello` (with `role: "session"`) or `send_message` targeting that session's sid and config dir. Delivering into a dedicated test session is fine; delivering into kawaz's active working session is never acceptable.

- **Use a dedicated test session**: Launch one in a throwaway jj workspace or temp directory with `--name "🤖ccmsg-verify-<topic>"` (the `🤖` prefix marks bot-run test sessions in `ccmsg peers`, hyoui, and the web UI). Stop it and forget the workspace when finished. (A fake harness socket in the temp base is also fine when a full Claude process is unnecessary.)
- **Never reuse existing sids**: Never copy a sid from `ccmsg peers`, `sessions/*.json`, or a transcript path into a `hello` or `send_message` target.
- **Unset inherited session variables**: A `claude` spawned from your Bash tool inherits your session's environment, causing transcript saving to turn off and `claude agents --json` to omit it. Always strip inherited variables:

```bash
env -u CLAUDE_CODE_CHILD_SESSION -u CLAUDE_CODE_SESSION_ID \
  -u CLAUDE_CODE_MESSAGING_SOCKET -u CLAUDE_CODE_MESSAGING_TOKEN \
  -u CLAUDE_CODE_ENTRYPOINT -u CLAUDE_CODE_SESSION_ATTENDED -u CLAUDE_CODE_EXECPATH \
  -u HYOUI_SESSION_ID \
  claude --name "🤖ccmsg-verify-<topic>"
```

- **Terminal for `prompt.send`**: Unsetting `HYOUI_SESSION_ID` avoids pointing the test session at your own terminal (which fails with `no_terminal`, DR-0035 §3). Flows that test `prompt.send` must launch the test session inside its own hyoui terminal (`hyoui run --detached -- claude …`).
- **Permissions**: Never pass `--permission-mode bypassPermissions`. Grant only required tools via `--allowedTools` (e.g., `--allowedTools "Agent,SendMessage,Bash(ls:*)"`). Since `--allowedTools` is variadic, pass prompts for `claude -p` via stdin (`echo "<prompt>" | claude -p --allowedTools ...`).
- **Do not mutate user defaults**: Never run commands that persist to the real `settings.json` (`/effort`, `/model`, etc.). Use prompt steering or one-off `--settings '{"effortLevel":"high"}'`.
- **Pass all three `CCMSG_*_DIR` vars**: Give the test session the same `CCMSG_STATE_DIR`, `CCMSG_CONFIG_DIR`, and `CCMSG_DATA_DIR` as the isolated daemon. If a newer plugin is installed mid-run and triggers a daemon upgrade, the newly spawned daemon inherits only the env vars present in the session.
- **Subagent flows inside tmux**: Pass `--settings '{"teammateMode":"in-process"}'`. With agent teams enabled and `teammateMode: "auto"`, named Agents spawn in split panes as separate processes with their own sids and do not appear under the parent session's `subagents` (`docs/findings/2026-10-18-subagents-teammate-vs-subagent.md`).
