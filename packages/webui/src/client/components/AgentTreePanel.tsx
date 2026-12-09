// セッションのエージェントツリー (TimelinePanes の左ペイン、DR-0072)。main を
// 根とした 1 本の木に、agent・fork・workflow の run と phase と member・agy の
// 会話・agy の子孫を配置する (構築と並びは agent-tree-rows.ts)。
//
// - 木の上に `[ ] inactive を表示` (既定 off、状態は保持しない) と
//   `(N live / M)` を配置する。main 以外の行が無い間は配置しない
// - agent の形の行はどれも `{ラベル} {経過時間} {fork の印} {名前}`。ラベルは
//   提供元のアイコン・model の名前・effort の目盛りをまとめたもので、色相が
//   model の tier。子を持つ行はラベルを押すと開閉し、ラベルの右の辺に子孫の
//   総数のカウンターを重ねる
// - run の行は開閉の三角・点・run 名・進行状況、phase の行は index・title・
//   進行状況。run と phase は既定で閉じる
// - 経過時間は最も大きい単位 1 つ (`28m`)。パネルが 1 本の秒 tick を配り、30 分
//   の idle の判定もこの tick で行う
import type { SessionStatusSnapshot } from "@ccmsg/protocol";
import { createContext } from "preact";
import { useCallback, useContext, useId, useMemo, useState } from "preact/hooks";
import type { AgentRef } from "../locator.ts";
import { useSecondTick } from "../useSecondTick.ts";
import { formatCoarseDuration } from "../utils.ts";
import {
  type AgentRowView,
  buildAgentTree,
  type CounterView,
  counterText,
  counterView,
  countRows,
  descendantCounts,
  effortLevel,
  engineTitle,
  inactiveKeys,
  isAgentRow,
  isShown,
  labelChars,
  modelLabel,
  modelTier,
  type PhaseRowView,
  type RunRowView,
  sortTree,
  type TreeRowView,
  type Vendor,
} from "./agent-tree-rows.ts";

/** 描画の時刻、その時刻で inactive な行の key、inactive の行を表示するか、子を
 * 持つ行のカウンター、行が開いているかと開閉の操作。行ごとに interval を張らず、
 * パネルが 1 本の秒 tick を配る。開閉の状態は、ラベルの幅 (表示中の行の model の
 * 名前の最長の文字数) を決めるためにパネルが持つ。 */
const ViewContext = createContext<{
  now: number;
  inactive: ReadonlySet<string>;
  showInactive: boolean;
  counters: ReadonlyMap<string, CounterView>;
  isOpen: (row: TreeRowView) => boolean;
  toggle: (key: string) => void;
}>({
  now: 0,
  inactive: new Set(),
  showInactive: false,
  counters: new Map(),
  isOpen: () => true,
  toggle: () => undefined,
});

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

/** workflow の run と phase の行の開閉の三角。 */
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

/** 提供元のアイコン: claude は放射状の印、gemini は 4 つの先端を持つ星、codex は
 * 六角形。色は提供元ごとの固定の色 (app.css)。 */
function VendorIcon({ vendor }: { vendor: Vendor }) {
  return (
    <svg
      class={`agent-tree-vendor agent-tree-vendor-${vendor}`}
      viewBox="0 0 10 10"
      role="img"
      aria-label={vendor}
    >
      <title>{vendor}</title>
      {vendor === "gemini" ? (
        <path
          fill="currentColor"
          d="M5 0C5.3 3.1 6.9 4.7 10 5C6.9 5.3 5.3 6.9 5 10C4.7 6.9 3.1 5.3 0 5C3.1 4.7 4.7 3.1 5 0Z"
        />
      ) : vendor === "codex" ? (
        <>
          <path
            fill="none"
            stroke="currentColor"
            stroke-width="1.3"
            stroke-linejoin="round"
            d="M5 0.9L8.6 2.95V7.05L5 9.1L1.4 7.05V2.95Z"
          />
          <circle cx="5" cy="5" r="1.2" fill="currentColor" />
        </>
      ) : (
        <path
          fill="none"
          stroke="currentColor"
          stroke-width="1.25"
          stroke-linecap="round"
          d="M5 0.7V9.3M0.7 5H9.3M1.95 1.95L8.05 8.05M8.05 1.95L1.95 8.05"
        />
      )}
    </svg>
  );
}

