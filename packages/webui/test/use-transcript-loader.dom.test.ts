// transcript を取りに行く Timeline の hook をマウントして、要求と store の
// 契約を固定する。
// - useTranscriptLoader: 初回は接続と active を待って 1 度だけ tail を読む。
//   tail のずれと訪れた時は、画面を消さずに読み込み済みの終わりから後を読み
//   足す (続きにならなければ tail を読み直す)。older は読み込み済みの先頭より
//   前、更新は tail。agent TL はその agent を読み、agent を切り替える前の要求
//   への応答は取り込まない
// - useLiveTailSubscription: active で接続中のセッション TL だけが購読し、
//   購読の応答を待ってから外す。行が DOM に入ったら latency trace を閉じる
// - useForkOrigin: セッションごとに 1 度だけ fork 地点を問い合わせる
import { afterEach, describe, expect, test } from "bun:test";
import { h, type ComponentChild } from "preact";
import { act } from "preact/test-utils";
import type { PeerInfo } from "@ccmsg/protocol";
import { AppContext, useApp } from "../src/client/context.ts";
import type { AgentRef } from "../src/client/locator.ts";
import { EMPTY_SIDEBAR_URL } from "../src/client/sidebar-url.ts";
import type { TimelineState } from "../src/client/store.ts";
import { setActiveTraceCollector, type TraceCollector } from "../src/client/trace.ts";
import { useStoreState, type Store } from "../src/client/useStore.ts";
import { useForkOrigin } from "../src/client/components/timeline/useForkOrigin.ts";
import { useLiveTailSubscription } from "../src/client/components/timeline/useLiveTailSubscription.ts";
import { useTranscriptLoader } from "../src/client/components/timeline/useTranscriptLoader.ts";
import { defined, peerLocation } from "./helpers.ts";
import { withDom } from "./dom.ts";
import { renderHook, type RenderedHook } from "./render-hook.ts";
import { endOf, exchange, FakeTranscriptWs, page, SID, timelineStore } from "./timeline-harness.ts";

withDom();

let unmounts: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const unmount of unmounts) await unmount();
  unmounts = [];
  setActiveTraceCollector(null);
});

function timelineOf(store: Store): TimelineState {
  return defined(store.getState().sessionTrees.get(SID), "session tree").timeline;
}

/** store の sid の TimelineState を読み、hook に渡す。 */
function useTimeline(): TimelineState {
  const { store } = useApp();
  const tree = useStoreState(store, (s) => s.sessionTrees.get(SID));
  return defined(tree, "session tree").timeline;
}

async function mountHook<P, R>(
  store: Store,
  ws: FakeTranscriptWs,
  hook: (props: P) => R,
  props: P,
): Promise<RenderedHook<P, R>> {
  const wrap = (child: ComponentChild) =>
    h(AppContext.Provider, { value: { store, ws: ws.handle } }, child);
  const rendered = await renderHook(hook, props, { wrap });
  unmounts.push(rendered.unmount);
  return rendered;
}

/** `promise` の値。解決までに起きる描画を act で包む。 */
async function settle<T>(promise: Promise<T>): Promise<T> {
  const settled: Array<{ got: T }> = [];
  await act(async () => {
    settled.push({ got: await promise });
  });
  return defined(settled[0], "settled value").got;
}

interface LoaderProps {
  active: boolean;
}

/** TimelinePanes と同じく、agent は store の今の選択から渡す (agent の切り
 * 替えと TimelineState の作り直しが同じ render で届く)。 */
function useLoader({ active }: LoaderProps) {
  const { store } = useApp();
  const agent = useStoreState(store, (s) => s.currentAgent);
  const timeline = useTimeline();
  return useTranscriptLoader({ sid: SID, agent, active, timeline });
}

async function mountLoader(
  options: { connected?: boolean; agent?: AgentRef; active?: boolean } = {},
): Promise<{
  store: Store;
  ws: FakeTranscriptWs;
  hook: RenderedHook<LoaderProps, ReturnType<typeof useLoader>>;
}> {
  const store = timelineStore({ connected: options.connected, agent: options.agent });
  const ws = new FakeTranscriptWs(store);
  const hook = await mountHook(store, ws, useLoader, { active: options.active ?? true });
  return { store, ws, hook };
}

