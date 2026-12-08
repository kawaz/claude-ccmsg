// The descendants of the agy conversations the daemon started (agy-tree.ts,
// DR-0072 §8): read from agy's records of the subagents each conversation
// started (`brain/<parent>/.system_generated/subagents/<child>.json`) and each
// child's transcript, kept per conversation, and read again on events alone
// (a line of the root's output, a change notified while the root has a
// process). The watch is given by hand: the runtime's fs.watch can miss a
// change made right after the watch is created
// (docs/findings/2026-12-08-agy-child-transcript-watch.md).
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, test } from "bun:test";
import type { AgyConversationSummary, AgyDescendant } from "@ccmsg/protocol";
import type { WatchDirectory } from "../src/agy-transcript-follow.ts";
import { AgyTrees, agyBrainRoot } from "../src/agy-tree.ts";
import { perTestTmpDir } from "../../testkit/src/tmp.ts";
import { defined } from "./helpers.ts";

const tmpDir = perTestTmpDir();

/** A daemon's agy directory and agy's HOME, with what a test writes in. */
function place() {
  const base = tmpDir("ccmsg-agy-tree-");
  const agyDir = path.join(base, "state", "agy");
  const home = path.join(base, "home");
  const brain = agyBrainRoot(home);
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  /** The daemon's record of conversation `agyid`, started by `sid`. */
  const conversation = (agyid: string, sid: string) =>
    write(
      path.join(agyDir, agyid, "conversation.json"),
      JSON.stringify({ agyid, created_by: sid, created_at: "t", model: "m", last_at: "t" }),
    );
  /** agy's record of the subagent `child` that `parent` started. */
  const subagent = (parent: string, child: string, fields: object = {}) =>
    write(
      path.join(brain, parent, ".system_generated", "subagents", `${child}.json`),
      JSON.stringify({
        conversationId: child,
        subagentDescriptor: { typeName: "self", role: `${child} の役割` },
        state: "SUBAGENT_STATE_ALIVE",
        spawnStepIndex: 2,
        ...fields,
      }),
    );
  const transcriptOf = (agyid: string) =>
    path.join(brain, agyid, ".system_generated", "logs", "transcript_full.jsonl");
  /** Lines appended to `agyid`'s transcript. */
  const steps = (agyid: string, lines: object[]) => {
    const file = transcriptOf(agyid);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
  };
  return { agyDir, home, brain, conversation, subagent, steps };
}

/** A directory watch a test drives: the directories watched, and a way to
 * say an entry of one of them changed. */
function handDirectories() {
  const watched: Array<{ dir: string; listener: (name: string | null) => void; closed: boolean }> =
    [];
  const watchDir: WatchDirectory = (dir, listener) => {
    const entry = { dir, listener, closed: false };
    watched.push(entry);
    return {
      close: () => {
        entry.closed = true;
      },
    };
  };
  const open = () => watched.filter((w) => !w.closed).map((w) => w.dir);
  const notify = (dir: string, name: string | null) =>
    defined(
      watched.findLast((w) => w.dir === dir && !w.closed),
      `a watch of ${dir}`,
    ).listener(name);
  return { watchDir, open, notify };
}

/** Trees over `p`, with each `changed` told as it comes. */
function treesOver(p: ReturnType<typeof place>, watchDir?: WatchDirectory) {
  const changed: string[] = [];
  let waiting: (() => void) | null = null;
  const trees = new AgyTrees({
    agyDir: p.agyDir,
    agyHome: () => p.home,
    changed: (sid) => {
      changed.push(sid);
      waiting?.();
    },
    log: { error: () => {} },
    ...(watchDir !== undefined ? { watchDir } : {}),
  });
  /** Resolves at the next `changed`. */
  const nextChange = () =>
    new Promise<void>((resolve) => {
      waiting = resolve;
    });
  return { trees, changed, nextChange };
}

function summary(agyid: string): AgyConversationSummary {
  return {
    agyid,
    created_at: "2026-12-08T00:00:00.000Z",
    last_at: "2026-12-08T00:00:00.000Z",
    model: "gemini-4-neon-high",
    process: "none",
    pending: 0,
  };
}

async function descendantsOf(trees: AgyTrees, sid: string, agyid: string) {
  const [shown] = await trees.withDescendants(sid, [summary(agyid)]);
  return shown?.descendants ?? [];
}

/** Each descendant's id, nested as in the tree. */
function ids(nodes: readonly AgyDescendant[]): unknown[] {
  return nodes.map((n) => (n.children.length > 0 ? [n.agyid, ids(n.children)] : n.agyid));
}

