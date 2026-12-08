// What was written between a Timeline's first read and its subscribe comes in
// no event (DR-0009 addendum, DR-0073 §11): a cache that ends before the size
// the subscribe's reply says its events start from reads on from its end with
// `after`. The session's own Timeline and an agy conversation's use the same
// subscription (useLiveTailSubscription).
import { afterEach, describe, expect, test } from "bun:test";
import { h } from "preact";
import { AgyTimeline } from "../src/client/components/timeline/AgyTimeline.tsx";
import { Timeline } from "../src/client/components/timeline/Timeline.tsx";
import { useApp } from "../src/client/context.ts";
import type { AgentRef } from "../src/client/locator.ts";
import { useStoreState } from "../src/client/useStore.ts";
import { withDom } from "./dom.ts";
import { endOf, FakeTranscriptWs, Mounted, page, SID, timelineStore } from "./timeline-harness.ts";

withDom();

const mounted = new Mounted();
afterEach(async () => {
  await mounted.unmount();
});

const AGYID = "0f1e2d3c-4b5a-4968-8776-655443322110";

function TimelineOf({ agent }: { agent: AgentRef | null }) {
  const { store } = useApp();
  const tree = useStoreState(store, (s) => s.sessionTrees.get(SID));
  if (tree === undefined) return null;
  if (agent?.agyid !== undefined) {
    return h(AgyTimeline, {
      sid: SID,
      agyid: agent.agyid,
      conversation: undefined,
      timeline: tree.timeline,
      active: true,
      visible: true,
    });
  }
  return h(Timeline, {
    key: SID,
    sid: SID,
    timeline: tree.timeline,
    search: tree.timelineSearch,
    sessionStatus: undefined,
    agent,
    active: true,
    visible: true,
  });
}

const LINES = [JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "依頼" })];

describe("a subscribe that starts after the cache's end", () => {
  for (const [what, agent, fields] of [
    ["the session's own Timeline", null, {}],
    ["an agy conversation's Timeline", { agyid: AGYID }, { agyid: AGYID }],
  ] as const) {
    test(`${what} reads on from its end with after`, async () => {
      const store = timelineStore(agent === null ? {} : { agent });
      const ws = new FakeTranscriptWs(store);
      const end = endOf(LINES, 0);
      ws.subscribeSize = end + 40;
      await mounted.mount(store, ws.handle, h(TimelineOf, { agent }));
      await ws.lastRead().answer(page(LINES));
      expect(ws.lastRead().opts).toEqual({ ...fields, after: end });
    });

    test(`${what} reads nothing more when the subscribe starts at its end`, async () => {
      const store = timelineStore(agent === null ? {} : { agent });
      const ws = new FakeTranscriptWs(store);
      ws.subscribeSize = endOf(LINES, 0);
      await mounted.mount(store, ws.handle, h(TimelineOf, { agent }));
      await ws.lastRead().answer(page(LINES));
      expect(ws.reads).toHaveLength(1);
    });
  }
});
