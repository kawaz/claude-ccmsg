// Pure display-derivations for the Status tab + TL mini panel + sidebar
// mini badge (DR-0020 Phase 2/3). Kept out of utils.ts as a standalone
// module: these fold a single
// SessionStatusSnapshot into summary/badge shapes and are exercised
// in isolation by session-status-view.test.ts — no store/DOM dependency.
import {
  type AgentInfo,
  type ErrorResponse,
  type RequestOverrideState,
  type SessionAutoRestart,
  type SessionContextUsage,
  type SessionRestartResponse,
  type SessionStatusSnapshot,
  type SessionWorkflowStatus,
  launchModelFromTranscript,
} from "@ccmsg/protocol";
import { requestValueInForce, requestValueTexts } from "./request-override-view.ts";
import { formatDateTime } from "./utils.ts";

/** Display shortening for model names: drops the redundant `claude-` prefix
 * ("claude-fable-5" → "fable-5"). Values without the prefix pass through
 * unchanged, and a `[1m]` suffix is kept — it carries real information
 * (launch-time 1M context pin). */
export function shortModel(model: string): string {
  return model.startsWith("claude-") ? model.slice("claude-".length) : model;
}

/** workflow の `workflowProgress` や `meta.json` では、呼び出し側が渡した値がそのまま記録されるため
 * `model` が短縮エイリアス ("haiku") と full ID ("claude-haiku-4-5-20251001") で混在することがある。
 * 表示名 ("Haiku 4.5") への変換は情報を落とすため行わず、既知エイリアスだけを full ID へ寄せる。
 * 未知の値はそのまま通す (新しいモデル alias を黙って切り落とさない)。
 * (docs/issue/archive/2026-07-21-session-tree-workflow-tui-parity.md の 6: モデル名の表記ゆれ) */
const MODEL_ALIAS_TO_CANONICAL: Record<string, string> = {
  haiku: "claude-haiku-4-5-20251001",
  sonnet: "claude-sonnet-5",
  opus: "claude-opus-4-7",
  fable: "claude-fable-5",
};
export function canonicalModelId(raw: string): string {
  return MODEL_ALIAS_TO_CANONICAL[raw] ?? raw;
}

/** 同一 workflow run が pause → resume を経ると、transcript に `Workflow` toolUseResult が
 * 異なる `taskId` で複数回追記され WORKFLOWS セクションに重複表示される。
 * 表示層で同一 `run_id` を 1 件に集約する:
 *   - running が 1 件でもあれば running のうち最新 (`started_at` 降順) を採用
 *   - すべて terminal なら `started_at` が最新のものを採用
 * `run_id` 未設定の旧形式 entry は落とさずそのまま通す。
 * 出現順は `run_id` グループの初回登場位置を保つ。
 * (docs/issue/archive/2026-07-21-session-tree-workflow-tui-parity.md の 5) */
export function dedupeWorkflowRunsByRunId(
  workflows: readonly SessionWorkflowStatus[],
): SessionWorkflowStatus[] {
  const groupsByRun = new Map<string, SessionWorkflowStatus[]>();
  const orderKeys: string[] = [];
  const passthrough: { key: string; wf: SessionWorkflowStatus }[] = [];
  for (const wf of workflows) {
    if (!wf.run_id) {
      const key = `#task:${wf.task_id}`;
      orderKeys.push(key);
      passthrough.push({ key, wf });
      continue;
    }
    const key = `#run:${wf.run_id}`;
    const bucket = groupsByRun.get(key);
    if (bucket) {
      bucket.push(wf);
    } else {
      groupsByRun.set(key, [wf]);
      orderKeys.push(key);
    }
  }
  const startedAtMs = (s: string): number => Date.parse(s) || 0;
  const pickRep = (bucket: SessionWorkflowStatus[]): SessionWorkflowStatus => {
    const running = bucket.filter((w) => w.status === "running");
    const candidates = running.length > 0 ? running : bucket;
    return candidates.reduce((best, w) =>
      startedAtMs(w.started_at) > startedAtMs(best.started_at) ? w : best,
    );
  };
  const result: SessionWorkflowStatus[] = [];
  const passthroughByKey = new Map(passthrough.map((p) => [p.key, p.wf] as const));
  for (const key of orderKeys) {
    const bucket = groupsByRun.get(key);
    if (bucket) result.push(pickRep(bucket));
    else {
      const wf = passthroughByKey.get(key);
      if (wf) result.push(wf);
    }
  }
  return result;
}

/** When the session's main thread started the turn it is answering now, or
 * null when it is not answering one or nothing has said (a session without
 * the hooks module). From the module's turn start and end (DR-0035 §3), which
 * reach the daemon as they happen. */
