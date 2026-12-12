// What the comment tab and the agent tab of a session's input keep while not
// sent (DR-0062 §3, DR-0035 §1, tab-drafts.ts): in memory, by session and by
// what is written on.
// 保証内容:
//   - 書きかけはセッションごと・キーごと (コメントの対象、宛先の subagent) に別
//   - 文も添付も無い中身は保持しない (あれば消す)。アップロードが終わっていない・失敗した添付は
//     保持しない
//   - キーに書きかけができた時・無くなった時だけ購読者に知らせる (上書きでは知らせない)
//   - subagent のキーはコメントの対象のキー (`u:` / `c:` / `f:` / `edit:`) と重ならない
import { afterEach, describe, expect, test } from "bun:test";
import type { ComposerAttachment } from "../src/client/components/composer-attachments.ts";
import {
  agentDraftKey,
  clearTabDraft,
  hasTabDraft,
  loadTabDraft,
  resetTabDrafts,
  saveTabDraft,
  subscribeTabDrafts,
} from "../src/client/components/tab-drafts.ts";

const SID = "s-1";
const OTHER = "s-2";

afterEach(() => resetTabDrafts());

const done = (n: number): ComposerAttachment => ({
  n,
  name: `f${String(n)}.png`,
  status: "done",
  progress: 100,
  path: `/tmp/f${String(n)}.png`,
});

describe("what a tab keeps", () => {
  test("by session and by key", () => {
    saveTabDraft(SID, "u:1", { text: "一つ目", attachments: [] });
    saveTabDraft(SID, "u:2", { text: "二つ目", attachments: [] });
    saveTabDraft(OTHER, "u:1", { text: "別のセッション", attachments: [] });
    expect(loadTabDraft(SID, "u:1")).toEqual({ text: "一つ目", attachments: [] });
    expect(loadTabDraft(SID, "u:2")?.text).toBe("二つ目");
    expect(loadTabDraft(OTHER, "u:1")?.text).toBe("別のセッション");
    expect(loadTabDraft(OTHER, "u:2")).toBeNull();
    expect(hasTabDraft(SID, "u:1")).toBe(true);
    expect(hasTabDraft(OTHER, "u:2")).toBe(false);
  });

  test("a later save replaces what was kept", () => {
    saveTabDraft(SID, "u:1", { text: "前", attachments: [] });
    saveTabDraft(SID, "u:1", { text: "後", attachments: [done(1)] });
    expect(loadTabDraft(SID, "u:1")).toEqual({ text: "後", attachments: [done(1)] });
  });

  test("nothing in it keeps nothing, and forgets what was kept", () => {
    saveTabDraft(SID, "u:1", { text: "   \n", attachments: [] });
    expect(hasTabDraft(SID, "u:1")).toBe(false);
    saveTabDraft(SID, "u:1", { text: "書いた", attachments: [] });
    saveTabDraft(SID, "u:1", { text: "", attachments: [] });
    expect(loadTabDraft(SID, "u:1")).toBeNull();
  });

  test("an attachment alone is kept; one not uploaded is not", () => {
    const uploading: ComposerAttachment = {
      n: 2,
      name: "b.png",
      status: "uploading",
      progress: 40,
    };
    const failed: ComposerAttachment = {
      n: 3,
      name: "c.png",
      status: "error",
      progress: 0,
      errorMsg: "too large",
    };
    saveTabDraft(SID, "u:1", { text: "", attachments: [done(1), uploading, failed] });
    expect(loadTabDraft(SID, "u:1")).toEqual({ text: "", attachments: [done(1)] });
    // With no text, attachments that are all not uploaded keep nothing.
    saveTabDraft(SID, "u:2", { text: "", attachments: [uploading, failed] });
    expect(hasTabDraft(SID, "u:2")).toBe(false);
  });

  test("clear forgets one key and leaves the others", () => {
    saveTabDraft(SID, "u:1", { text: "一つ目", attachments: [] });
    saveTabDraft(SID, "u:2", { text: "二つ目", attachments: [] });
    clearTabDraft(SID, "u:1");
    expect(hasTabDraft(SID, "u:1")).toBe(false);
    expect(loadTabDraft(SID, "u:2")?.text).toBe("二つ目");
  });

  test("a subagent's key is its own, apart from a comment target's", () => {
    expect(agentDraftKey("a1")).not.toBe(agentDraftKey("b2"));
    for (const targetKey of ["u:a1", "c:a1", "f:a1", "edit:a1", "a1"]) {
      expect(agentDraftKey("a1")).not.toBe(targetKey);
    }
    saveTabDraft(SID, agentDraftKey("a1"), { text: "explorer へ", attachments: [] });
    saveTabDraft(SID, agentDraftKey("b2"), { text: "planner へ", attachments: [] });
    expect(loadTabDraft(SID, agentDraftKey("a1"))?.text).toBe("explorer へ");
    expect(loadTabDraft(SID, agentDraftKey("b2"))?.text).toBe("planner へ");
  });
});

describe("hearing of a key's draft", () => {
  test("told when a key comes to have one or stops having one, not when it is replaced", () => {
    let told = 0;
    const off = subscribeTabDrafts(() => {
      told += 1;
    });
    saveTabDraft(SID, "u:1", { text: "書き始め", attachments: [] });
    expect(told).toBe(1);
    saveTabDraft(SID, "u:1", { text: "書き足し", attachments: [] });
    expect(told).toBe(1);
    clearTabDraft(SID, "u:1");
    expect(told).toBe(2);
    // Nothing kept: clearing again, or saving nothing, tells nothing.
    clearTabDraft(SID, "u:1");
    saveTabDraft(SID, "u:1", { text: "", attachments: [] });
    expect(told).toBe(2);
    // A save of nothing over a draft forgets it, and tells so.
    saveTabDraft(SID, "u:1", { text: "もう一度", attachments: [] });
    saveTabDraft(SID, "u:1", { text: " ", attachments: [] });
    expect(told).toBe(4);
    off();
    saveTabDraft(SID, "u:1", { text: "聞いていない", attachments: [] });
    expect(told).toBe(4);
  });
});
