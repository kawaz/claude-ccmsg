// The agy conversations a session started, in its agent list and its Timeline's
// agent names (agent-tree-view.ts): the section by the conversation's state,
// the model chip, and the name a bubble links by.
import type { AgyConversationSummary, SessionStatusSnapshot } from "@ccmsg/protocol";
import { describe, expect, test } from "bun:test";
import {
  agentTimelineHrefsByName,
  agyEngineLabel,
  agyEngineLabelsByName,
  agySection,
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

describe("agySection", () => {
  test("a request being answered is active, a process waiting idle, none completed", () => {
    expect(agySection(conversation({ pending: 1, process: "running" }))).toBe("active");
    expect(agySection(conversation({ process: "running" }))).toBe("idle");
    expect(agySection(conversation())).toBe("completed");
  });
});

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