export function respondingSince(snapshot: SessionStatusSnapshot | undefined): string | null {
  const turn = snapshot?.turn;
  return turn?.state === "responding" ? turn.since : null;
}

/** What the session is doing, for a row's live dot and the Status tab:
 * `waiting` (with what for, verbatim: an upstream-controlled open set) while
 * Claude Code says a dialog waits for the person, else `responding` / `idle`
 * as the session's hooks module said (`turn`, DR-0035 §3). Null when no
 * module has said: the session's activity is then not known. */
export function formatAgentLiveState(agent: AgentInfo | undefined): string | null {
  if (agent?.status === "waiting") {
    return agent.waitingFor ? `waiting (${agent.waitingFor})` : "waiting";
  }
  return agent?.turn?.state ?? null;
}

/** Whether the Status tab offers a restart for the session whose agents row
 * is `agent` (DR-0028 「restart」): the daemon can launch, and the session's
 * process is there. The daemon resumes it in the config dir it runs in. */
export function restartOffered(agent: AgentInfo | undefined, launchAvailable: boolean): boolean {
  return launchAvailable && agent !== undefined;
}

/** What a restart came to, as the Status tab says it under its session
 * actions (and in the restart's dialog when it did not resume): the line, and
 * the launch command's output when it did not resume. */
export function restartResultText(reply: SessionRestartResponse | ErrorResponse): {
  /** Whether it resumed: the restart's form closes on it and stays open
   * otherwise, the person's text kept to try again. */
  ok: boolean;
  text: string;
  output?: { stdout: string; stderr: string };
} {
  if (reply.ok) {
    if (reply.exit_code === 0) return { ok: true, text: "再起動しました" };
    return {
      ok: false,
      text: `停止したが、起動コマンドが ${String(reply.exit_code)} で終わった (resume していない)`,
      output: { stdout: reply.stdout, stderr: reply.stderr },
    };
  }
  if (reply.error.code === "restart_timeout") {
    return { ok: false, text: "停止を確認できなかったので起動していない" };
  }
  return { ok: false, text: `再起動できなかった (${reply.error.code}): ${reply.error.msg}` };
}

/** The last restart the daemon did of the session on its own (DR-0079 §11),
 * as the Status tab says it beside a restart's result: whether it resumed the
 * session, and when and why (the versions of each axis that was older, and
 * what the daemon said when it did not resume it). */
export function autoRestartText(record: SessionAutoRestart): {
  ok: boolean;
  title: string;
  detail: string;
} {
  const ok = record.failure === undefined;
  const parts = [
    formatDateTime(record.at),
    ...(record.module ? [`ccmsg の module ${record.module.from} → ${record.module.to}`] : []),
    ...(record.claude ? [`Claude Code ${record.claude.from} → ${record.claude.to}`] : []),
    ...(record.failure !== undefined ? [record.failure] : []),
  ].filter((part) => part !== "");
  return {
    ok,
    title: ok
      ? "版が古く長く止まっていたので、自動で再起動しました"
      : "版が古く長く止まっていたので自動で再起動しようとしたが、resume していない",
    detail: parts.join(" · "),
  };
}

/** The ctx line's usage, in its parts: the fill (`10%`), the model and the
 * effort in force as their selects write them (DR-0041 §6.1), the model with
 * the context window after it (`fable-5-1[1m]`, no brackets when the window
 * is not known). */
export interface ContextUsageView {
  text: string;
  title: string;
  fill: string;
  /** The share of the window in use (`0.28`), for a gauge; null without the
   * window or before the first response. Not clamped: a session can report
   * more than its window. */
  ratio: number | null;
  /** The colour the share is drawn in on the ctx line: the warning colour
   * above 80%, the danger colour above 90%, judged on the whole percent the
   * line shows (80% itself has none). */
  tone?: "warn" | "danger";
  model: string;
  effort: string | null;
}

/** The ctx line's colour for a share of the window in use (`0.81`), judged on
 * the whole percent that is shown: above 80% warn, above 90% danger. */
export function contextFillTone(ratio: number): "warn" | "danger" | undefined {
  const percent = Math.round(ratio * 100);
  if (percent > 90) return "danger";
  if (percent > 80) return "warn";
  return undefined;
}

