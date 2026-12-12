// How the watch child selects the messages of a run to tell (DR-0077 §4,
// 統括の判断 2026-12-11): `message.match` in its order, each part alone and
// together, and the messages added before and after a selected one.
//
// 保証内容:
//   - 処理の順: ignores (masks の前の本文に当てる) → masks → scopes → patterns → changed →
//     extends。ignores に当たった message は丸ごと捨て、前後に足す数にも数えない
//   - masks は判定の写しだけを潰し、通知の本文は潰さない
//   - scopes は masks の後の写しから全部の一致を正規表現の順・出現の順に `\n` でつなぐ。どれも
//     一致しない message は選ばず、比較の値も変えない。patterns は scopes があれば集めた部分に、
//     無ければ masks の後の写しに当てる
//   - patterns の ["."] (module が補う default) では空の message を選ばない
//   - changed は判定の文を trim したもののハッシュを、直前に選ばれた message (直前の message では
//     ない) と比べる。最初の比べる相手は start で受けたハッシュ。false なら比べない
//   - extends.before は選ばれた message の前の、捨てていない、まだ通知に入れていない message を
//     最大 before 個。extends.after はその後の message を after 個まで同じ通知に足し、足している
//     間に選ばれた message は同じ通知に足して残りを数え直す。sent (module が通知を閉じた) の後は
//     足さない
//   - 選ばれた message は通知のまとまりごとの番号 (group) を新しく持ち、after はその番号を持つ。
//     after を数えている間に選ばれた message は、その前の番号に joins する。sent は番号が今
//     数えているまとまりの時だけ止める (遅れて届いた前のまとまりの sent は、後のまとまりを止めない)
//   - after_in_read (module に debounce の待ちが無い) の時、after は選ばれた message と同じ読み込みで
//     区切られた message だけで、読み込みの終わり (endRead) で数えるのをやめ、その group を返す。
//     after を数え終えた after は last を持つ。同じ読み込みの中で選ばれた message は今どおり joins
//     して数え直す。読み込みの終わりの後の message は after に足さず、次の選ばれた message の before
//     になる。after_in_read でない時、読み込みの終わりは何も変えない
//   - new RegExp(s, "v") にできない正規表現は、項目と何番目かを文にして断る。(?i:...) は使える
import { describe, expect, test } from "bun:test";
import * as crypto from "node:crypto";
import type { WatchChildMatch } from "@ccmsg/protocol";
import { compileMatch, MessageSelector, type Selection } from "../src/watch-match.ts";

const sha256 = (text: string): string => crypto.createHash("sha256").update(text).digest("hex");

const NONE: WatchChildMatch = {
  ignores: [],
  masks: [],
  scopes: [],
  patterns: ["."],
  changed: true,
  before: 0,
  after: 0,
  after_in_read: false,
};

function selectorOf(over: Partial<WatchChildMatch>, hash?: string): MessageSelector {
  const compiled = compileMatch({ ...NONE, ...over });
  if (!compiled.ok) throw new Error(compiled.error);
  return new MessageSelector(compiled.value, hash);
}

let at = 0;
function message(text: string) {
  at += 1;
  return { at, bytes: Buffer.byteLength(text), text, body: { text } };
}

/** What `selector` makes of each text, in a short form: `M:<text>` for a
 * selected one (`M+` when it joins), with `[before…]`, `A:<text>` for one
 * added after, `-` for none. `<sent:N>` tells it the group N was sent. */
function run(selector: MessageSelector, texts: readonly string[]): string[] {
  return texts.map((text) => {
    const sent = /^<sent:(\d+)>$/.exec(text);
    if (sent !== null) {
      selector.sent(Number(sent[1]));
      return "sent";
    }
    return short(selector.take(message(text)));
  });
}

/** Each selection's group, and the group it joins (`M2+1`, `A2`, `-`). */
function groups(selector: MessageSelector, texts: readonly string[]): string[] {
  return texts.map((text) => {
    const sent = /^<sent:(\d+)>$/.exec(text);
    if (sent !== null) {
      selector.sent(Number(sent[1]));
      return "sent";
    }
    const selection = selector.take(message(text));
    if (selection === undefined) return "-";
    if (selection.kind === "after") return `A${String(selection.group)}`;
    return `M${String(selection.group)}${selection.joins !== undefined ? `+${String(selection.joins)}` : ""}`;
  });
}