describe("useTranscriptLoader", () => {
  test("reads the tail once, after both the connection and the Timeline are up", async () => {
    const { store, ws, hook } = await mountLoader({ connected: false, active: false });
    expect(ws.reads).toHaveLength(0);
    await act(() => store.dispatch({ type: "conn/status", status: "connected" }));
    expect(ws.reads).toHaveLength(0);
    await hook.rerender({ active: true });
    expect(ws.reads).toHaveLength(1);
    expect(timelineOf(store).status).toBe("loading");

    await ws.lastRead().answer(page(exchange(1)));
    expect(timelineOf(store).status).toBe("loaded");
    expect(ws.reads).toHaveLength(1);
  });

  test("an agent Timeline passes the agent's fields with every read", async () => {
    const agent = { agentId: "ag", runId: "run" };
    const { ws, hook } = await mountLoader({ agent });
    expect(ws.lastRead().opts).toEqual({ agent_id: "ag", run_id: "run" });
    await ws.lastRead().answer(page(exchange(2), 100));
    await act(() => {
      void hook.current().loadOlder();
    });
    expect(ws.lastRead().opts).toEqual({ agent_id: "ag", run_id: "run", before: 100 });
  });

  test("an answer for the agent the Timeline has since switched away from is not taken", async () => {
    const { store, ws } = await mountLoader({ agent: { agentId: "first" } });
    const stale = ws.lastRead();
    await act(() =>
      store.dispatch({
        type: "locator/changed",
        locator: { view: "timeline", sid: SID, agent: { agentId: "second" } },
        sidebar: EMPTY_SIDEBAR_URL,
      }),
    );
    expect(ws.lastRead().opts).toEqual({ agent_id: "second" });
    await stale.answer(page(exchange(1)));
    expect(timelineOf(store).status).toBe("loading");
    await ws.lastRead().answer(page(exchange(2)));
    expect(timelineOf(store).status).toBe("loaded");
  });

  test("a tail push that does not line up catches up from the cached end, staying loaded", async () => {
    const { store, ws } = await mountLoader();
    await ws.lastRead().answer(page(exchange(1)));
    const end = timelineOf(store).end;
    await act(() =>
      store.dispatch({
        type: "timeline/tail",
        sid: SID,
        lines: exchange(3),
        start: end + 100,
        end: end + 200,
        size: end + 200,
      }),
    );
    expect(ws.reads).toHaveLength(2);
    expect(ws.lastRead().opts).toEqual({ after: end });
    expect(timelineOf(store).status).toBe("loaded");
    await ws.lastRead().answer(page(exchange(2), end));
    expect(timelineOf(store).needsResync).toBeUndefined();
    expect(timelineOf(store).lines).toEqual([...exchange(1), ...exchange(2)]);
  });

  // Arriving at a loaded Timeline reads only what was written after its end
  // and keeps what the reader had loaded, older pages included, on screen.
  test("arriving again (active again, or a reconnect) reads what was appended after the cached end", async () => {
    const { store, ws, hook } = await mountLoader();
    const older = exchange(1);
    const olderEnd = endOf(older, 0);
    await ws.lastRead().answer(page(exchange(2), olderEnd));
    await act(() => {
      void hook.current().loadOlder();
    });
    await ws.lastRead().answer(page(older, 0));
    const end = timelineOf(store).end;

    await hook.rerender({ active: false });
    await hook.rerender({ active: true });
    expect(ws.reads).toHaveLength(3);
    expect(ws.lastRead().opts).toEqual({ after: end });
    expect(timelineOf(store).status).toBe("loaded");
    await ws.lastRead().answer(page(exchange(3), end));
    expect(timelineOf(store).lines).toEqual([...older, ...exchange(2), ...exchange(3)]);
    expect(timelineOf(store).start).toBe(0);
    expect(timelineOf(store).atStart).toBe(true);

    await act(() => store.dispatch({ type: "conn/status", status: "disconnected" }));
    await act(() => store.dispatch({ type: "conn/status", status: "connected" }));
    expect(ws.reads).toHaveLength(4);
    expect(ws.lastRead().opts).toEqual({ after: timelineOf(store).end });
  });

  // An answer that says more follows is followed by the next page, from its end.
  test("catching up pages on while the answer ends short of the transcript's size", async () => {
    const { store, ws, hook } = await mountLoader();
    await ws.lastRead().answer(page(exchange(1)));
    const end = timelineOf(store).end;
    await hook.rerender({ active: false });
    await hook.rerender({ active: true });
    const firstEnd = endOf(exchange(2), end);
    await ws.lastRead().answer({
      ok: true,
      sid: SID,
      lines: exchange(2),
      start: end,
      end: firstEnd,
      size: firstEnd + 1000,
    });
    expect(ws.reads).toHaveLength(3);
    expect(ws.lastRead().opts).toEqual({ after: firstEnd });
    await ws.lastRead().answer(page(exchange(3), firstEnd));
    expect(ws.reads).toHaveLength(3);
    expect(timelineOf(store).lines).toEqual([...exchange(1), ...exchange(2), ...exchange(3)]);
  });

  // The transcript was replaced or cut short: the daemon answers with a start
  // other than the end asked from, and the cache is read again from the tail.
  test("a transcript that does not continue from the cached end is read again from its tail", async () => {
    const { store, ws, hook } = await mountLoader();
    await ws.lastRead().answer(page(exchange(1)));
    const end = timelineOf(store).end;
    await hook.rerender({ active: false });
    await hook.rerender({ active: true });
    await ws.lastRead().answer({ ok: true, sid: SID, lines: [], start: 10, end: 10, size: 10 });
    expect(ws.reads).toHaveLength(3);
    expect(ws.lastRead().opts).toBeUndefined();
    expect(timelineOf(store).status).toBe("loaded");
    await ws.lastRead().answer(page(exchange(5)));
    expect(timelineOf(store).lines).toEqual(exchange(5));
    expect(end).toBeGreaterThan(10);
  });

  test("arriving at a Timeline whose read failed reads the tail again", async () => {
    const { store, ws, hook } = await mountLoader();
    await ws
      .lastRead()
      .answer({ ok: false, error: { code: "not_found", msg: "transcript not found" } });
    expect(timelineOf(store).status).toBe("error");
    await hook.rerender({ active: false });
    await hook.rerender({ active: true });
    expect(ws.reads).toHaveLength(2);
    expect(ws.lastRead().opts).toBeUndefined();
  });

  test("older reads before the loaded start and prepends; nothing once the start is reached", async () => {
    const { store, ws, hook } = await mountLoader();
    const older = exchange(1);
    const olderEnd = endOf(older, 0);
    await ws.lastRead().answer(page(exchange(2), olderEnd));
    await act(() => {
      void hook.current().loadOlder();
    });
    expect(ws.lastRead().opts).toEqual({ before: olderEnd });
    await ws.lastRead().answer(page(older, 0));
    expect(timelineOf(store).lines).toHaveLength(4);
    expect(timelineOf(store).atStart).toBe(true);

    let again: Promise<void> | null | undefined;
    await act(() => {
      again = hook.current().loadOlder();
    });
    expect(again).toBeNull();
    expect(ws.reads).toHaveLength(2);
  });

  // A click on a request under the 🔐 filter (DR-0058 §6) to one outside the window (DR-0050 §6):
  // older pages are read one after another, each from where the one before
  // left off, until the lines have what is looked for.
  test("older until found reads page after page, each once the one before is in", async () => {
    const { store, ws, hook } = await mountLoader();
    const oldest = exchange(1);
    const middle = exchange(2);
    const middleStart = endOf(oldest, 0);
    const windowStart = endOf(middle, middleStart);
    await ws.lastRead().answer(page(exchange(3), windowStart));
    const hasFirst = (lines: readonly string[]) =>
      lines.some((line) => line.includes("question 1")) ? "found" : null;

    let settled = false;
    let pending: Promise<string | null> = Promise.resolve(null);
    await act(() => {
      pending = hook.current().loadOlderUntil(hasFirst);
      void pending.then(() => {
        settled = true;
      });
    });
    expect(ws.reads).toHaveLength(2);
    expect(ws.lastRead().opts).toEqual({ before: windowStart });
    await ws.lastRead().answer(page(middle, middleStart));
    expect(ws.reads).toHaveLength(3);
    expect(ws.lastRead().opts).toEqual({ before: middleStart });
    expect(settled).toBe(false);
    await ws.lastRead().answer(page(oldest, 0));
    expect(await settle(pending)).toBe("found");
    expect(ws.reads).toHaveLength(3);
    expect(timelineOf(store).lines).toEqual([...oldest, ...middle, ...exchange(3)]);
  });

  test("older until found reads nothing when the lines have it, and gives up at the start", async () => {
    const { ws, hook } = await mountLoader();
    const older = exchange(1);
    const olderEnd = endOf(older, 0);
    await ws.lastRead().answer(page(exchange(2), olderEnd));
    const has = (words: string) => (lines: readonly string[]) =>
      lines.some((line) => line.includes(words)) ? words : null;

    let inWindow: string | null | undefined;
    await act(async () => {
      inWindow = await hook.current().loadOlderUntil(has("question 2"));
    });
    expect(inWindow).toBe("question 2");
    expect(ws.reads).toHaveLength(1);

    let nowhere: Promise<string | null> = Promise.resolve("not asked");
    await act(() => {
      nowhere = hook.current().loadOlderUntil(has("question 9"));
    });
    expect(ws.reads).toHaveLength(2);
    await ws.lastRead().answer(page(older, 0));
    expect(await settle(nowhere)).toBeNull();
    expect(ws.reads).toHaveLength(2);
  });

  test("older until found stops when a page fails", async () => {
    const { store, ws, hook } = await mountLoader();
    await ws.lastRead().answer(page(exchange(2), 500));
    let found: Promise<string | null> = Promise.resolve("not asked");
    await act(() => {
      found = hook.current().loadOlderUntil(() => null);
    });
    await ws.lastRead().answer({ ok: false, error: { code: "io", msg: "read failed" } });
    expect(await settle(found)).toBeNull();
    expect(timelineOf(store).status).toBe("error");
    expect(ws.reads).toHaveLength(2);
  });

  test("refresh re-reads the tail and settles once the answer is in the store; null while loading", async () => {
    const { store, ws, hook } = await mountLoader();
    expect(hook.current().refresh()).toBeNull();
    await ws.lastRead().answer(page(exchange(1)));

    let settled = false;
    await act(() => {
      void hook
        .current()
        .refresh()
        ?.then(() => {
          settled = true;
        });
    });
    expect(ws.reads).toHaveLength(2);
    expect(ws.lastRead().opts).toBeUndefined();
    expect(settled).toBe(false);
    await ws.lastRead().answer(page([...exchange(1), ...exchange(2)]));
    expect(settled).toBe(true);
    expect(timelineOf(store).lines).toHaveLength(4);
  });
});