const toolCall = [{ name: "run_command", args: {} }];

describe("the descendants of a conversation", () => {
  test("children and grandchildren, with the record's role, type and state and the transcript's model, last time and turn", async () => {
    const p = place();
    p.conversation("c1", "s1");
    p.subagent("c1", "k1");
    p.subagent("c1", "k2", { state: "SUBAGENT_STATE_KILLED" });
    p.subagent("k1", "g1");
    p.steps("k1", [
      { type: "SYSTEM_MESSAGE", created_at: "2026-12-08T00:00:01Z", model: null },
      {
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-08T00:00:02Z",
        model: "gemini-4-neon-high",
        tool_calls: toolCall,
      },
    ]);
    p.steps("k2", [
      {
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-08T00:00:03Z",
        model: "claude-opus-5-5-low",
      },
    ]);
    const { trees } = treesOver(p);
    expect(await descendantsOf(trees, "s1", "c1")).toEqual([
      {
        agyid: "k1",
        role: "k1 の役割",
        type_name: "self",
        state: "SUBAGENT_STATE_ALIVE",
        model: "gemini-4-neon-high",
        last_at: "2026-12-08T00:00:02Z",
        in_turn: true,
        children: [
          {
            agyid: "g1",
            role: "g1 の役割",
            type_name: "self",
            state: "SUBAGENT_STATE_ALIVE",
            in_turn: true,
            children: [],
          },
        ],
      },
      {
        agyid: "k2",
        role: "k2 の役割",
        type_name: "self",
        state: "SUBAGENT_STATE_KILLED",
        model: "claude-opus-5-5-low",
        last_at: "2026-12-08T00:00:03Z",
        in_turn: false,
        children: [],
      },
    ]);
  });

  // DR-0072 §15 (追加の決定 3): 子の transcript の最後の行が turn の終わり (tool を
  // 呼ばない PLANNER_RESPONSE、ERROR_MESSAGE) か、turn の途中 (入力、tool の呼び出し、
  // tool の結果) か。model は最後の PLANNER_RESPONSE の行の値。
  test("whether the last line is inside a turn, and the model of the latest planner response", async () => {
    const p = place();
    p.conversation("c1", "s1");
    const lasts: Array<[string, object, boolean]> = [
      ["a", { type: "GENERIC", created_at: "t" }, true],
      ["b", { type: "PLANNER_RESPONSE", created_at: "t", model: "m2", tool_calls: [] }, false],
      ["c", { type: "ERROR_MESSAGE", created_at: "t" }, false],
      ["d", { type: "USER_INPUT", created_at: "t" }, true],
    ];
    for (const [id, last] of lasts) {
      p.subagent("c1", id);
      p.steps(id, [
        { type: "PLANNER_RESPONSE", created_at: "t", model: "m1", tool_calls: toolCall },
        last,
      ]);
    }
    const { trees } = treesOver(p);
    const found = await descendantsOf(trees, "s1", "c1");
    expect(found.map((n) => [n.agyid, n.model, n.in_turn])).toEqual([
      ["a", "m1", true],
      ["b", "m2", false],
      ["c", "m1", false],
      ["d", "m1", true],
    ]);
  });

  test("a child that is another session's conversation, and a record naming another conversation than its file, are left out", async () => {
    const p = place();
    p.conversation("c1", "s1");
    p.conversation("c2", "s2");
    p.subagent("c1", "c2");
    p.subagent("c1", "k1", { conversationId: "x9" });
    p.subagent("c1", "k2");
    const { trees } = treesOver(p);
    expect(ids(await descendantsOf(trees, "s1", "c1"))).toEqual(["k2"]);
  });

  test("the tree is read once, then again on a line of the root's output, which tells the change", async () => {
    const p = place();
    p.conversation("c1", "s1");
    p.subagent("c1", "k1");
    const { trees, changed } = treesOver(p);
    expect(ids(await descendantsOf(trees, "s1", "c1"))).toEqual(["k1"]);
    p.subagent("c1", "k2");
    // 次のスナップショットは保持している木を返し、記録を読み直さない。
    expect(ids(await descendantsOf(trees, "s1", "c1"))).toEqual(["k1"]);
    expect(changed).toEqual([]);
    await trees.wrote("c1");
    expect(ids(await descendantsOf(trees, "s1", "c1"))).toEqual(["k1", "k2"]);
    expect(changed).toEqual(["s1"]);
    // 変化の無い読み直しは知らせない。
    await trees.wrote("c1");
    expect(changed).toEqual(["s1"]);
  });
});

