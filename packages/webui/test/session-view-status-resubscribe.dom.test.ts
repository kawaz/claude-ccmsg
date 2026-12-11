// SessionView が同じセッションの状態 (session_status) の購読を張り直す間の表示。
//
// セッションの URL を直接開くと、peers の応答の前に検索の結果で transcript を特定して 1 回目の購読を送信し、peers の応答でセッションが名乗る transcript (statusSource) が確定すると、同じ sid の購読を張り直す。
// - 張り直す間も、保持している状態を削除しない。エージェントツリーの行と Timeline の末尾の印は同じ要素のまま表示し、行の開閉の状態も維持する。新しい応答は保持している状態を置き換える
// - 張り直した購読を daemon が拒否した場合は、daemon がその sid の状態を配信しなくなるため、保持している状態を削除する
// - 購読を終了した場合 (別のセッションへ移動した場合) は、古い状態を表示しない
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { Fragment, h } from "preact";
import { act } from "preact/test-utils";
import type {
  AgentTreeNode,
  PeerInfo,
  ReplyOf,
  SessionSearchHit,
  SessionStatusSnapshot,
} from "@ccmsg/protocol";
import { SessionView } from "../src/client/components/SessionView.tsx";
import { DEFAULT_TIMELINE_SEARCH } from "../src/client/store.ts";
import type { Store } from "../src/client/useStore.ts";
import type { WsHandle } from "../src/client/ws.ts";
import {
  assistantContentRow,
  line as jsonl,
  textBlock,
  userContentRow,
} from "../../protocol/test/transcript-rows.ts";
import { withDom } from "./dom.ts";
import { defined, instanceOf, peerLocation } from "./helpers.ts";
import { FakeTranscriptWs, Mounted, page, SID, timelineStore, uuidOf } from "./timeline-harness.ts";

withDom();

const SID2 = "aaaaaaaa-0000-4000-8000-000000000009";
const LAST = "2027-01-12T12:00:00.000Z";

const PEER: PeerInfo = {
  sid: SID,
  ...peerLocation("owner/repo", "main"),
  cwd: "/work/repo",
  transcript_path: `/home/u/.claude/projects/-work-repo/${SID}.jsonl`,
};
const PEER2: PeerInfo = {
  sid: SID2,
  ...peerLocation("owner/other", "main"),
  cwd: "/work/other",
  transcript_path: `/home/u/.claude/projects/-work-other/${SID2}.jsonl`,
};
const HIT: SessionSearchHit = {
  sid: SID,
  config_dir: "/home/u/.claude",
  file: `/home/u/.claude/projects/-work-repo/${SID}.jsonl`,
  cwd: "/work/repo",
  repo: null,
  ws: null,
  latest_match_at: LAST,
  updated_at: LAST,
  size: 1,
  matches: [],
  title: null,
};

function node(over: Partial<AgentTreeNode> & Pick<AgentTreeNode, "agent_id">): AgentTreeNode {
  return { kind: "subagent", spawn_depth: 0, state: "inactive", children: [], ...over };
}

/** The main thread idle (the mark at the end of the Timeline) with a teammate
 * at work that has a subagent at work under it, and a subagent at work. */
function status(model?: string): SessionStatusSnapshot {
  return {
    todos: [],
    workflows: [],
    background: [],
    turn: { state: "idle", since: LAST },
    agent_tree: {
      agents: [
        node({
          agent_id: "t1",
          kind: "teammate",
          teammate_name: "writer",
          state: "active",
          children: [
            node({ agent_id: "c1", spawn_depth: 1, description: "child", state: "active" }),
          ],
        }),
        node({
          agent_id: "a1",
          description: "helper",
          state: "active",
          ...(model !== undefined ? { running_model: model } : {}),
        }),
      ],
      workflows: [],
    },
  };
}

interface PendingSubscribe {
  sid: string;
  /** Answers the subscribe, after SessionView's own handling of it has run. */
  answer(reply: ReplyOf<"session_status_subscribe">): Promise<void>;
}

/** The transcript requests of FakeTranscriptWs, and the status subscribes
 * answered when the test says. */
