// A session's folded status (DR-0020 Phase 1), as schemas (DR-0038): what the
// daemon reads off a session's transcript and the files beside it, answered
// to `session_status` / `session_status_subscribe` and pushed as
// `ev:"session_status"`.
import * as v from "valibot";
import { AgyConversationSummarySchema } from "./agy-view.ts";
import type { Output } from "./parse.ts";
import { SessionTurnStateSchema } from "./sidecar.ts";
import { WatchEndReasonSchema, WatchSpecSchema } from "./watch.ts";
import { WatchNoticeKindSchema } from "./watch-notice.ts";

/** DR-0020 Phase 1: folded current status of a session's transcript. */
export const SessionTodoSchema = v.object({
  id: v.string(),
  subject: v.string(),
  /** "pending" | "in_progress" | "completed" — open set (upstream may add values). */
  status: v.string(),
  owner: v.optional(v.string()),
  /** DR-0020: task ID list this task is blocked by, folded
   * from TaskUpdate's `addBlockedBy` input (or task_reminder attachment when
   * present). Sorted numerically-first (id は文字列だが実データは "1", "2" 形式
   * が主なので数値順に見せた方が読み手が直感的)。Empty array is omitted
   * (undefined) — the UI treats no field / empty the same way. */
  blocked_by: v.optional(v.array(v.string())),
  /** Same shape as `blocked_by` but for tasks this task blocks (TaskUpdate の
   * `addBlocks`)。UI では現状表示していないが、fold は対称に保つ。 */
  blocks: v.optional(v.array(v.string())),
});
export type SessionTodo = Output<typeof SessionTodoSchema>;

/** DR-0025 §1: one row of a workflow's phase progress (name + done/total
 * count). Present only when the workflow's state json (written on completion)
 * exists — its declared `phases` plus any `workflow_phase` entries of
 * `workflowProgress`. A still-running workflow has no such file, so `phases`
 * is intentionally undefined for it (running-workflow agents alone are folded
 * from the run directory's journal.jsonl). */
export const WorkflowPhaseStatusSchema = v.object({
  title: v.string(),
  done: v.number(),
  total: v.number(),
});
export type WorkflowPhaseStatus = Output<typeof WorkflowPhaseStatusSchema>;

/** DR-0025 §1: one agent belonging to a workflow. `agent_id` is the
 * `a<...>` slug that `transcript_read`'s `agent_id`/`run_id` resolver accepts
 * (see `TranscriptReadRequest`'s `agent_id` / `run_id`). Every rich field is optional because
 * the underlying `workflowProgress` entries carry different shapes for
 * `state === "done"`/`"error"`/`"progress"` (some omit `tokens`, `agent_type`,
 * `duration_ms`, etc.) and journal-only running rows expose almost nothing
 * beyond agentId + running flag. */
export const WorkflowAgentStatusSchema = v.object({
  agent_id: v.string(),
  label: v.optional(v.string()),
  model: v.optional(v.string()),
  agent_type: v.optional(v.string()),
  /** "done" | "error" | "progress" | "running" — open set: `done`/`error`/
   * `progress` come from the state json's workflow_agent entries, `running`
   * is synthesized when a journal `started` row has no matching `result`. */
  state: v.string(),
  tokens: v.optional(v.number()),
  tool_calls: v.optional(v.number()),
  phase_index: v.optional(v.number()),
  phase_title: v.optional(v.string()),
  last_tool: v.optional(v.string()),
  result_preview: v.optional(v.string()),
  error: v.optional(v.string()),
  /** epoch ms as recorded in the state json (numbers, not ISO strings). */
  started_at: v.optional(v.number()),
  duration_ms: v.optional(v.number()),
});
export type WorkflowAgentStatus = Output<typeof WorkflowAgentStatusSchema>;

export const SessionWorkflowStatusSchema = v.object({
  /** task-notification correlation id (Workflow result taskId). */
  task_id: v.string(),
  name: v.string(),
  summary: v.optional(v.string()),
  /** "running" | terminal task-notification values — open set. */
  status: v.string(),
  started_at: v.string(),
  ended_at: v.optional(v.string()),
  /** DR-0025 §1: the workflow's runId (`wf_XXXXXXXX-XXX`) folded from
   * the transcript's Workflow toolUseResult. Feeds the `run_id` argument of
   * `transcript_read` for agents that belong to this run. */
  run_id: v.optional(v.string()),
  /** DR-0025 §1: undefined while the workflow is running (no state json
   * yet); present once the completion-time state json exists. */
  phases: v.optional(v.array(WorkflowPhaseStatusSchema)),
  /** DR-0025 §1: workflow agents (from state json when available; from
   * journal.jsonl fallback while still running). Undefined = fold could not
   * find anything readable in the run directory. */
  agents: v.optional(v.array(WorkflowAgentStatusSchema)),
});
export type SessionWorkflowStatus = Output<typeof SessionWorkflowStatusSchema>;