function bodyText(piece: { body: { text: string } | { file: string } }): string {
  return "text" in piece.body ? piece.body.text : piece.body.file;
}

function short(selection: Selection | undefined): string {
  if (selection === undefined) return "-";
  if (selection.kind === "after") return `A:${bodyText(selection.piece)}`;
  const before = selection.before.map(bodyText);
  return `M${selection.joins !== undefined ? "+" : ""}:${bodyText(selection.piece)}${before.length > 0 ? `[${before.join(",")}]` : ""}`;
}

describe("each part", () => {
  test('default (patterns ["."], changed): the first, each change, not a repeat, not an empty one', () => {
    expect(run(selectorOf({}), ["a", "a", "b", "", "b", "a"])).toEqual([
      "M:a",
      "-",
      "M:b",
      "-",
      "-",
      "M:a",
    ]);
  });

  test("changed compares the text judged, trimmed; its hash is what is told back", () => {
    const selector = selectorOf({});
    const first = selector.take(message("  ok \n"));
    expect(first?.kind === "message" && first.hash).toBe(sha256("ok"));
    expect(selector.take(message("ok"))).toBeUndefined();
  });

  test("the first message is compared to the hash the start gave", () => {
    expect(run(selectorOf({}, sha256("a")), ["a", "b"])).toEqual(["-", "M:b"]);
  });

  test("changed: false selects a repeat", () => {
    expect(run(selectorOf({ changed: false }), ["a", "a"])).toEqual(["M:a", "M:a"]);
  });

  test("ignores drops a message whose body matches anywhere, before the masks", () => {
    expect(
      run(selectorOf({ ignores: ["^DEBUG"], masks: ["DEBUG"] }), ["DEBUG x", "INFO DEBUG", "y"]),
    ).toEqual(["-", "M:INFO DEBUG", "M:y"]);
  });

  test("masks blank out the copy judged, every match; the body told is whole", () => {
    const selector = selectorOf({ masks: ["\\d\\d:\\d\\d", "#\\d+"] });
    expect(run(selector, ["at 10:00 #1 ok", "at 10:05 #2 ok", "at 10:07 #3 NG"])).toEqual([
      "M:at 10:00 #1 ok",
      "-",
      "M:at 10:07 #3 NG",
    ]);
  });

  test("scopes collect their matches, by expression then by place, joined by newlines", () => {
    const selector = selectorOf({ scopes: ["state=\\w+", "id=\\d+"] });
    const first = selector.take(message("id=1 state=ok id=2 state=ng"));
    expect(first?.kind === "message" && first.hash).toBe(sha256("state=ok\nstate=ng\nid=1\nid=2"));
    // Outside the scopes changed: not a change.
    expect(selector.take(message("x id=1 y state=ok id=2 z state=ng"))).toBeUndefined();
  });

  test("a message no scope matches is not selected and leaves the compared hash as it was", () => {
    expect(run(selectorOf({ scopes: ["v\\d"] }), ["v1", "none", "v1", "v2"])).toEqual([
      "M:v1",
      "-",
      "-",
      "M:v2",
    ]);
  });

  test("scopes without patterns select by the scopes alone (no default pattern)", () => {
    // A zero-length match is a match: it selects the message, with an empty text judged.
    expect(run(selectorOf({ scopes: ["x*"], patterns: [] }), ["abc"])).toEqual(["M:abc"]);
  });

  test("patterns select on the masked copy, any of them", () => {
    expect(
      run(selectorOf({ patterns: ["FAIL", "(?i:error)"], masks: ["FAIL"] }), [
        "FAIL",
        "an Error",
        "ok",
      ]),
    ).toEqual(["-", "M:an Error", "-"]);
  });

  test("scopes with patterns: the patterns are tried inside the scopes only", () => {
    const selector = selectorOf({ scopes: ["status: \\w+"], patterns: ["fail"] });
    expect(run(selector, ["status: ok (fail count 0)", "status: fail", "status: fail"])).toEqual([
      "-",
      "M:status: fail",
      "-",
    ]);
  });

  test("changed compares to the message selected last, not the message before it", () => {
    expect(run(selectorOf({ patterns: ["x"] }), ["x1", "y", "x1", "x2"])).toEqual([
      "M:x1",
      "-",
      "-",
      "M:x2",
    ]);
  });
});