function wsFor(store: Store): {
  fake: FakeTranscriptWs;
  ws: WsHandle;
  subscribes: PendingSubscribe[];
  unsubscribes: string[];
} {
  const fake = new FakeTranscriptWs(store);
  const subscribes: PendingSubscribe[] = [];
  const unsubscribes: string[] = [];
  const ws: WsHandle = {
    ...fake.handle,
    sessionStatusSubscribe: (sid) => {
      let resolveReply: (reply: ReplyOf<"session_status_subscribe">) => void = () => {};
      const replied = new Promise<ReplyOf<"session_status_subscribe">>((resolve) => {
        resolveReply = resolve;
      });
      subscribes.push({
        sid,
        answer: (reply) =>
          act(async () => {
            resolveReply(reply);
            await replied;
          }),
      });
      return replied;
    },
    sessionStatusUnsubscribe: (sid) => {
      unsubscribes.push(sid);
      return Promise.resolve({ ok: true, sid });
    },
  };
  return { fake, ws, subscribes, unsubscribes };
}

const rows = [
  jsonl(userContentRow("question 1", { uuid: uuidOf("u", 1), timestamp: LAST })),
  jsonl(assistantContentRow([textBlock("answer 1")], { uuid: uuidOf("a", 1), timestamp: LAST })),
];

/** The store of a page that opened the session's URL directly: connected,
 * the session's transcript known from the search hit, and no peers yet. */
function openedByUrl(): Store {
  const store = timelineStore();
  store.dispatch({
    type: "session-search/opened",
    hit: HIT,
    search: { ...DEFAULT_TIMELINE_SEARCH },
  });
  return store;
}

function agentRow(root: Element, name: string): HTMLElement {
  const label = [...root.querySelectorAll(".agent-tree-children .agent-tree-label")].find(
    (el) => el.textContent === name,
  );
  return instanceOf(defined(label, `the row of ${name}`).parentElement, HTMLElement, "the row");
}

function childRowCount(root: Element): number {
  return root.querySelectorAll(".agent-tree-children .agent-tree-row").length;
}