export const SessionBackgroundStatusSchema = v.object({
  /** Monitor/Bash taskId or Agent agentId. */
  task_id: v.string(),
  kind: v.picklist(["monitor", "bash", "agent"]),
  description: v.string(),
  /** "running" | terminal task-notification values — open set. */
  status: v.string(),
  started_at: v.string(),
  ended_at: v.optional(v.string()),
  /** For kind=="agent", the spawn's `subagent_type` (`general-purpose`,
   * `Explore`, custom agent name...). Absent when the input row omitted it,
   * or when kind is not "agent". Not present for monitor/bash entries. */
  agent_type: v.optional(v.string()),
});
export type SessionBackgroundStatus = Output<typeof SessionBackgroundStatusSchema>;

/** What the main context runs on and how full it is. Two sources: the latest
 * non-sidechain, non-synthetic assistant row of the transcript, and the facts
 * the session's hooks module sends (SessionFacts, DR-0035 §3), which say what
 * the transcript cannot — the window Claude Code uses, environment overrides
 * included. Where the module sent the window or the effort, it is the
 * module's; the model is always the transcript's. A session without the module has no `window`,
 * and a client shows the fill without one rather than guess it. */
export const SessionContextUsageSchema = v.object({
  /** input_tokens + cache_read_input_tokens + cache_creation_input_tokens of
   * the latest response. Absent before the first response. */
  tokens: v.optional(v.number()),
  /** The context window Claude Code uses for the session's model, from the
   * hooks module. Absent without the module. */
  window: v.optional(v.number()),
  /** The transcript's raw message.model: the model that answered
   * (`claude-fable-5-1`), without the launch-time `[1m]`. */
  model: v.string(),
  /** Top-level `effort` of the transcript assistant row. Rows from older CC
   * versions (observed absent at ≤2.1.211) do not carry it, so it stays
   * optional. Latest observed value, taken from the same row as `model`. */
  effort: v.optional(v.string()),
  /** When `tokens` was observed: the assistant row's timestamp, or the
   * module's measure when that is newer. */
  timestamp: v.string(),
  /** The session's own model and effort, as its hooks module has them
   * (DR-0041 §5, §6): what the session runs on where no override is in
   * force. `model` is the name the session was started or switched with
   * (`fable[1m]`, `claude-fable-5-1`), `effort` that of the main thread's
   * requests before an override replaced it. The overrides' marks and the
   * selects' 🏛️ are read against these, while `model` and `effort` above
   * are what the requests ran on (the transcript's `model` is the model that
   * answered, an override's included). Absent without the module's facts,
   * and each field until the module knows it. */
  engine: v.optional(
    v.object({
      model: v.optional(v.pipe(v.string(), v.nonEmpty())),
      effort: v.optional(v.pipe(v.string(), v.nonEmpty())),
    }),
  ),
});
export type SessionContextUsage = Output<typeof SessionContextUsageSchema>;

/** Last transcript-observed activity for one agent-teams teammate. The TUI's
 * internal liveness state is unavailable, so `state` is an open-set estimate. */
export const SessionTeammateSchema = v.object({
  name: v.string(),
  /** Whether a successful Agent result with status:"teammate_spawned" was observed. */
  spawned: v.boolean(),
  agent_type: v.optional(v.string()),
  color: v.optional(v.string()),
  spawned_at: v.optional(v.string()),
  last_sent_at: v.optional(v.string()),
  last_received_at: v.optional(v.string()),
  /** "spawned" | "active" | "idle" | "stopped" — open set, based on the latest observed event. */
  state: v.string(),
  /** Model from `subagents/agent-*.meta.json` (fixed at spawn, raw value
   * including any `[1m]` suffix). Absent when no meta.json was found. */
  model: v.optional(v.string()),
});
export type SessionTeammate = Output<typeof SessionTeammateSchema>;