const EFFORT_TICKS = [1, 2, 3, 4, 5] as const;

/** effort の目盛り: ラベルの上辺の枠線に重ねた 5 つの目盛りのうち、effort の数
 * (low 1 〜 max 5) を点灯する。 */
function EffortTicks({ level }: { level: number }) {
  return (
    <span class="agent-tree-ticks" data-effort={level} aria-hidden="true">
      {EFFORT_TICKS.map((tick) => (
        <span key={tick} class={"agent-tree-tick" + (tick <= level ? " agent-tree-tick-on" : "")} />
      ))}
    </span>
  );
}

/** 子を持つ行のラベルの開閉と、ラベルの右の辺に重ねるカウンター。 */
interface LabelToggle {
  open: boolean;
  onToggle: () => void;
  counter: CounterView;
}

/** ラベル: 提供元のアイコン・effort の目盛り・model の名前 (DR-0072 §2)。色相は
 * model の tier で、子を持つ行は押すと開閉する button。 */
function EngineLabel({ row, toggle }: { row: AgentRowView; toggle: LabelToggle | undefined }) {
  const tier = modelTier(row.model);
  const level = effortLevel(row.effort);
  const cls =
    "agent-tree-engine" +
    (tier !== undefined ? ` agent-tree-tier-${tier}` : "") +
    (toggle !== undefined && !toggle.open ? " agent-tree-engine-closed" : "");
  const title = engineTitle(row);
  const parts = (
    <>
      <VendorIcon vendor={row.vendor} />
      {level !== undefined ? <EffortTicks level={level} /> : null}
      <span
        class={"agent-tree-model" + (row.model === undefined ? " agent-tree-model-unknown" : "")}
      >
        {modelLabel(row.model)}
      </span>
    </>
  );
  if (toggle === undefined) {
    return (
      <span class={cls} title={title}>
        {parts}
      </span>
    );
  }
  // カウンターを表示しない場合は、その分の余白も取らない (app.css)。
  const { counter } = toggle;
  return (
    <button
      type="button"
      class={cls}
      title={title}
      aria-label={`${row.name} を${toggle.open ? "折りたたむ" : "展開する"}`}
      aria-expanded={toggle.open}
      onClick={toggle.onToggle}
      style={
        counter.kind === "none"
          ? undefined
          : { "--agent-tree-count-chars": String(counterText(counter).length) }
      }
    >
      {parts}
      {counter.kind === "none" ? null : (
        <span
          class={
            "agent-tree-descendants" +
            (counter.kind === "inactive" ? " agent-tree-descendants-inactive" : "")
          }
        >
          {counter.kind === "both" ? (
            <span>
              {counter.active}
              <span class="agent-tree-descendants-rest">{counter.inactive}</span>
            </span>
          ) : (
            <span>{counter.text}</span>
          )}
        </span>
      )}
    </button>
  );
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
  const { inactive, counters, isOpen, toggle } = useContext(ViewContext);
  const open = isOpen(row);
  const counter = counters.get(row.key);
  const cls =
    "agent-tree-row" +
    (row.current ? " agent-tree-row-current" : "") +
    (inactive.has(row.key) ? " agent-tree-row-inactive" : "") +
    (row.end !== "none" ? " agent-tree-row-ended" : "") +
    (row.end === "error" ? " agent-tree-row-error" : "");
  return (
    <li class="agent-tree-node">
      <div class={cls} aria-current={row.current ? "true" : undefined}>
        <EngineLabel
          row={row}
          toggle={
            counter === undefined ? undefined : { open, onToggle: () => toggle(row.key), counter }
          }
        />
        <Elapsed at={row.at} />
        {row.fork ? (
          <span class="agent-tree-fork" title="fork" aria-label="fork">
            ⑂
          </span>
        ) : null}
        {/* 子の無い行のラベルの上は名前のリンクの当たりが覆うため、ラベルの
            title (model と effort) をリンクの title にも含める。終了した行の名前の
            打ち消し線は .agent-tree-name に付け、リンクの下線 (hover と選択中の
            行) と重ねる (app.css)。 */}
        <a class="agent-tree-label" href={row.href} title={`${row.name} (${engineTitle(row)})`}>
          <span class="agent-tree-name">{row.name}</span>
        </a>
      </div>
      {open ? <Children rows={row.children} /> : null}
    </li>
  );
}