describe("SessionView re-subscribing the session's status when peers names its transcript", () => {
  const mounted = new Mounted();
  beforeEach(() => {
    localStorage.clear();
    setSystemTime(Date.parse(LAST) + 83_000);
  });
  afterEach(async () => {
    await mounted.unmount();
    setSystemTime();
  });

  test("keeps the agent list's rows, their open state and the end's mark as the same elements", async () => {
    const store = openedByUrl();
    const { fake, ws, subscribes } = wsFor(store);
    const root = await mounted.mount(
      store,
      ws,
      h(SessionView, { sid: SID, tab: "timeline", agent: null, active: true }),
    );
    await fake.lastRead().answer(page(rows));
    expect(subscribes.map((s) => s.sid)).toEqual([SID]);
    await defined(subscribes[0], "the first subscribe").answer({ ok: true, sid: SID, ...status() });

    const tree = defined(root.querySelector(".timeline-pane-tree"), "the agent list");
    const writer = agentRow(tree, "writer");
    const helper = agentRow(tree, "helper");
    const mark = defined(root.querySelector(".tl-elapsed[data-tl-marker='idle']"), "the mark");
    const agentsLine = defined(mark.querySelector(".tl-elapsed-agents"), "the agents' line");
    expect(agentsLine.getAttribute("data-label")).toBe("2 active agents");
    // The writer's row is closed by the person (its label): its child goes.
    const writerLabel = instanceOf(
      writer.querySelector(".agent-tree-engine"),
      HTMLButtonElement,
      "the writer's label",
    );
    await act(() => writerLabel.click());
    expect(writerLabel.getAttribute("aria-expanded")).toBe("false");
    expect(childRowCount(tree)).toBe(2);

    // peers names the session's transcript: the status is subscribed again.
    await act(() => store.dispatch({ type: "peers/loaded", peers: [PEER] }));
    expect(subscribes.map((s) => s.sid)).toEqual([SID, SID]);

    // While the second answer is awaited, what is shown stays.
    expect(store.getState().sessionStatuses.has(SID)).toBe(true);
    expect(agentRow(tree, "writer")).toBe(writer);
    expect(agentRow(tree, "helper")).toBe(helper);
    expect(helper.querySelector(".agent-tree-model")?.textContent).toBe("?");
    expect(writer.isConnected).toBe(true);
    expect(root.querySelector(".tl-elapsed[data-tl-marker='idle']")).toBe(mark);
    expect(mark.querySelector(".tl-elapsed-agents")).toBe(agentsLine);

    // The answer replaces the state, on the same elements.
    await defined(subscribes[1], "the second subscribe").answer({
      ok: true,
      sid: SID,
      ...status("claude-fable-5-1"),
    });
    expect(helper.querySelector(".agent-tree-model")?.textContent).toBe("fable");
    expect(agentRow(tree, "writer")).toBe(writer);
    expect(agentRow(tree, "helper")).toBe(helper);
    expect(writer.isConnected).toBe(true);
    expect(helper.isConnected).toBe(true);
    expect(writerLabel.isConnected).toBe(true);
    expect(writerLabel.getAttribute("aria-expanded")).toBe("false");
    expect(childRowCount(tree)).toBe(2);
    expect(root.querySelector(".tl-elapsed[data-tl-marker='idle']")).toBe(mark);
    expect(mark.querySelector(".tl-elapsed-agents")).toBe(agentsLine);
  });

  test("a re-subscribe the daemon refuses drops the state kept from the first", async () => {
    const store = openedByUrl();
    const { fake, ws, subscribes } = wsFor(store);
    const root = await mounted.mount(
      store,
      ws,
      h(SessionView, { sid: SID, tab: "timeline", agent: null, active: true }),
    );
    await fake.lastRead().answer(page(rows));
    await defined(subscribes[0], "the first subscribe").answer({ ok: true, sid: SID, ...status() });
    expect(childRowCount(root)).toBe(3);

    await act(() => store.dispatch({ type: "peers/loaded", peers: [PEER] }));
    await defined(subscribes[1], "the second subscribe").answer({
      ok: false,
      error: { code: "session_not_found", msg: "no transcript for the session" },
    });

    expect(store.getState().sessionStatuses.has(SID)).toBe(false);
    expect(childRowCount(root)).toBe(0);
    expect(root.querySelector(".tl-elapsed-agents")).toBeNull();
  });

  test("going to another session shows none of the state the left one had", async () => {
    const store = openedByUrl();
    const { fake, ws, subscribes, unsubscribes } = wsFor(store);
    // As App keeps them: one view per session opened, the one shown active.
    const views = (opened: readonly string[], shown: string) =>
      h(
        Fragment,
        null,
        ...opened.map((sid) =>
          h(SessionView, { key: sid, sid, tab: "timeline", agent: null, active: sid === shown }),
        ),
      );
    const viewOf = (root: HTMLElement, sid: string): HTMLElement =>
      defined(
        root.querySelector<HTMLElement>(`.session-view[data-session-id="${sid}"]`),
        `the view of ${sid}`,
      );
    const root = await mounted.mount(store, ws, views([SID], SID));
    await fake.lastRead().answer(page(rows));
    await defined(subscribes[0], "the first subscribe").answer({ ok: true, sid: SID, ...status() });
    await act(() => store.dispatch({ type: "peers/loaded", peers: [PEER, PEER2] }));
    await defined(subscribes[1], "the second subscribe").answer({
      ok: true,
      sid: SID,
      ...status(),
    });
    expect(childRowCount(viewOf(root, SID))).toBe(3);
    const unsubscribedBefore = unsubscribes.length;

    // To the other session: the left one's subscription ends.
    await mounted.rerender(store, ws, views([SID, SID2], SID2));
    expect(unsubscribes.slice(unsubscribedBefore)).toEqual([SID]);
    expect(subscribes.map((s) => s.sid)).toEqual([SID, SID, SID2]);
    expect(store.getState().sessionStatuses.has(SID)).toBe(false);
    const other = viewOf(root, SID2);
    expect(other.hidden).toBe(false);
    expect(childRowCount(other)).toBe(0);
    expect(other.querySelector(".tl-elapsed-agents")).toBeNull();

    // Back to the first before its new subscribe is answered: the state it
    // had before it was left is not shown.
    await mounted.rerender(store, ws, views([SID, SID2], SID));
    expect(subscribes.map((s) => s.sid)).toEqual([SID, SID, SID2, SID]);
    const first = viewOf(root, SID);
    expect(first.hidden).toBe(false);
    expect(childRowCount(first)).toBe(0);
    expect(first.querySelector(".tl-elapsed-agents")).toBeNull();
  });
});