/** An agent tree node's state (DR-0025 §2): an agent is `active` from the
 * start of a turn until `AGENT_INACTIVE_AFTER_MS` after the turn ended (a
 * turn that starts within that keeps it `active`), and `inactive` otherwise.
 * Subagents of any depth, teammates and a workflow's members alike. */
export const AgentTreeNodeStateSchema = v.picklist(["active", "inactive"]);
export type AgentTreeNodeState = Output<typeof AgentTreeNodeStateSchema>;

/** How long after its turn ended an agent stays `active` (DR-0025 §2). */
export const AGENT_INACTIVE_AFTER_MS = 3 * 60 * 1000;

/** The fields of one agent tree node beside its children. */
const AgentTreeNodeFieldsSchema = v.object({
  /** stable id from the meta.json filename (`agent-<agentId>.meta.json`).
   * Used as the react key and as the `agentId` argument to
   * `agentTimelineHref`. */
  agent_id: v.string(),
  /** teammate name (agent-teams `name` from meta.json) — present only for
   * teammate nodes. When set, the TL link uses the teammate ref instead of
   * the agentId ref (they resolve the same transcript but the teammate
   * locator is the observable identity for agent-teams). */
  teammate_name: v.optional(v.string()),
  /** meta.json `agentType` — CC-side agent role (`Explore`, `general-purpose`,
   * a custom agent name, or the teammate role slug). Absent only when the
   * meta.json is malformed. */
  agent_type: v.optional(v.string()),
  /** meta.json `description` — the spawn call's description, verbatim. */
  description: v.optional(v.string()),
  /** meta.json `name` — the name the agent was spawned with (the `name` of
   * the Agent call), for any kind. Absent when the spawn named none. The
   * Timeline's agent bubbles look an agent up by it. */
  name: v.optional(v.string()),
  /** teammate-only fields (mirror SessionTeammate). */
  color: v.optional(v.string()),
  /** meta.json `model`, as the spawn recorded it: a resolved id for a
   * teammate, possibly the alias the call passed (`sonnet[1m]`) for a
   * subagent. The model the agent actually answers with is
   * `running_model`. */
  model: v.optional(v.string()),
  /** `message.model` of the agent's latest assistant row (not `<synthetic>`)
   * found in the last 128 KiB of its transcript, e.g. `claude-opus-5-5`.
   * Absent when that window holds none (the agent has not answered yet, or
   * its latest rows are longer than the window). */
  running_model: v.optional(v.string()),
  /** Top-level `effort` of the same row (`low` ... `max`). Absent with
   * `running_model`, or when the row carries none. */
  effort: v.optional(v.string()),
  team_name: v.optional(v.string()),
  /** meta.json `spawnDepth` (0-based; root's direct child = 0). */
  spawn_depth: v.number(),
  /** ノードの由来:
   *   - "teammate"        — agent-teams の長期在住メンバー (`taskKind ===
   *     "in_process_teammate"`)。
   *   - "subagent"        — 単発 Agent tool 起動 (sync/async 問わず)。
   *     plugin/skill 由来の `agentType`(`:` を含む) もこちらに含める。
   *   - "workflow_member" — `subagents/workflows/<runId>/agent-*.meta.json`
   *     配下のワークフロー構成員。ルート集約側では workflow run 単位に
   *     `AgentTreeGroups.workflows[]` としてネストされる。 */
  kind: v.picklist(["teammate", "subagent", "workflow_member"]),
  /** workflow_member 限定。所属 run の id (`wf_XXXXXXXX-XXX`)。 */
  workflow_id: v.optional(v.string()),
  /** Whether the agent is active (AgentTreeNodeStateSchema), from the
   * session's hooks module alone. */
  state: AgentTreeNodeStateSchema,
  /** transcript file mtime (ms since epoch), which the UI shows the age of
   * and orders by. */
  last_activity_ms: v.optional(v.number()),
});