/** The ctx line's usage: the percentage of the window Claude Code reported
 * through the session's hooks module (`28%`), and the window in brackets after
 * the model (`fable-5-1[1m]`): the window is the model's, as the session runs
 * it. Without that window (a session without the module) the token count
 * stands alone (`280k`) and the model has no brackets: the window depends on
 * the model's default and on environment overrides the transcript does not
 * record, so it is not guessed. Before the first response there is no fill,
 * shown as `—`. The model (the transcript's ID without `claude-`,
 * `fable-5-1`) and the effort are the ones in force, written as their selects
 * show them (DR-0041 §6.1: an override's with its mark, `📌low`, else the
 * session's own; `overrides` is what ev:"request_override" says of the
 * session). Parts are joined with ` / `. */
export function formatContextUsage(
  ctx: SessionContextUsage,
  overrides?: RequestOverrideState,
): ContextUsageView {
  const { tokens, window } = ctx;
  const fill =
    tokens === undefined
      ? "—"
      : window !== undefined
        ? `${Math.round((tokens / window) * 100)}%`
        : `${Math.round(tokens / 1000)}k`;
  const ratio = tokens !== undefined && window !== undefined ? tokens / window : null;
  const tone = ratio !== null ? contextFillTone(ratio) : undefined;
  // model is always appended (DR-0020 addendum 2026-07-18); effort only when
  // the transcript row carried one (older CC rows lack the field) or an
  // override names one.
  const { model, effort } = requestValueTexts(ctx, overrides, shortModel);
  return {
    text: [fill, model, ...(effort !== null ? [effort] : [])].join(" / "),
    title:
      (tokens !== undefined ? `${tokens.toLocaleString("en-US")} tokens` : "no response yet") +
      (window !== undefined
        ? ` / context window ${window.toLocaleString("en-US")}`
        : " / context window unknown (the session has no ccmsg hooks module)") +
      ` / model ${ctx.model}` +
      (ctx.effort !== undefined ? ` / effort ${ctx.effort}` : ""),
    fill,
    ratio,
    ...(tone !== undefined ? { tone } : {}),
    model,
    effort,
  };
}

/** 「そのセッションが何で走っているか」を 1 か所から読むための候補。sidebar の
 * 行ごとに供給元が違う (購読中セッションだけが持つ context 観測、gateway の
 * 直近リクエスト、検索ヒットに凍結された値) ので、生の
 * 綴りだけを共通の形にして渡す。 */
export interface ModelEffortSource {
  /** Raw transcript / gateway spelling, e.g. "claude-fable-5[1m]". */
  model?: string;
  /** Raw effort spelling, e.g. "low". Older CC rows carry none. */
  effort?: string;
}

/** Sidebar の session 行が sid の左に出す `model/effort` の材料。 */
export interface ModelEffortInfo {
  /** 行に出す model の名前。起動のフォームと同じ短い名前 (`fable` / `opus` /
   * `sonnet` / `haiku`) に写せる時はそれ、写せない名前は `shortModel` の形。 */
  model: string;
  /** 報告されなかった行では null (古い CC 行や gateway 由来の候補)。 */
  effort: string | null;
}

/** Sidebar の session 行が sid の左に出す model と effort。行はこれを
 * `model/effort` (effort が無ければ model だけ) の 1 要素にする。
 *
 * 候補は優先順に渡し、**model を持つ最初の候補だけ**を採用する — effort は
 * model を報告したのと同じ観測に属する値なので、model を A から effort を B
 * から拾うと「その組み合わせで走ってはいない」表示になる。model が無ければ
 * 行に何も足さない (placeholder は出さない): 情報が無いことを示す文字列は、
 * sid の行の幅を潰すだけで読み手の判断を助けない。
 *
 * model は版も接尾辞も付けない短い名前 (`fable`) で出す。写せない名前
 * (別系統の model、`<synthetic>`) は open set なので落とさず `shortModel` の
 * 形で出す。 */
export function formatSessionModelEffort(
  sources: readonly (ModelEffortSource | undefined)[],
): ModelEffortInfo | null {
  const source = sources.find((s) => s?.model);
  if (!source?.model) return null;
  const effort = source.effort ?? null;
  return {
    model: launchModelFromTranscript(source.model) ?? shortModel(source.model),
    effort,
  };
}

/** Sidebar の session 行の `model/effort` (DR-0053 §4)。値の決め方は Status
 * タブの MODEL / EFFORT・TL 下の状態行と同じ `requestValueInForce` (DR-0041
 * §5): field ごとに単発の上書き、無ければ通しの上書き、無ければセッション自身
 * の値。セッション自身の値は、開いている間の購読の context (`ctx`) があれば
 * そこから取り、無ければ `fallbacks` (peers の行 → gateway の直近リクエスト →
 * ピンの凍結値) のうち model を持つ最初の候補の組を使う (候補どうしを混ぜない
 * のは `formatSessionModelEffort` と同じ理由)。表記は行のもの (family の短い
 * 名前、印なし) のまま。 */