describe("watching a tree while its root has a process", () => {
  test("the subagents/ of each conversation and the logs/ of each descendant are watched, and closed when the process ends", async () => {
    const p = place();
    p.conversation("c1", "s1");
    p.subagent("c1", "k1");
    p.steps("k1", [{ type: "SYSTEM_MESSAGE", created_at: "t" }]);
    const hand = handDirectories();
    const { trees, nextChange } = treesOver(p, hand.watchDir);
    expect(ids(await descendantsOf(trees, "s1", "c1"))).toEqual(["k1"]);
    expect(hand.open()).toEqual([]);
    trees.recorded("c1", "s1", true);
    await trees.wrote("c1");
    const sub = (id: string) => path.join(p.brain, id, ".system_generated", "subagents");
    const logs = (id: string) => path.join(p.brain, id, ".system_generated", "logs");
    // k1 の subagents/ はまだ無い: 存在する最も近い親 (k1 の .system_generated) を監視する。
    expect(hand.open().toSorted()).toEqual(
      [sub("c1"), path.join(p.brain, "k1", ".system_generated"), logs("k1")].toSorted(),
    );
    // 子が子を起こすと、通知で木を読み直し、孫の監視を追加する。
    const changing = nextChange();
    p.subagent("k1", "g1");
    hand.notify(path.join(p.brain, "k1", ".system_generated"), "subagents");
    await changing;
    expect(ids(await descendantsOf(trees, "s1", "c1"))).toEqual([["k1", ["g1"]]]);
    expect(hand.open()).toContain(sub("k1"));
    trees.recorded("c1", "s1", false);
    expect(hand.open()).toEqual([]);
  });

  test("a change the watch did not notify is taken in with the next notification", async () => {
    const p = place();
    p.conversation("c1", "s1");
    p.subagent("c1", "k1");
    p.steps("k1", [{ type: "SYSTEM_MESSAGE", created_at: "2026-12-08T00:00:01Z" }]);
    const hand = handDirectories();
    const { trees, nextChange } = treesOver(p, hand.watchDir);
    trees.recorded("c1", "s1", true);
    await descendantsOf(trees, "s1", "c1");
    await trees.wrote("c1");
    // 通知されなかった変更: 新しい子 k2。
    p.subagent("c1", "k2");
    // 次の通知 (k1 の transcript の追記) で、k2 も取り込む。
    const changing = nextChange();
    p.steps("k1", [{ type: "GENERIC", created_at: "2026-12-08T00:00:05Z" }]);
    hand.notify(path.join(p.brain, "k1", ".system_generated", "logs"), "transcript_full.jsonl");
    await changing;
    const found = await descendantsOf(trees, "s1", "c1");
    expect(found.map((n) => [n.agyid, n.last_at ?? null])).toEqual([
      ["k1", "2026-12-08T00:00:05Z"],
      ["k2", null],
    ]);
  });
});

describe("the scope of a session's Timeline", () => {
  test("a conversation the session started, its descendants, and a child not in the tree yet are in it", async () => {
    const p = place();
    p.conversation("c1", "s1");
    p.subagent("c1", "k1");
    const { trees } = treesOver(p);
    expect(await trees.scope("s1", "c1")).toEqual({
      ok: true,
      value: { dir: path.join(p.brain, "c1"), brainRoot: p.brain, descendant: false },
    });
    expect(await trees.scope("s1", "k1")).toMatchObject({ ok: true, value: { descendant: true } });
    // 木を読んだ後に起きた子: そのリクエストの時点で記録を 1 回確認して取り込む。
    p.subagent("k1", "g1");
    expect(await trees.scope("s1", "g1")).toMatchObject({ ok: true, value: { descendant: true } });
    expect(ids(await descendantsOf(trees, "s1", "c1"))).toEqual([["k1", ["g1"]]]);
  });

  test("another session's conversation, its descendants and a conversation of no one's are not", async () => {
    const p = place();
    p.conversation("c1", "s1");
    p.conversation("c2", "s2");
    p.subagent("c2", "k2");
    const { trees } = treesOver(p);
    for (const agyid of ["c2", "k2", "nobody"]) {
      expect(await trees.scope("s1", agyid)).toMatchObject({ ok: false, code: "not_found" });
    }
    expect(await trees.scope("s2", "k2")).toMatchObject({ ok: true });
    expect(await trees.scope("s1", "..")).toMatchObject({ ok: false, code: "bad_request" });
  });
});