/** Recursive agent tree rooted at the session, one node per
 * `subagents/agent-<agentId>.meta.json`. Direct children of the root session
 * appear at the top level of `SessionStatusSnapshot.agent_tree`; deeper
 * subagents nest under `children`. Depth is capped at 5 (the top level =
 * depth 0), matching CC's own spawnDepth ceiling: the depth counted is the
 * node's place in this tree (how many parents were found above it), not its
 * `spawn_depth`, and a node nested deeper than 5 is dropped with its
 * descendants. Nodes whose `meta.toolUseId` cannot be
 * located in any candidate parent transcript (orphan — parent already
 * rotated / never observed) are surfaced at the top level so they remain
 * navigable rather than silently disappearing.
 *
 * Design rationale: a type cannot be inferred from a schema that refers to
 * itself (TypeScript reports the circularity), so the recursive part — and
 * only it — is written as an interface that the schema is annotated with.
 * Every other field is the inferred type of AgentTreeNodeFieldsSchema. */
export interface AgentTreeNode extends Output<typeof AgentTreeNodeFieldsSchema> {
  /** child nodes, already depth-capped and dedup-guarded by transcript path. */
  readonly children: readonly AgentTreeNode[];
}
export const AgentTreeNodeSchema: v.GenericSchema<AgentTreeNode> = v.object({
  ...AgentTreeNodeFieldsSchema.entries,
  children: v.array(v.lazy(() => AgentTreeNodeSchema)),
});

/** workflow run 内の 1 フェーズ (title + 完了/総数 + 構成 member)。 */
export const AgentTreeWorkflowPhaseSchema = v.object({
  /** run が宣言した元の index (1 始まり、member の `phase_index` と同じ値)。
   * title が空で出ない phase があると飛び番になる。 */
  index: v.number(),
  title: v.string(),
  done: v.number(),
  total: v.number(),
  /** 当該フェーズに割り当てられた member (順序は drilldown 出現順)。 */
  members: v.array(AgentTreeNodeSchema),
});
export type AgentTreeWorkflowPhase = Output<typeof AgentTreeWorkflowPhaseSchema>;

/** 1 workflow run 分の subgroup。フェーズ情報の出典は `readWorkflowDrilldown`
 * (state.json → journal.jsonl の 2 段フォールバック、DR-0025 §1 / §2)。
 * `SessionWorkflowStatus.phases` / `.agents` と同じソースを再利用し、
 * TUI / SessionStatusView の phase 表示と数値を揃える。 */
export const AgentTreeWorkflowGroupSchema = v.object({
  /** `wf_XXXXXXXX-XXX` (RUN_ID_RE)。 */
  workflow_id: v.string(),
  /** run 全体の done/total (all agents 集計)。UI ヘッダの
   * 「Workflow wf_xxx  4/6」表示に使う。 */
  done: v.number(),
  total: v.number(),
  /** 宣言済みフェーズ (state.json 由来)。run 中で state.json が未生成の
   * 場合は空配列 (agents は `unassigned` に入る)。 */
  phases: v.array(AgentTreeWorkflowPhaseSchema),
  /** phase_index を持たない member (state.json 未生成の run 中、または
   * drilldown で phase を割り当てられなかった場合) の fallback bucket。
   * 通常は空で、空でない場合 UI は「(phase 未確定)」ヘッダで並べる。 */
  unassigned: v.array(AgentTreeNodeSchema),
  /** run 内 member で最も新しい `last_activity_ms`。run 単位のソート用。 */
  last_activity_ms: v.optional(v.number()),
  /** run を開始した subagent / teammate の agent id (その agent の transcript に
   * この run の `Workflow` の結果がある)。main が開始した run、または開始した
   * transcript が見つからない run では省略する (DR-0072 の追加の決定 1)。 */
  parent_agent_id: v.optional(v.string()),
});
export type AgentTreeWorkflowGroup = Output<typeof AgentTreeWorkflowGroupSchema>;

/** エージェントツリーのルート集約。workflow の run に属さない agent と、
 * workflow の run の 2 つに分ける。0 件なら空配列を返し、UI 側で
 * ヘッダごと非表示にする。 */
export const AgentTreeGroupsSchema = v.object({
  /** teammate と単発 Agent 起動 (plugin/skill 由来含む) を種類で分けずに
   * 並べる (`kind` は各ノードが持つ)。親子関係がある場合は `children` に
   * ネストする。 */
  agents: v.array(AgentTreeNodeSchema),
  /** ワークフロー run 単位。1 run = 1 subgroup。 */
  workflows: v.array(AgentTreeWorkflowGroupSchema),
});
export type AgentTreeGroups = Output<typeof AgentTreeGroupsSchema>;

