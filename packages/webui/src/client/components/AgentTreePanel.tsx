// セッションのエージェントツリー (TimelinePanes の左ペイン、DR-0072)。main を
// 根とした 1 本の木に、agent・fork・workflow の run と phase と member・agy の
// 会話・agy の子孫を配置する (構築と並びは agent-tree-rows.ts)。
//
// - 木の上に `[ ] inactive を表示` (既定 off、状態は保持しない) と
//   `(N live / M)` を配置する。main 以外の行が無い間は配置しない
// - agent の形の行はどれも `{statusdot} [{model}/{effort}] {dur} {name}`。fork の
//   行は名前の前に薄い印 `⑂` を付ける
// - run の行は点・run 名・進行状況、phase の行は index・title・進行状況。run と
//   phase は既定で閉じる
// - 経過時間は最も大きい単位 1 つ (`28m`)。パネルが 1 本の秒 tick を配り、30 分
//   の idle の判定もこの tick で行う
import type { SessionStatusSnapshot } from "@ccmsg/protocol";
import { createContext } from "preact";
import { useContext, useId, useMemo, useState } from "preact/hooks";
import type { AgentRef } from "../locator.ts";
import { useSecondTick } from "../useSecondTick.ts";
import { formatCoarseDuration } from "../utils.ts";
import {
  type AgentRowView,
  buildAgentTree,
  countRows,
  engineText,
  inactiveKeys,
  isShown,
  type PhaseRowView,
  type RunRowView,
  sortTree,
  type TreeRowView,
} from "./agent-tree-rows.ts";

/** 描画の時刻、その時刻で inactive な行の key、inactive の行を表示するか。行
 * ごとに interval を張らず、パネルが 1 本の秒 tick を配る。 */
const ViewContext = createContext<{
  now: number;
  inactive: ReadonlySet<string>;
  showInactive: boolean;
}>({ now: 0, inactive: new Set(), showInactive: false });

function Elapsed({ at }: { at: number | undefined }) {
  const { now } = useContext(ViewContext);
  if (at === undefined) return null;
  return <span class="agent-tree-elapsed">{formatCoarseDuration(now - at)}</span>;
}

/** 子孫に error がいることを畳んだ祖先行で示すバッジ。 */
function ErrorBadge({ count }: { count: number }) {
  if (count <= 0) return null;
  return (
    <span class="agent-tree-error-badge" title={`配下に error の agent が ${count} 件`}>
      ⚠ {count}
    </span>
  );
}

function Caret({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      class="agent-tree-caret"
      aria-expanded={open}
      aria-label={open ? "折りたたむ" : "展開する"}
      onClick={onToggle}
    >
      {open ? "▽" : "▶"}
    </button>
  );
}

function EmptyCaret() {
  return <span class="agent-tree-caret agent-tree-caret-empty" aria-hidden="true" />;
}

/** 表示する子の行。表示しない行は、その子孫も表示しない。 */
function Children({ rows }: { rows: readonly TreeRowView[] }) {
  const { inactive, showInactive } = useContext(ViewContext);
  const shown = rows.filter((row) => isShown(row, inactive, showInactive));
  if (shown.length === 0) return null;
  return (
    <ul class="agent-tree-children">
      {shown.map((row) => (
        <Row key={row.key} row={row} />
      ))}
    </ul>
  );
}

function Row({ row }: { row: TreeRowView }) {
  switch (row.kind) {
    case "run":
      return <RunRow row={row} />;
    case "phase":
      return <PhaseRow row={row} />;
    default:
      return <AgentRow row={row} />;
  }
}

function AgentRow({ row }: { row: AgentRowView }) {
  const [open, setOpen] = useState(true);
  const hasChildren = row.children.length > 0;
  return (
    <li class="agent-tree-node">
      <div
        class={"agent-tree-row" + (row.current ? " agent-tree-row-current" : "")}
        aria-current={row.current ? "true" : undefined}
      >
        {hasChildren ? <Caret open={open} onToggle={() => setOpen((v) => !v)} /> : <EmptyCaret />}
        <span {...row.dot} aria-hidden="true">
          ●
        </span>
        <span class="agent-tree-engine">{engineText(row)}</span>
        <Elapsed at={row.at} />
        {row.fork ? (
          <span class="agent-tree-fork" title="fork" aria-label="fork">
            ⑂
          </span>
        ) : null}
        <a class="agent-tree-label" href={row.href} title={row.name}>
          {row.name}
        </a>
      </div>
      {open ? <Children rows={row.children} /> : null}
    </li>
  );
}