export function sessionRowModelEffort(
  ctx: SessionContextUsage | undefined,
  overrides: RequestOverrideState | undefined,
  fallbacks: readonly (ModelEffortSource | undefined)[],
): ModelEffortInfo | null {
  const own = ctx === undefined ? fallbacks.find((s) => s?.model) : undefined;
  const model = requestValueInForce("model", ctx, overrides)?.value ?? own?.model;
  const effort = requestValueInForce("effort", ctx, overrides)?.value ?? own?.effort;
  return formatSessionModelEffort([{ model, effort }]);
}

/** TL 下ミニパネル (DR-0020 §2.1) の 1 行分。 */
export type MiniSummaryLineKind = "context" | "repo";
export interface MiniSummaryLine {
  kind: MiniSummaryLineKind;
  text: string;
  /** The repo line's parts: the repository's name (a link to its page when
   * `href` is there) and the session's workspace after it. */
  repo?: { name?: string; href?: string; ws?: string; sessionName?: string };
  /** The ctx line's parts. `usage` is there once the transcript has said
   * something of the context: its model and effort are drawn apart from the
   * rest so a person can change the session override from them (DR-0041 §5).
   * `tail` is what follows them, each part drawn with its own hover text. */
  context?: {
    usage: Pick<ContextUsageView, "fill" | "tone" | "model" | "effort"> | null;
    tail: LinePart[];
  };
}

/** One ` / `-separated part of the ctx line's tail, with the hover text that
 * says what it is when the text alone does not, and the page its text opens
 * in a new tab when there is one (a version's CHANGELOG entry, DR-0048 §5).
 * `key` names which part it is (`uptime`, `ccmsg`, `claude`), the same
 * whatever its text. `warn` draws it in the warning colour (a session's
 * ccmsg of another protocol minor than the daemon, DR-0002 §4), with the
 * reason in its hover text. */
export interface LinePart {
  key: string;
  text: string;
  title?: string;
  href?: string;
  /** Drawn in the warning (yellow) or the danger (red) colour. */
  tone?: "warn" | "danger";
}

/** What the repo line is made of: the peer row's repository as `owner/name`
 * (`peerRepoSlug`), its web page (`repository.url`), the workspace label
 * (`peerWorkspaceLabel`) and the session's name (what the Status tab's NAME
 * shows). */
export interface MiniRepoSource {
  repo: string;
  url?: string;
  ws?: string;
  sessionName?: string;
}

function repoSummaryLine(source: MiniRepoSource): MiniSummaryLine | null {
  const sessionName = source.sessionName ? source.sessionName : undefined;
  if (!source.repo && sessionName === undefined) return null;
  const href =
    source.repo && source.url !== undefined && /^https?:\/\//i.test(source.url)
      ? source.url
      : undefined;
  const ws = source.repo && source.ws ? source.ws : undefined;
  const place = source.repo ? (ws !== undefined ? `${source.repo}@${ws}` : source.repo) : "";
  return {
    kind: "repo",
    text: [place, sessionName].filter((part): part is string => !!part).join(" "),
    repo: {
      ...(source.repo ? { name: source.repo } : {}),
      ...(href !== undefined ? { href } : {}),
      ...(ws !== undefined ? { ws } : {}),
      ...(sessionName !== undefined ? { sessionName } : {}),
    },
  };
}

/** TL 下ミニパネルの行一覧: context 消費行 (末尾にプロセス稼働時間・ccmsg / Claude Code 版)
 * とリポジトリ行の 2 行のみ。実行中 workflow や teammate / subagent 名の行は出さない。
 * context が無ければ空配列を返す (呼び出し側はこれをパネル非表示の合図とする、DR-0020 §2.1)。
 *
 * リポジトリ (`repo`) は ctx 行があるときのみ次段に `<owner/repo>@<ws> <セッション名>` として出す。
 * リポジトリ不明時はセッション名のみ表示し、どちらも無ければ行自体を省く。
 * URL が http(s) でなければリンク化しない。 */