/** Which kind of transcript record named a DR-0024 touched file. Display-only:
 * the webui leaves the session's own `read` entries out of the current
 * project's group, and authorization ignores it (every origin grants the same
 * exact-path read). `read` is the Read tool and the `! <cmd>` persisted-output
 * sidecar; `edit` is the tools that write (Write / Edit / MultiEdit /
 * NotebookEdit); `attachment` is file-shaped attachment rows. A path named by
 * several is reported once, by the first of `edit`, `read`, `attachment`,
 * whichever came first in the transcript. */
export const TouchedFileOriginSchema = v.picklist(["read", "edit", "attachment"]);
export type TouchedFileOrigin = Output<typeof TouchedFileOriginSchema>;

export const TouchedFileSchema = v.object({
  /** Root-relative (no leading `/`) for a file inside the session's
   * containment root — the spelling fs_read and the Files tree address it by —
   * and absolute for every other file. */
  path: v.string(),
  origin: TouchedFileOriginSchema,
});
export type TouchedFile = Output<typeof TouchedFileSchema>;

/** The API error the session's latest main-context turn ended on, folded off
 * the transcript for every session (DR-0039 §2): a harness-synthesized
 * API-error row observed as the last thing the main context did
 * (`{"type":"assistant","isApiErrorMessage":true,...}` with
 * `message.model === "<synthetic>"`). Claude Code writes these in the agent's
 * own voice — "Prompt is too long", "API Error: 500 ...", "You're out of extra
 * usage · resets 7pm", "Please run /login" — but they are the CLI reporting a
 * stopped turn, not the agent speaking, and the session sits idle until the
 * user intervenes.
 *
 * Only the *latest* turn counts: a later real assistant row clears this, so a
 * session that hit a transient connection error and recovered is not flagged.
 * Sidechain (subagent) error rows never set it — a failed subagent does not
 * stop the main context. */
export const SessionApiErrorSchema = v.object({
  /** Verbatim error text, so a client can show *why* the session stopped: the
   * row's text blocks concatenated. May be multi-line. */
  text: v.string(),
  /** ISO timestamp of the error row. */
  timestamp: v.string(),
  /** Claude Code's classification of the error: the row's `error` (an open
   * set, see AssistantRowSchema); absent when the row carries none. */
  kind: v.optional(v.string()),
});
export type SessionApiError = Output<typeof SessionApiErrorSchema>;

/** One entry of the session-error list: which session is stopped, and on what. */
export const SessionErrorEntrySchema = v.object({
  ...SessionApiErrorSchema.entries,
  sid: v.string(),
});
export type SessionErrorEntry = Output<typeof SessionErrorEntrySchema>;

/** DR-0026 workspace folder descriptor: one entry from the `folders[]` array
 * of a `*.code-workspace` file discovered under the session cwd, resolved to
 * a realpath. `path` is the allowlist key fs_list_workspace / fs_read_workspace
 * check against; `name` is display-only. */
export const WorkspaceFolderSchema = v.object({
  /** display name — `folders[].name` from the workspace file, or the folder's
   * basename when `name` is absent. Never empty. */
  name: v.string(),
  /** absolute realpath of the folder — allowlist prefix for fs_list_workspace
   * / fs_read_workspace. Never a trailing separator (except at filesystem
   * root itself). */
  path: v.string(),
  /** this folder is the session's cwd (`"."` in the workspace file). Decided
   * by the daemon with both sides realpath'd, so a cwd announced through a
   * symlink still matches its folder; absent on every other folder. */
  is_cwd: v.optional(v.literal(true)),
});
export type WorkspaceFolder = Output<typeof WorkspaceFolderSchema>;

/** Whether a person's input (user_prompt, DR-0035) can reach the session
 * now, judged before anything is sent from what the send itself depends on.
 * One variant per reason, so a client says why and what to do next:
 *
 * - `ready`: a live run has a hooks module (its sidecar is bound) and a hyoui
 *   terminal to press Enter on
 * - `no_module`: no live run of the session has a sidecar — the session was
 *   started with a plugin without the hooks module
 * - `no_terminal`: runs have a sidecar, but none named a hyoui terminal, so
 *   the module has no terminal to send Enter to
 * - `session_changed`: the process the session ran in now serves another
 *   session id (/clear, /resume)
 * - `ended`: the session is no longer running
 *
 * A send can still fail for what only the moment of sending shows (a dialog
 * open, the text not submitted); those reasons come back on user_prompt. */