function RunRow({ row }: { row: RunRowView }) {
  // workflow の配下は既定で閉じる。
  const [open, setOpen] = useState(false);
  return (
    <li class={"agent-tree-workflow-run" + (row.errorCount > 0 ? " agent-tree-has-error" : "")}>
      <div class="agent-tree-workflow-run-row">
        <Caret open={open} onToggle={() => setOpen((v) => !v)} />
        <span {...row.dot} aria-hidden="true">
          ●
        </span>
        <span class="agent-tree-workflow-run-id" title={row.name}>
          {row.name}
        </span>
        <ErrorBadge count={row.errorCount} />
        <span class="agent-tree-workflow-run-progress">
          {/* 全完了は頭に ✓ */}
          {row.done >= row.total && row.total > 0 ? "✓ " : ""}
          {row.done}/{row.total}
        </span>
      </div>
      {open ? <Children rows={row.children} /> : null}
    </li>
  );
}

function PhaseRow({ row }: { row: PhaseRowView }) {
  // workflow の配下は既定で閉じる。宣言済みで未開始の phase は淡色で、開閉を持たない。
  const [open, setOpen] = useState(false);
  const cls =
    "agent-tree-phase" +
    (row.empty ? " agent-tree-phase-empty" : "") +
    (row.errorCount > 0 ? " agent-tree-has-error" : "");
  return (
    <li class={cls}>
      <div class="agent-tree-phase-row">
        {row.empty || row.children.length === 0 ? (
          <EmptyCaret />
        ) : (
          <Caret open={open} onToggle={() => setOpen((v) => !v)} />
        )}
        {row.index !== undefined ? <span class="agent-tree-phase-index">{row.index}</span> : null}
        <span class="agent-tree-phase-title">{row.title}</span>
        <ErrorBadge count={row.errorCount} />
        {row.empty || row.index === undefined ? null : (
          <span class="agent-tree-phase-progress">
            {/* 全完了は頭に ✓ */}
            {row.done >= row.total && row.total > 0 ? "✓ " : ""}
            {row.done}/{row.total}
          </span>
        )}
      </div>
      {open ? <Children rows={row.children} /> : null}
    </li>
  );
}

export function AgentTreePanel({
  sid,
  sessionStatus,
  lastActivityAt,
  currentAgent,
}: {
  sid: string;
  /** セッションの状態 (agent tree、workflow、agy の会話、main の model と turn)。
   * まだ届いていなければ main の行のみ。 */
  sessionStatus: SessionStatusSnapshot | undefined;
  /** セッションの最後の活動 (ISO): main の行の経過時間。 */
  lastActivityAt?: string;
  /** 選択中の TL (locator の AgentRef)。一致する行を強調する。 */
  currentAgent?: AgentRef | null;
}) {
  const now = useSecondTick();
  // 開くたびに off から始める (DR-0072 §18)。
  const [showInactive, setShowInactive] = useState(false);
  const checkboxId = useId();
  // 木の構築・並び・数は、入力か inactive の行が変わった時のみ計算する。秒の
  // tick に依存するのは inactive の判定のみ。
  const agentRef = currentAgent ?? null;
  const main = useMemo(
    () =>
      buildAgentTree({
        sid,
        status: sessionStatus,
        ...(lastActivityAt !== undefined ? { lastActivityAt } : {}),
        current: agentRef,
      }),
    [sid, sessionStatus, lastActivityAt, agentRef],
  );
  const inactiveNow = inactiveKeys(main.children, now);
  const inactiveKey = [...inactiveNow].join("\n");
  // 同じ inactive の行の間は、同じ集合を使い続ける (並びと数を計算し直さない)。
  const inactive = useMemo(
    () => new Set(inactiveKey === "" ? [] : inactiveKey.split("\n")),
    [inactiveKey],
  );
  const rows = useMemo(() => sortTree(main.children, inactive), [main, inactive]);
  const count = useMemo(() => countRows(rows, inactive), [rows, inactive]);
  const view = useMemo(() => ({ now, inactive, showInactive }), [now, inactive, showInactive]);
  return (
    <ViewContext.Provider value={view}>
      <div class="agent-tree-panel">
        {count.total > 0 ? (
          <div class="agent-tree-header">
            <input
              id={checkboxId}
              type="checkbox"
              checked={showInactive}
              onChange={(e) => setShowInactive(e.currentTarget.checked)}
            />
            <label for={checkboxId}>inactive を表示</label>
            <span class="agent-tree-count">
              ({count.live} live / {count.total})
            </span>
          </div>
        ) : null}
        <ul class="agent-tree-root">
          <AgentRow row={{ ...main, children: rows }} />
        </ul>
      </div>
    </ViewContext.Provider>
  );
}