export function miniSummaryLines(
  snapshot: SessionStatusSnapshot,
  tail: readonly LinePart[] = [],
  overrides?: RequestOverrideState,
  repo?: MiniRepoSource,
): MiniSummaryLine[] {
  const extra: MiniSummaryLine[] = [];
  // The ctx line ends with what the session runs as (uptime, the ccmsg and
  // Claude Code versions: `tail`), which stands alone before the transcript
  // has said anything of the context.
  const usage =
    snapshot.context?.tokens !== undefined ? formatContextUsage(snapshot.context, overrides) : null;
  const contextParts = [...(usage ? [usage.text] : []), ...tail.map((part) => part.text)];
  if (contextParts.length > 0) {
    extra.push({
      kind: "context",
      text: contextParts.join(" / "),
      context: {
        usage: usage
          ? {
              fill: usage.fill,
              ...(usage.tone !== undefined ? { tone: usage.tone } : {}),
              model: usage.model,
              effort: usage.effort,
            }
          : null,
        tail: [...tail],
      },
    });
    const repoLine = repo ? repoSummaryLine(repo) : null;
    if (repoLine !== null) extra.push(repoLine);
  }

  return extra;
}

/** DR-0025 §6: `AgentTreePanel` の workflow 行展開に使うプレゼンテーション形。
 * `SessionWorkflowStatus` の phases / agents は daemon が集計した後の生値
 * (エージェント数は 100+ もありうる)、UI 側は「アイコン」「ラベル/model/tokens」
 * のような表示形に射影する。null を返す = 展開すべきデータが無い
 * (走行中で state json 未生成 かつ journal も空、または run_id が無い)。 */
export interface WorkflowDrilldownAgentView {
  agentId: string;
  label: string;
  model?: string;
  agentType?: string;
  state: string;
  tokens?: number;
  phaseTitle?: string;
  lastTool?: string;
  resultPreview?: string;
  error?: string;
  icon: "done" | "running" | "error" | "pending";
}

export interface WorkflowDrilldownView {
  phases: { title: string; done: number; total: number }[];
  agents: WorkflowDrilldownAgentView[];
}

function agentIcon(state: string): WorkflowDrilldownAgentView["icon"] {
  if (state === "done") return "done";
  if (state === "error") return "error";
  if (state === "running" || state === "progress") return "running";
  return "pending";
}

export function buildWorkflowDrilldown(wf: SessionWorkflowStatus): WorkflowDrilldownView | null {
  if (!wf.phases && !wf.agents) return null;
  return {
    phases: (wf.phases ?? []).map((p) => ({ title: p.title, done: p.done, total: p.total })),
    agents: (wf.agents ?? []).map((a): WorkflowDrilldownAgentView => {
      const label = a.label ?? a.agent_type ?? a.agent_id;
      return {
        agentId: a.agent_id,
        label,
        state: a.state,
        icon: agentIcon(a.state),
        ...(a.model !== undefined ? { model: a.model } : {}),
        ...(a.agent_type !== undefined ? { agentType: a.agent_type } : {}),
        ...(a.tokens !== undefined ? { tokens: a.tokens } : {}),
        ...(a.phase_title !== undefined ? { phaseTitle: a.phase_title } : {}),
        ...(a.last_tool !== undefined ? { lastTool: a.last_tool } : {}),
        ...(a.result_preview !== undefined ? { resultPreview: a.result_preview } : {}),
        ...(a.error !== undefined ? { error: a.error } : {}),
      };
    }),
  };
}

/** サイドバー SESSIONS 行のミニバッジ文字列 (DR-0020 §2.1: "wf:1 bg:2
 * todo:3/5" 形式、走行中のみカウント、ゼロは省略)。`snapshot` 不在 (= まだ
 * subscribe していない/データ未着) は null (バッジなし)。
 *
 * todo の分母は「まだ完了していない件数」(pending+in_progress) — 完了済みは
 * 母数からも外す。badge は「今動いている/残っている量」の要約であって進捗率
 * 表示ではないため、"3/5" は「5 件残っていて 3 件が今 in_progress」の意味に
 * なる (completed を含めた総数ではない)。Context 使用率は既存 3 軸に足すと
 * 高密度になり、走行中タスクの視認性を損なうため Status タブだけに表示する。 */
export function formatSidebarBadge(snapshot: SessionStatusSnapshot | undefined): string | null {
  if (!snapshot) return null;
  const parts: string[] = [];
  const dedupedWorkflows = dedupeWorkflowRunsByRunId(snapshot.workflows);
  const wfRunning = dedupedWorkflows.filter((w) => w.status === "running").length;
  if (wfRunning > 0) parts.push(`wf:${wfRunning}`);
  const bgRunning = snapshot.background.filter((b) => b.status === "running").length;
  if (bgRunning > 0) parts.push(`bg:${bgRunning}`);
  const inProgress = snapshot.todos.filter((t) => t.status === "in_progress").length;
  const open = snapshot.todos.filter((t) => t.status !== "completed").length;
  if (open > 0) parts.push(`todo:${inProgress}/${open}`);
  return parts.length > 0 ? parts.join(" ") : null;
}