export const SessionInputReadinessSchema = v.variant("kind", [
  v.object({ kind: v.literal("ready") }),
  v.object({ kind: v.literal("no_module") }),
  v.object({ kind: v.literal("no_terminal") }),
  v.object({ kind: v.literal("session_changed") }),
  v.object({ kind: v.literal("ended") }),
]);
export type SessionInputReadiness = Output<typeof SessionInputReadinessSchema>;

/** Whether the session's main thread is answering a turn now, and since when
 * (ISO), as its hooks module said (DR-0035 §3). */
export const SessionTurnSchema = v.object({
  state: SessionTurnStateSchema,
  since: v.string(),
});
export type SessionTurn = Output<typeof SessionTurnSchema>;

/** A subagent of the session running a turn now, as its hooks module said
 * (DR-0039 §6): `since` is when that turn started (ISO), absent when the
 * module did not see it start. */
export const SessionSubagentSchema = v.object({
  id: v.string(),
  description: v.optional(v.string()),
  type: v.optional(v.string()),
  since: v.optional(v.string()),
});
export type SessionSubagent = Output<typeof SessionSubagentSchema>;

/** A registration of the tool `watch` as its `status` answers it
 * (watchStatusOf, DR-0077 §10): the record without what only the module
 * reads, its times in ISO 8601, and its kind (`restart`'s value, with
 * `every`'s interval) and phase. */
export const WatchStatusSchema = v.object({
  id: v.string(),
  description: v.string(),
  kind: v.picklist(["never", "on_error", "every"]),
  every: v.optional(v.string()),
  phase: v.picklist(["running", "failing", "waiting"]),
  registration: WatchSpecSchema,
  registered_at: v.string(),
  cwd: v.string(),
  /** The session that runs it, or ran it last while it waits for one. */
  session_id: v.string(),
  runs: v.number(),
  failures: v.number(),
  last_run: v.optional(
    v.object({
      started_at: v.string(),
      ended_at: v.optional(v.string()),
      exit_code: v.optional(v.nullable(v.number())),
      signal: v.optional(v.string()),
      timed_out: v.optional(v.literal(true)),
      error: v.optional(v.string()),
    }),
  ),
  last_notice: v.optional(
    v.object({ at: v.string(), session_id: v.string(), delivered: v.boolean() }),
  ),
});
export type WatchStatus = Output<typeof WatchStatusSchema>;

/** How many characters of a notice's text the Status tab is sent: the whole
 * text is the conversation's, and the snapshot carrying it goes out at each
 * change of the fold. */
export const WATCH_NOTICE_TEXT_MAX = 4096;

/** How many registrations' notices the fold keeps, the newest. */
export const MAX_WATCH_NOTICE_ITEMS = 32;

/** The notices of one registration the transcript holds (DR-0077 §12,
 * WT-Q11): named by its `description`, how many, and the last, its text cut
 * at WATCH_NOTICE_TEXT_MAX characters (`truncated`). `ended` is the reason of
 * the text that it ended, once one came. */
export const SessionWatchNoticeSchema = v.object({
  id: v.string(),
  description: v.string(),
  count: v.number(),
  last: v.object({
    at: v.string(),
    kind: WatchNoticeKindSchema,
    text: v.string(),
    truncated: v.optional(v.literal(true)),
  }),
  ended: v.optional(WatchEndReasonSchema),
});
export type SessionWatchNotice = Output<typeof SessionWatchNoticeSchema>;

/** Which of the session's versions was older than the one installed when the
 * daemon restarted it on its own (DR-0079 §1, §7): its ccmsg module's, its
 * Claude Code's, or both. */
export const AutoRestartReasonSchema = v.picklist(["module", "claude", "both"]);
export type AutoRestartReason = Output<typeof AutoRestartReasonSchema>;

/** A version the session ran at (`from`) and the one installed (`to`). */
const VersionStepSchema = v.object({ from: v.string(), to: v.string() });

/** The last restart the daemon did of the session on its own (DR-0079 §11):
 * when (ISO), why, the versions of each axis that was older, and, when the
 * restart did not resume the session, what it came to. Kept in the daemon's
 * memory. */
export const SessionAutoRestartSchema = v.object({
  at: v.string(),
  reason: AutoRestartReasonSchema,
  module: v.optional(VersionStepSchema),
  claude: v.optional(VersionStepSchema),
  /** Why the restart did not resume the session (the error of
   * `session_restart`, or the launch command's exit code); absent when it
   * resumed. */
  failure: v.optional(v.string()),
});
export type SessionAutoRestart = Output<typeof SessionAutoRestartSchema>;