describe("extends", () => {
  test("before: up to that many messages before, the ignored ones left out", () => {
    const selector = selectorOf({ patterns: ["HIT"], before: 2, ignores: ["^#"] });
    expect(run(selector, ["a", "b", "#c", "c", "HIT 1"])).toEqual([
      "-",
      "-",
      "-",
      "-",
      "M:HIT 1[b,c]",
    ]);
  });

  test("before: none already in a notice", () => {
    const selector = selectorOf({ patterns: ["HIT"], before: 2 });
    expect(run(selector, ["a", "HIT 1", "HIT 2", "b", "HIT 3"])).toEqual([
      "-",
      "M:HIT 1[a]",
      "M:HIT 2",
      "-",
      "M:HIT 3[b]",
    ]);
  });

  test("after: that many messages after it, the ignored ones not counted", () => {
    const selector = selectorOf({ patterns: ["HIT"], after: 2, ignores: ["^#"], before: 1 });
    expect(run(selector, ["HIT 1", "a", "#x", "b", "c", "d", "HIT 2"])).toEqual([
      "M:HIT 1",
      "A:a",
      "-",
      "A:b",
      "-",
      "-",
      "M:HIT 2[d]",
    ]);
  });

  test("after: one selected meanwhile joins the notice, and the count starts again", () => {
    const selector = selectorOf({ patterns: ["HIT"], after: 2 });
    expect(run(selector, ["HIT 1", "a", "HIT 2", "b", "c", "d"])).toEqual([
      "M:HIT 1",
      "A:a",
      "M+:HIT 2",
      "A:b",
      "A:c",
      "-",
    ]);
  });

  test("after: once the notice was sent, the rest are not added, and are before of the next", () => {
    const selector = selectorOf({ patterns: ["HIT"], after: 3, before: 1 });
    expect(run(selector, ["HIT 1", "a", "<sent:1>", "b", "HIT 2", "c"])).toEqual([
      "M:HIT 1",
      "A:a",
      "sent",
      "-",
      "M:HIT 2[b]",
      "A:c",
    ]);
  });

  test("groups: each selected message a new one, joining the one whose after it came in; an after of the one it follows", () => {
    const selector = selectorOf({ patterns: ["HIT"], after: 1 });
    expect(groups(selector, ["HIT 1", "a", "b", "HIT 2", "HIT 3", "c", "d"])).toEqual([
      "M1",
      "A1",
      "-",
      "M2",
      "M3+2",
      "A3",
      "-",
    ]);
  });

  test("a late sent of a group before does not stop the after of a later one", () => {
    // The module closed HIT 1's notice and wrote sent 1; HIT 2 was selected
    // before the child read it.
    const selector = selectorOf({ patterns: ["HIT"], after: 2 });
    expect(groups(selector, ["HIT 1", "HIT 2", "<sent:1>", "a", "b", "c"])).toEqual([
      "M1",
      "M2+1",
      "sent",
      "A2",
      "A2",
      "-",
    ]);
    // A sent of the group being added to stops it.
    const other = selectorOf({ patterns: ["HIT"], after: 2 });
    expect(groups(other, ["HIT 1", "HIT 2", "<sent:2>", "a"])).toEqual(["M1", "M2+1", "sent", "-"]);
  });

  test("groups go on from the number given: a later run of the registration repeats none of an earlier one's", () => {
    const compiled = compileMatch({ ...NONE, patterns: ["HIT"], after: 1 });
    if (!compiled.ok) throw new Error(compiled.error);
    const later = new MessageSelector(compiled.value, undefined, 3);
    expect(groups(later, ["HIT 1", "a"])).toEqual(["M4", "A4"]);
    expect(later.lastGroup).toBe(4);
    // A late sent of the earlier run's group stops nothing.
    const again = new MessageSelector(compiled.value, undefined, 3);
    expect(groups(again, ["HIT 1", "<sent:3>", "a"])).toEqual(["M4", "sent", "A4"]);
  });

  test("a message after one is judged too: selected, it joins; not selected, it is added", () => {
    const selector = selectorOf({ after: 1 });
    expect(run(selector, ["a", "a", "b", "a"])).toEqual(["M:a", "A:a", "M:b", "M+:a"]);
  });
});