function peerRow(sid: string): PeerInfo {
  return {
    sid,
    ...peerLocation("owner/repo", "ws"),
    cwd: `/w/${sid}`,
    connected_at: "2026-11-05T00:00:00.000Z",
    transcript_path: `/p/${sid}.jsonl`,
  };
}

interface TailProps {
  active: boolean;
  agent: AgentRef | null;
}

function useTail({ active, agent }: TailProps): void {
  const timeline = useTimeline();
  useLiveTailSubscription({ sid: SID, active, agent, timeline });
}

describe("useLiveTailSubscription", () => {
  test("subscribes while active and connected, and unsubscribes after the subscribe answered", async () => {
    const store = timelineStore({ connected: false });
    const ws = new FakeTranscriptWs(store);
    const hook = await mountHook(store, ws, useTail, { active: true, agent: null });
    expect(ws.subscribes).toEqual([]);
    await act(() => store.dispatch({ type: "conn/status", status: "connected" }));
    expect(ws.subscribes).toEqual([SID]);

    await act(async () => {
      await hook.rerender({ active: false, agent: null });
    });
    expect(ws.unsubscribes).toEqual([SID]);
  });

  // 何を保証するか: daemon に断られた購読 (daemon の再起動直後などで、セッションが
  // まだ登録されていない) は、そのセッションの peer の行が変わった (登録された、
  // transcript を名乗った) のを合図にもう一度出す。時間で再試行しないので、他の
  // セッションの peer の変化や、行が変わらないうちは出さない。
  test("a refused subscribe is made again once the session's peer row changes", async () => {
    const store = timelineStore({ connected: false });
    const ws = new FakeTranscriptWs(store);
    ws.refuseSubscribes = 1;
    await mountHook(store, ws, useTail, { active: true, agent: null });
    await act(() => store.dispatch({ type: "conn/status", status: "connected" }));
    expect(ws.subscribes).toEqual([SID]);

    const other = { ...peerRow(SID), sid: "ffffffff-0000-4000-8000-00000000000f" };
    await act(() => store.dispatch({ type: "peers/loaded", peers: [other] }));
    expect(ws.subscribes).toEqual([SID]);

    await act(() => store.dispatch({ type: "peers/loaded", peers: [other, peerRow(SID)] }));
    expect(ws.subscribes).toEqual([SID, SID]);

    await act(() => store.dispatch({ type: "peers/loaded", peers: [peerRow(SID)] }));
    expect(ws.subscribes).toEqual([SID, SID]);
  });

  // 何を保証するか (DR-0025 §4): agent の TL は、セッション本体の TL と同じく
  // 開いている間 live に伸びる。購読するのはその agent の transcript で、
  // transcript_read と同じ field で名指す (セッション本体の transcript は購読
  // しない: agent の TL に本体の行は要らない)。別の agent に切り替えると前の
  // agent の購読を外して次を購読し、TL を閉じると外す。
  test("an agent Timeline subscribes to that agent's transcript, and moves the subscription with the agent", async () => {
    const store = timelineStore();
    const ws = new FakeTranscriptWs(store);
    const first: TailProps = { active: true, agent: { agentId: "a1111111111111111" } };
    const hook = await mountHook(store, ws, useTail, first);
    expect(ws.subscribes).toEqual([]);
    expect(ws.agentSubscribes).toEqual([{ sid: SID, agent: { agent_id: "a1111111111111111" } }]);

    await act(async () => {
      await hook.rerender({
        active: true,
        agent: { runId: "wf_01234567-abc", agentId: "a2222222222222222" },
      });
    });
    expect(ws.agentUnsubscribes).toEqual([{ sid: SID, agent: { agent_id: "a1111111111111111" } }]);
    expect(ws.agentSubscribes.at(-1)).toEqual({
      sid: SID,
      agent: { agent_id: "a2222222222222222", run_id: "wf_01234567-abc" },
    });

    await act(async () => {
      await hook.rerender({ active: true, agent: { teammate: "worker" } });
    });
    expect(ws.agentSubscribes.at(-1)).toEqual({ sid: SID, agent: { teammate: "worker" } });

    await act(async () => {
      await hook.rerender({ active: false, agent: { teammate: "worker" } });
    });
    expect(ws.agentUnsubscribes.at(-1)).toEqual({ sid: SID, agent: { teammate: "worker" } });
    expect(ws.subscribes).toEqual([]);
  });

  test("closes the latency trace when loaded rows reach the document", async () => {
    const commits: Array<{ sid: string; end: number }> = [];
    const collector: TraceCollector = {
      noteWsReceive() {},
      noteStoreDispatch() {},
      noteDomCommit(sid, end) {
        commits.push({ sid, end });
      },
      pendingCount: () => 0,
    };
    const store = timelineStore();
    const ws = new FakeTranscriptWs(store);
    // ws の client は作られる時に自分の collector を据えるので、その後で差し替える。
    setActiveTraceCollector(collector);
    await mountHook(store, ws, useTail, { active: true, agent: null });
    await act(() => store.dispatch({ type: "timeline/loading", sid: SID, generation: 1 }));
    expect(commits).toEqual([]);
    await act(() =>
      store.dispatch({
        type: "timeline/loaded",
        sid: SID,
        generation: 1,
        mode: "replace",
        response: { ok: true, sid: SID, lines: exchange(1), start: 0, end: 50, size: 50 },
      }),
    );
    expect(commits).toEqual([{ sid: SID, end: 50 }]);
  });
});

describe("useForkOrigin", () => {
  function useOrigin(props: { active: boolean; agentActive: boolean }) {
    return useForkOrigin({ sid: SID, ...props });
  }

  test("asks once per session and returns the answer", async () => {
    const store = timelineStore();
    const ws = new FakeTranscriptWs(store);
    const hook = await mountHook(store, ws, useOrigin, { active: true, agentActive: false });
    await act(() => Promise.resolve());
    expect(ws.forkOrigins).toEqual([SID]);
    expect(hook.current()).toBeNull();

    await hook.rerender({ active: false, agentActive: false });
    await hook.rerender({ active: true, agentActive: false });
    expect(ws.forkOrigins).toEqual([SID]);
  });

  test("an agent Timeline does not ask", async () => {
    const store = timelineStore();
    const ws = new FakeTranscriptWs(store);
    const hook = await mountHook(store, ws, useOrigin, { active: true, agentActive: true });
    expect(ws.forkOrigins).toEqual([]);
    expect(hook.current()).toBeUndefined();
  });
});