function RunRow({ row }: { row: RunRowView }) {
  const { isOpen, toggle } = useContext(ViewContext);
  const open = isOpen(row);
  return (
    <li class={"agent-tree-workflow-run" + (row.errorCount > 0 ? " agent-tree-has-error" : "")}>
      <div class="agent-tree-workflow-run-row">
        <Caret open={open} onToggle={() => toggle(row.key)} />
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
  // 宣言済みで未開始の phase は淡色で、開閉を持たない。
  const { isOpen, toggle } = useContext(ViewContext);
  const open = isOpen(row);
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
          <Caret open={open} onToggle={() => toggle(row.key)} />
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
  sessionEnded = false,
  currentAgent,
}: {
  sid: string;
  /** セッションの状態 (agent tree、workflow、agy の会話、main の model と turn)。
   * まだ届いていなければ main の行のみ。 */
  sessionStatus: SessionStatusSnapshot | undefined;
  /** セッションの最後の活動 (ISO): main の行の経過時間。 */
  lastActivityAt?: string;
  /** セッションが終了した (接続も Claude Code の agents の行も無い): main の行を
   * 終了した行にする。 */
  sessionEnded?: boolean;
  /** 選択中の TL (locator の AgentRef)。一致する行を強調する。 */
  currentAgent?: AgentRef | null;
}) {
  const now = useSecondTick();
  // 開くたびに off から始める (DR-0072 §18)。
  const [showInactive, setShowInactive] = useState(false);
  // 既定の開閉 (agent の形の行は開く、workflow の run と phase は閉じる) から
  // ユーザが切り替えた行の key。
  const [toggled, setToggled] = useState<ReadonlySet<string>>(() => new Set());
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
        ended: sessionEnded,
        current: agentRef,
      }),
    [sid, sessionStatus, lastActivityAt, sessionEnded, agentRef],
  );
  // main の行も inactive の見た目に含める (main は inactive でも常に表示する)。
  const inactiveNow = inactiveKeys([main], now);
  const inactiveKey = [...inactiveNow].join("\n");
  // 同じ inactive の行の間は、同じ集合を使い続ける (並びと数を計算し直さない)。
  const inactive = useMemo(
    () => new Set(inactiveKey === "" ? [] : inactiveKey.split("\n")),
    [inactiveKey],
  );
  const root = useMemo(
    () => ({ ...main, children: sortTree(main.children, inactive) }),
    [main, inactive],
  );
  const count = useMemo(() => countRows(root.children, inactive), [root, inactive]);
  const isOpen = useCallback(
    (row: TreeRowView) => toggled.has(row.key) !== isAgentRow(row),
    [toggled],
  );
  const toggle = useCallback((key: string) => {
    setToggled((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);
  const chars = useMemo(
    () => labelChars(root, inactive, showInactive, isOpen),
    [root, inactive, showInactive, isOpen],
  );
  // 子孫の数は inactive を表示するかによらない。表示 (有無・見た目・文字列) は
  // key ごとに `counterView` で決める。
  const counts = useMemo(() => descendantCounts(root, inactive), [root, inactive]);
  const counters = useMemo(
    () =>
      new Map([...counts].map(([key, count]) => [key, counterView(count, showInactive)] as const)),
    [counts, showInactive],
  );
  const view = useMemo(
    () => ({ now, inactive, showInactive, counters, isOpen, toggle }),
    [now, inactive, showInactive, counters, isOpen, toggle],
  );
  return (
    <ViewContext.Provider value={view}>
      <div class="agent-tree-panel" style={{ "--agent-tree-model-ch": String(chars) }}>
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
          <AgentRow row={root} />
        </ul>
      </div>
    </ViewContext.Provider>
  );
}