describe("after in one read (after_in_read: the module has no debounce wait)", () => {
  /** What `selector` makes of each text, as `run` does, but `A.:` for the
   * last after of its count; `<end>` ends the read: `end:<group>` when it
   * stopped adding after to the group, `end` when there was none. */
  function inRead(selector: MessageSelector, texts: readonly string[]): string[] {
    return texts.map((text) => {
      if (text === "<end>") {
        const group = selector.endRead();
        return group === undefined ? "end" : `end:${String(group)}`;
      }
      const selection = selector.take(message(text));
      if (selection?.kind === "after" && selection.last) {
        return `A.:${bodyText(selection.piece)}`;
      }
      return short(selection);
    });
  }

  test("the after cut in the read of the selected one, up to the count; the last says so", () => {
    const selector = selectorOf({ patterns: ["ERROR"], after: 2, after_in_read: true });
    expect(inRead(selector, ["ERROR", "a", "b", "c", "<end>", "d"])).toEqual([
      "M:ERROR",
      "A:a",
      "A.:b",
      "-",
      "end",
      "-",
    ]);
  });

  test("the read ends before the count: the group is told, and the next read's messages are not after but before", () => {
    const selector = selectorOf({ patterns: ["ERROR"], after: 3, before: 1, after_in_read: true });
    expect(inRead(selector, ["ERROR 1", "a", "<end>", "b", "ERROR 2", "<end>"])).toEqual([
      "M:ERROR 1",
      "A:a",
      "end:1",
      "-",
      "M:ERROR 2[b]",
      "end:2",
    ]);
  });

  test("one selected in the same read joins, and the count starts again", () => {
    const selector = selectorOf({ patterns: ["ERROR"], after: 2, after_in_read: true });
    expect(
      groups(selector, ["ERROR 1", "a", "ERROR 2", "b", "c", "d"]).concat(
        inRead(selector, ["<end>"]),
      ),
    ).toEqual(["M1", "A1", "M2+1", "A2", "A2", "-", "end"]);
    const open = selectorOf({ patterns: ["ERROR"], after: 2, after_in_read: true });
    expect(inRead(open, ["ERROR 1", "ERROR 2", "a", "<end>", "b"])).toEqual([
      "M:ERROR 1",
      "M+:ERROR 2",
      "A:a",
      "end:2",
      "-",
    ]);
  });

  test("without after_in_read, the end of a read changes nothing", () => {
    const selector = selectorOf({ patterns: ["HIT"], after: 2 });
    expect(inRead(selector, ["HIT", "<end>", "a", "<end>", "b"])).toEqual([
      "M:HIT",
      "end",
      "A:a",
      "end",
      "A.:b",
    ]);
  });
});

describe("compileMatch", () => {
  test('a regular expression new RegExp(s, "v") refuses: its field and place', () => {
    const compiled = compileMatch({ ...NONE, scopes: ["ok", "[(]"] });
    expect(compiled.ok).toBe(false);
    if (!compiled.ok) expect(compiled.error).toContain("message.match.scopes[1]");
  });

  test("every field compiles: global ones for masks and scopes, the rest not", () => {
    const compiled = compileMatch({
      ...NONE,
      ignores: ["a"],
      masks: ["b"],
      scopes: ["c"],
      patterns: ["d"],
    });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    expect(compiled.value.masks[0]?.flags).toBe("gv");
    expect(compiled.value.scopes[0]?.flags).toBe("gv");
    expect(compiled.value.ignores[0]?.flags).toBe("v");
    expect(compiled.value.patterns[0]?.flags).toBe("v");
  });
});
