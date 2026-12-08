// The agy conversations a session started, in its Timeline's agent names
// (agent-tree-view.ts): the model chip, and the name a bubble links by. Their
// rows in the agent tree are agent-tree-rows.test.ts's.
import type { AgyConversationSummary, SessionStatusSnapshot } from "@ccmsg/protocol";
import { expect, test } from "bun:test";
import {
  agentTimelineHrefsByName,
  agyEngineLabel,
  agyEngineLabelsByName,
} from "../src/client/components/agent-tree-view.ts";

const AGYID = "0f1e2d3c-4b5a-4968-8776-655443322110";

function conversation(over: Partial<AgyConversationSummary> = {}): AgyConversationSummary {
  return {
    agyid: AGYID,
    created_at: "2026-11-29T00:00:00.000Z",
    last_at: "2026-11-29T00:01:00.000Z",
    model: "gemini-4-neon-high",
    process: "none",
    pending: 0,
    ...over,
  };
}

test("agyEngineLabel is the model, with the effort when one was given", () => {
  expect(agyEngineLabel(conversation())).toBe("(gemini-4-neon-high)");
  expect(agyEngineLabel(conversation({ effort: "high" }))).toBe("(gemini-4-neon-high/high)");
});

test("a conversation is named as its bubbles name it, for its model and its Timeline", () => {
  expect([...agyEngineLabelsByName([conversation({ effort: "low" })])]).toEqual([
    ["agyid:0f1e2d3c", "(gemini-4-neon-high/low)"],
  ]);
  const status: SessionStatusSnapshot = {
    todos: [],
    workflows: [],
    background: [],
    agy_conversations: [conversation()],
  };
  expect(agentTimelineHrefsByName("s1", status).get("agyid:0f1e2d3c")).toBe(
    `/s/s1/timeline/agent/agy/${AGYID}`,
  );
});
