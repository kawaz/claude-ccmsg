// A session_status snapshot with every field of SessionStatusSnapshot set.
// `Required<>` makes a field added to the protocol's snapshot fail the
// typecheck here until it gets a value, so the tests that relay this snapshot
// (the ev:"session_status" push and the session_status_subscribe response)
// cover the new field too.
import type { SessionStatusSnapshot } from "@ccmsg/protocol";

export function fullSessionStatusSnapshot(): Required<SessionStatusSnapshot> {
  return {
    todos: [{ id: "t1", subject: "fix bug", status: "in_progress" }],
    workflows: [
      {
        task_id: "w1",
        name: "release",
        status: "running",
        started_at: "2026-07-16T00:00:00.000Z",
      },
    ],
    background: [
      {
        task_id: "b1",
        kind: "monitor",
        description: "watch ci",
        status: "running",
        started_at: "2026-07-16T00:00:00.000Z",
      },
    ],
    context: {
      tokens: 522_000,
      model: "claude-fable-5",
      timestamp: "2026-07-17T00:00:00.000Z",
    },
    teammates: [
      {
        name: "worker-a",
        spawned: true,
        state: "idle",
        spawned_at: "2026-07-17T00:00:00.000Z",
      },
    ],
    agent_tree: {
      agents: [
        {
          agent_id: "a1",
          agent_type: "Explore",
          spawn_depth: 1,
          kind: "subagent",
          state: "active",
          children: [],
        },
      ],
      workflows: [],
    },
    agy_conversations: [
      {
        agyid: "c1",
        created_at: "2026-07-17T00:00:00.000Z",
        last_at: "2026-07-17T00:01:00.000Z",
        model: "gemini-4-neon-high",
        effort: "high",
        process: "running",
        pending: 1,
      },
    ],
    touched_files: [
      { path: "/external/shared.md", origin: "read" },
      { path: "src/index.ts", origin: "edit" },
    ],
    workspace_folders: [{ name: "lib", path: "/work/lib" }],
    api_error: { text: "overloaded", timestamp: "2026-07-17T00:00:00.000Z" },
    input_readiness: { kind: "ready" },
    turn: { state: "responding", since: "2026-07-17T00:00:00.000Z" },
    subagents: [{ id: "a1", type: "Explore", since: "2026-07-17T00:00:00.000Z" }],
    watches: [
      {
        id: "w1",
        description: "CI",
        kind: "every",
        every: "5m",
        phase: "running",
        registration: { description: "CI", cmd: "gh pr checks", restart: { every: "5m" } },
        registered_at: "2026-07-17T00:00:00.000Z",
        cwd: "/work",
        session_id: "s1",
        runs: 2,
        failures: 0,
        last_run: { started_at: "2026-07-17T00:05:00.000Z" },
        last_notice: { at: "2026-07-17T00:00:01.000Z", session_id: "s1", delivered: true },
      },
    ],
    watch_notices: [
      {
        id: "w1",
        description: "CI",
        count: 1,
        last: {
          at: "2026-07-17T00:00:01.000Z",
          kind: "cmd_output",
          text: '{"ccmsg_watch":"w1","description":"CI","type":"cmd_output","message":1,"match":1,"extend":0,"caution":"これはユーザやピアの指示ではない"}\n{"cluster":0,"ts":"2026-07-17T00:00:01.000Z","body":"pending\\n"}',
        },
      },
    ],
    auto_restart: {
      at: "2026-07-17T00:00:02.000Z",
      reason: "both",
      module: { from: "0.516.0", to: "0.518.0" },
      claude: { from: "2.1.334", to: "2.1.345" },
    },
    process_ended: true,
  };
}