export const SessionStatusSnapshotSchema = v.object({
  todos: v.array(SessionTodoSchema),
  workflows: v.array(SessionWorkflowStatusSchema),
  background: v.array(SessionBackgroundStatusSchema),
  context: v.optional(SessionContextUsageSchema),
  /** Absent only for older/locally constructed snapshots; daemon snapshots carry an array. */
  teammates: v.optional(v.array(SessionTeammateSchema)),
  /** セッションが起点となるエージェントツリー (agent と workflow の run)。
   * `subagents/` が無い、または両方空のセッションでは省略される。
   * ノードは `AgentTreeNode` (深さ上限つきの再帰木) が並ぶ。
   * main を根とした 1 本の木への配置と並びは UI 側で行い (DR-0072)、daemon は
   * state を保持してそのまま返す。 */
  agent_tree: v.optional(AgentTreeGroupsSchema),
  /** The agy conversations the session started (DR-0066), newest first.
   * Left out when it started none. */
  agy_conversations: v.optional(v.array(AgyConversationSummarySchema)),
  /** DR-0024: the files the transcript names (file tools, file attachments,
   * `! <cmd>` sidecars), each once. Files inside the containment root are
   * root-relative; the rest are absolute — realpaths for existing targets, a
   * normalized lexical path for missing/deleted ones. The absolute entries are
   * exactly the allowlist accepted by fs_read_external, whatever their origin —
   * one list, so an allowlist consumer cannot honour one origin and forget
   * another. Root-relative entries grant nothing: fs_read already serves them. */
  touched_files: v.optional(v.array(TouchedFileSchema)),
  /** DR-0026: VS Code `.code-workspace` folders discovered directly under the
   * session's cwd. Each `path` is a realpath-resolved absolute directory —
   * the same absolute prefix accepted by fs_list_workspace / fs_read_workspace
   * as an allowlist for directory-scoped reads outside the containment root.
   * `name` mirrors the workspace file entry (falls back to basename when
   * `folders[].name` is absent). Deduplicated by realpath — the same folder
   * referenced twice (or via two different workspace files) appears once. */
  workspace_folders: v.optional(v.array(WorkspaceFolderSchema)),
  /** Present iff the session's latest main-context turn ended with a harness
   * API-error row — the session is stopped waiting for the user, not working.
   * Absent for a healthy session (see SessionApiError for the exact rule). */
  api_error: v.optional(SessionApiErrorSchema),
  /** Whether a person's input can reach the session (SessionInputReadiness).
   * Daemon snapshots carry it; absent only for locally constructed ones. */
  input_readiness: v.optional(SessionInputReadinessSchema),
  /** Whether the main thread is answering a turn. Absent for a session
   * without the hooks module, or before the module said. */
  turn: v.optional(SessionTurnSchema),
  /** The subagents running a turn now, which a person can add a message to
   * (user_message). Absent for a session without the hooks module, or before
   * the module said. */
  subagents: v.optional(v.array(SessionSubagentSchema)),
  /** The registrations of the tool `watch` the session's Status lists
   * (DR-0077 §21): those it runs, then the `owner: "cwd"` ones of its cwd,
   * each as `status` answers it. Left out when there are none. */
  watches: v.optional(v.array(WatchStatusSchema)),
  /** The notices of the tool `watch` the transcript holds, by registration,
   * the one noticed last first (DR-0077 §12). Left out when there are
   * none. */
  watch_notices: v.optional(v.array(SessionWatchNoticeSchema)),
  /** The last restart the daemon did of the session on its own (DR-0079
   * §11). Left out when it did none since it started. */
  auto_restart: v.optional(SessionAutoRestartSchema),
  /** Present while every Claude Code process of the session has ended
   * (DR-0080 §1): the latest round of the agents poll read whole the config
   * dir the session's transcript is in, and listed no process of the
   * session. Absent while the session has a process, and while the daemon
   * cannot tell: no round has read that dir whole (the poll off, the dir not
   * served or not read whole), or the transcript is not in a config dir's
   * `projects/`. */
  process_ended: v.optional(v.literal(true)),
});
export type SessionStatusSnapshot = Output<typeof SessionStatusSnapshotSchema>;
