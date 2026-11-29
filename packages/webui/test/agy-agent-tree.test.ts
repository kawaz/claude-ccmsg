// The agy conversations a session started, in its agent list and its Timeline's
// agent names (agent-tree-view.ts): the section by the conversation's state,
// the model headings of the list, the model chip, and the name a bubble links
// by.
import type { AgyConversationSummary, SessionStatusSnapshot } from "@ccmsg/protocol";
import { describe, expect, test } from "bun:test";
import {
  agentTimelineHrefsByName,
  agyEngineLabel,
  agyEngineLabelsByName,
  agySection,
  groupAgyByModel,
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

// 何を保証するか (DR-0020 Addendum 2026-11-06): agy の会話も Agents の区画と同じ
// 規則で model の見出しに分ける。見出しは model id の系列名、effort は id の末尾、
// id に無ければ記録の effort。見出しは名前の順、中は effort の高い順、同じ
// effort の中は渡された順 (新しい順)。
describe("groupAgyByModel", () => {
  const view = (conversations: AgyConversationSummary[]) =>
    groupAgyByModel(conversations).map((g) => [
      g.model ?? null,
      g.rows.map((r) => [r.item.agyid.slice(0, 1), r.effort ?? null]),
    ]);

  test("the series is the heading, the id's effort or the recorded one the row's", () => {
    expect(
      view([
        conversation({ agyid: "a", model: "gemini-4-neon-low" }),
        conversation({ agyid: "b", model: "gemini-4-carbon-medium" }),
        conversation({ agyid: "c", model: "gemini-4-neon-high" }),
        conversation({ agyid: "d", model: "gemini-3.8-flash", effort: "low" }),
        conversation({ agyid: "e", model: "gemini-4-neon-high" }),
        conversation({ agyid: "f", model: "gemini-4-hydrogen" }),
      ]),
    ).toEqual([
      ["carbon", [["b", "medium"]]],
      ["flash", [["d", "low"]]],
      ["hydrogen", [["f", null]]],
      [
        "neon",
        [
          ["c", "high"],
          ["e", "high"],
          ["a", "low"],
        ],
      ],
    ]);
  });

  test("an id of no series is its own heading", () => {
    expect(view([conversation({ agyid: "a", model: "m" })])).toEqual([["m", [["a", null]]]]);
  });
});
