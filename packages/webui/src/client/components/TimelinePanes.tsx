// SessionView Timeline-tab body: AgentTreePanel + resizable Splitter + Timeline.
// Mirrors FilesPanes.tsx's structure (セッションツリーを Timeline タブ内の左ペイン
// に置き、スコープをそのセッションに揃える)。
// レイアウト用 CSS class (.session-panes / .session-pane / .session-splitter) は
// FilesPanes と共有 — 見た目・drag 挙動 (幅に依らず左右の並び) を一本の CSS で
// 維持するため。ratio 永続キーは Timeline 用に別で
// 持つ (Files タブの split とは独立に記憶される)。
//
// 左ペインは agent_tree の有無に関わらず常に出す (agent を 1 回使った時点で
// 急に現れる挙動を避ける)。agent_tree が無い間は先頭の main の行だけになる。
// 消す / 出すのはセッションのヘッダの ☰ (SessionPaneToggle) と TL 末尾の
// active agents 行 (DR-0054 §4)、消すのは一覧下の隠すボタン (PaneHideButton) と
// スマホ幅で sessions が隠れている時の左スワイプ (.session-panes の横スクロール、
// DR-0069)。非表示は hidden のみで DOM を残し、再表示時にスクロール位置や展開状態を保つ。
import { useId, useRef, useState } from "preact/hooks";
import { useApp } from "../context.ts";
import { useStoreState } from "../useStore.ts";
import type { AgentTreeGroups, SessionStatusSnapshot } from "@ccmsg/protocol";
import type { AgentRef } from "../locator.ts";
import type { TimelineState } from "../store.ts";
import { paneRatioFromPointer, parsePaneRatio } from "../utils.ts";
import { AgentTreePanel } from "./AgentTreePanel.tsx";
import { PaneSplitter } from "./PaneSplitter.tsx";
import { PaneHideButton, usePaneHideOnScrollEnd } from "./PaneTreeToggle.tsx";
import { AgyTimeline } from "./timeline/AgyTimeline.tsx";
import { Timeline } from "./timeline/Timeline.tsx";
import { readLayoutStorage, writeLayoutStorage } from "../storage.ts";

/** agent_tree がまだ届いていない・無いセッションの木: main の行だけになる。 */
const NO_AGENT_TREE: AgentTreeGroups = { agents: [], workflows: [] };

// Files タブの ccmsg.sessionPaneRatio とは別に持つ — Timeline 側の split を Files
// 側に引きずられないため。default は共有 (0.28)。
const PANE_RATIO_STORAGE = "ccmsg.timelinePaneRatio";

function loadPaneRatio(): number {
  return parsePaneRatio(readLayoutStorage(PANE_RATIO_STORAGE));
}

function savePaneRatio(ratio: number): void {
  writeLayoutStorage(PANE_RATIO_STORAGE, String(ratio));
}

export function TimelinePanes({
  sid,
  agentTree,
  timeline,
  search,
  sessionStatus,
  agent,
  active,
  visible,
}: {
  sid: string;
  /** 2 つのグループ (agents / workflows)。
   * undefined なら群の無い木 (main の行だけ) を描く。 */
  agentTree: AgentTreeGroups | undefined;
  timeline: TimelineState;
  search: { queryText: string; caseSensitive: boolean; regex: boolean };
  sessionStatus: SessionStatusSnapshot | undefined;
  agent?: AgentRef | null;
  active: boolean;
  /** Timeline タブの可視状態 — そのまま Timeline へ渡すだけ。 */
  visible: boolean;
}) {
  const { store } = useApp();
  const treeOpen = useStoreState(store, (s) => s.paneTreesOpen.timeline);
  const treeId = useId();
  const [ratio, setRatio] = useState<number>(loadPaneRatio);
  const containerRef = useRef<HTMLDivElement>(null);

  // FilesPanes と同じ解釈: 左ペインはコンテナの左端にあるので、比率は左端から測る。
  const onSplitterDrag = (e: PointerEvent) => {
    const container = containerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const next = paneRatioFromPointer(e.clientX, rect.left, rect.width);
    setRatio(next);
    // 書くのは人がスプリッターを動かした時だけ (storage.ts の「レイアウト寸法」:
    // 動かしていない窓は何も書かず、最後にどこかの窓で使った値か既定を引き続ける)。
    savePaneRatio(next);
  };

  const onScrollEnd = usePaneHideOnScrollEnd("timeline");

  // 比率は CSS の変数で渡し、左ペインの幅は app.css の .session-pane-tree が
  // 決める (スマホの幅では本文は画面の幅のままで、左ペインの幅の上限も app.css が
  // 決める、DR-0025 §6)。
  const panesStyle = { "--pane-tree-basis": `${(ratio * 100).toFixed(4)}%` };

  return (
    <div class="session-panes" ref={containerRef} style={panesStyle} onScrollEnd={onScrollEnd}>
      <div id={treeId} class="session-pane session-pane-tree timeline-pane-tree" hidden={!treeOpen}>
        <div class="timeline-pane-tree-scroll">
          <AgentTreePanel
            sid={sid}
            tree={agentTree ?? NO_AGENT_TREE}
            workflows={sessionStatus?.workflows}
            agyConversations={sessionStatus?.agy_conversations}
            currentAgent={agent}
          />
        </div>
        <PaneHideButton pane="timeline" />
      </div>
      {treeOpen ? (
        <PaneSplitter class="session-splitter" ariaOrientation="vertical" onDrag={onSplitterDrag} />
      ) : null}
      <div class="session-pane session-pane-viewer">
        {agent?.agyid !== undefined ? (
          <AgyTimeline
            key={`${sid}/${agent.agyid}`}
            sid={sid}
            agyid={agent.agyid}
            conversation={sessionStatus?.agy_conversations?.find((c) => c.agyid === agent.agyid)}
            timeline={timeline}
            active={active}
            visible={visible}
          />
        ) : (
          <Timeline
            key={sid}
            sid={sid}
            timeline={timeline}
            search={search}
            sessionStatus={sessionStatus}
            agent={agent}
            active={active}
            visible={visible}
            agentListId={treeId}
          />
        )}
      </div>
    </div>
  );
}
