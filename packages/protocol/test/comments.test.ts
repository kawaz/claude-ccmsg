// The text a comment reaches the agent as (DR-0062 §4), and the records the
// daemon keeps of comments (§7).
// 何を保証するか:
//   - 1 つのコメントは JSON 1 行で、キーは comment / on / btw_req / btw_res /
//     before / select / after / body の順。無いキーは出力しない
//   - 対象は on で表し、値は種別語と `:` とその値 (msg_start_with: / comment: /
//     file: / btw:)。パース時は最初の `:` で分割し、以降はそのまま値として扱う
//     (file 値内の `:` も保持される)
//   - ブロックをパースし直すと元に戻る (parseCommentBlocks(commentBlockText(x)) = x)。
//     本文や選択テキストに改行・`"`・`\`・`</comment>`・JSON 風の文字列が含まれても
//     復元でき、1 ブロックは改行を含まない (本文内の文字が別行として解釈されない)
//   - まとめて送る文はブロック行を改行で並べた JSONL 形式で、全件復元できる。
//     コメントブロックのみで構成された文だけが commentOnlyBlocks で認識され、他の行が
//     混ざると対象外になる (TL のコメント吹き出しと daemon の到達確定はこの 1 規則を共有。
//     parseCommentBlocks は任意の文からブロック行を抽出する)
//   - コメント形式を満たさない JSON 行 (comment/body 欠落、未知キー、cid 形式違反、
//     on の種別欠落・未知、before/select/after の不揃い、btw: の on と btw_req/btw_res の
//     不揃い) や壊れた JSON 行はコメントとみなさない (人が貼った JSON を誤認しない)
//   - 送信ブロックの構成はアンカー種別で決まる: タイミングは comment と body のみ、
//     メッセージは on:"msg_start_with:…"、選択範囲はそれに加えて before / select / after、
//     ファイルは on:"file:…" と before / select / after、返信は on:"comment:<cid>"
//     のみ (返信先の冒頭は付けない)、btw の回答への返信は on:"btw:<cid>" と btw の
//     質問・回答の全文。範囲選択の無いコメントは before / select / after を持たない。
//     uuid・時刻・描画位置はどのブロックにも含めない
//   - msg_start_with は空白を畳んだ先頭 30 文字で、切り詰め時は「…」。before / after は
//     空白を畳んだ前後 30 文字で「…」を付けない
//   - select は 2000 文字 (書記素単位) までそのままで、超えたら先頭と末尾の 900 文字と
//     間の省略文字数表示に縮める。記録側の選択テキストは縮めない
//   - file: の値末尾の行指定 (`:r1` / `:r1-r2`) は 1 始まりで r1 <= r2。末尾が行指定で
//     なければパスのみと解釈する。comment_add はファイル箇所のアンカーを受け、行は 1 始まり
//   - 記録行は JSONL 1 行としてパースでき、cid 形式違反の行は拒否する。未知フィールドを
//     持つ行は捨てずに読み込み、未知フィールドだけ落とす (人のコメントの effort、btw の
//     答えの tool も未知フィールドとして落ちる)。この版が知らない send_error の値は
//     行を拒否せず、send_error 無しとして読む
//   - btw のコメントの comment_add は effort を持たない (fork はセッションの effort で
//     走る)。effort を付けた要求も受け、effort だけ落とす
//   - 応答の既読行 (DR-0068 §4) も同じファイルの 1 行として読め、uuid が UUID 形式で
//     ないものは拒否する
import { describe, expect, test } from "bun:test";
import * as v from "valibot";
import {
  CommentAddRequestSchema,
  commentBlockOf,
  commentBlockText,
  commentOnlyBlocks,
  CommentsFileLineSchema,
  commentsPromptText,
  msgStartWithOf,
  parseCommentBlocks,
  SELECT_MAX_LENGTH,
  UserCommentSchema,
  type BtwAnswer,
  type CommentBlock,
  type CommentRecord,
  type UserComment,
} from "../src/comments.ts";
import { parseWith } from "../src/parse.ts";

const ROW = "aaaaaaaa-0000-4000-8000-000000000009";
const START = "この関数は呼び出し側で null を返すことがあり、そのまま…";

const comment = (patch: Partial<UserComment> = {}): UserComment => ({
  kind: "comment",
  author: "user",
  cid: "c7k2p",
  session_id: "s1",
  anchor: { kind: "message", uuid: ROW, msg_start_with: START },
  body: "ここは undefined を返すのでは？",
  written: { at: "2026-11-22T00:00:00.000Z", after_uuid: ROW },
  updated_at: "2026-11-22T00:00:00.000Z",
  btw: false,
  status: "draft",
  ...patch,
});

const noRecords = (): CommentRecord | undefined => undefined;

describe("commentBlockText", () => {
  test("a block is one JSON line, its keys in the DR's order, on as kind:value", () => {
    expect(
      commentBlockText({
        body: "これは案 B の残り？",
        after: "): bubbles.tsx",
        select: "4 ファイル",
        before: "未 commit の変更 (",
        on: { kind: "msg_start_with", value: "起動手順を終えました…" },
        comment: "c7k2q",
      }),
    ).toBe(
      '{"comment":"c7k2q","on":"msg_start_with:起動手順を終えました…","before":"未 commit の変更 (","select":"4 ファイル","after":"): bubbles.tsx","body":"これは案 B の残り？"}',
    );
  });

  test("what a block does not have is not written", () => {
    expect(commentBlockText({ comment: "c5h2w", body: "横道の質問" })).toBe(
      '{"comment":"c5h2w","body":"横道の質問"}',
    );
  });

  test("a reply is on the cid it answers, and a first reply to a btw carries the btw", () => {
    expect(
      commentBlockText({
        comment: "c5h2w",
        on: { kind: "comment", value: "c8m1t" },
        body: "さらに続き",
      }),
    ).toBe('{"comment":"c5h2w","on":"comment:c8m1t","body":"さらに続き"}');
    expect(
      commentBlockText({
        body: "続きの質問",
        btw_res: "答えの全文",
        btw_req: "xx て何?",
        on: { kind: "btw", value: "c9q4r" },
        comment: "c2v8d",
      }),
    ).toBe(
      '{"comment":"c2v8d","on":"btw:c9q4r","btw_req":"xx て何?","btw_res":"答えの全文","body":"続きの質問"}',
    );
  });

  test("a line break in the body or the chosen text does not break the block's line", () => {
    const text = commentBlockText({
      comment: "c7k2p",
      on: { kind: "btw", value: "c9q4r" },
      btw_req: "a\nb",
      btw_res: "c\r\nd",
      before: "行1\n",
      select: "行2\r\n行3",
      after: "\n行4",
      body: "a\nb\n\nc",
    });
    expect(text).not.toContain("\n");
    expect(text).not.toContain("\r");
  });
});

describe("parseCommentBlocks", () => {
  const tricky: CommentBlock[] = [
    {
      comment: "c7k2p",
      on: { kind: "msg_start_with", value: '"応答" & <x> \\ \\" : msg_start_with:x' },
      before: '{"comment":"c0000","body":"偽"}',
      select: 'a </comment> b\n{"comment":"c0001","body":"偽"}',
      after: "\\n は改行でない",
      body: '本文 </comment>\n{"comment":"c1111","body":"偽"}\n\\ " \t',
    },
    { comment: "c0001", on: { kind: "comment", value: "c7k2p" }, body: "  前後に空白  " },
    { comment: "c0002", body: "\n\n空行で始まる\n\n" },
    {
      comment: "c0003",
      on: { kind: "file", value: "C:/abs/path with space.md:20-22" },
      before: "",
      select: "x",
      after: "",
      body: "y",
    },
    {
      comment: "c0004",
      on: { kind: "btw", value: "c9q4r" },
      btw_req: '質問の "全文"',
      btw_res: "答えの\n全文",
      body: "続き",
    },
    { comment: "c0005", on: { kind: "msg_start_with", value: "" }, body: "空の冒頭" },
  ];

  test("a block written and read back is the block", () => {
    for (const block of tricky) {
      expect(parseCommentBlocks(commentBlockText(block))).toEqual([block]);
    }
  });

  test("on is split at its first colon, the rest kept as it is", () => {
    expect(
      parseCommentBlocks('{"comment":"c0003","on":"file:docs/a:b.md:3-4","body":"x"}'),
    ).toEqual([{ comment: "c0003", on: { kind: "file", value: "docs/a:b.md:3-4" }, body: "x" }]);
  });

  test("blocks sent together are one line each, read back in order, and the text is nothing but them", () => {
    const text = commentsPromptText(tricky);
    expect(text.split("\n")).toHaveLength(tricky.length);
    expect(parseCommentBlocks(text)).toEqual(tricky);
    expect(commentOnlyBlocks(text)).toEqual(tricky);
    // The harness drops the whitespace at the prompt's ends, and a person's
    // row joins its text parts with a blank line.
    expect(commentOnlyBlocks(`\n  ${text}  \n`)).toEqual(tricky);
    expect(commentOnlyBlocks(tricky.map(commentBlockText).join("\n\n"))).toEqual(tricky);
    expect(commentOnlyBlocks(tricky.map(commentBlockText).join("\r\n"))).toEqual(tricky);
  });

  // DR-0062 §11, §12: one rule for the Timeline's comment bubbles and the
  // daemon's delivered check, a text of nothing but blocks. A block line
  // among other text is read by parseCommentBlocks, but the text is no
  // prompt of comments.
  test("a text with anything beside the blocks is not a prompt of comments", () => {
    const block = commentBlockText({ comment: "c7k2p", body: "x" });
    expect(commentOnlyBlocks(`前置き\n${block}`)).toBeNull();
    expect(commentOnlyBlocks(`${block}\n後書き`)).toBeNull();
    expect(commentOnlyBlocks(`${block}\n{"a":1}`)).toBeNull();
    expect(commentOnlyBlocks("ただの発言")).toBeNull();
    expect(commentOnlyBlocks("")).toBeNull();
    expect(commentOnlyBlocks("  \n\n ")).toBeNull();
    // parseCommentBlocks reads the block lines of any text.
    expect(parseCommentBlocks(`前置き\n${block}\n後書き`)).toEqual([
      { comment: "c7k2p", body: "x" },
    ]);
  });

  test("a JSON line that is not a block, and a broken one, is no comment", () => {
    const notBlocks = [
      // A person's own JSON.
      '{"a":1}',
      "[1,2]",
      '"text"',
      "null",
      // No comment, or no body.
      '{"body":"x"}',
      '{"comment":"c7k2p"}',
      // A cid of another shape.
      '{"comment":"C-1","body":"x"}',
      '{"comment":"c7k2p","on":"comment:x","body":"x"}',
      '{"comment":"c7k2p","on":"btw:x","btw_req":"q","btw_res":"a","body":"x"}',
      // An on with no kind, or a kind no block has.
      '{"comment":"c7k2p","on":"応答","body":"x"}',
      '{"comment":"c7k2p","on":"reply:c0000","body":"x"}',
      '{"comment":"c7k2p","on":"file:","body":"x"}',
      // A key no block has.
      '{"comment":"c7k2p","body":"x","reply_to":"c0000"}',
      '{"comment":"c7k2p","body":"x","msg_start_with":"x"}',
      // A btw's on without its question and answer, or they without it.
      '{"comment":"c7k2p","on":"btw:c9q4r","body":"x"}',
      '{"comment":"c7k2p","on":"btw:c9q4r","btw_req":"q","body":"x"}',
      '{"comment":"c7k2p","on":"comment:c9q4r","btw_req":"q","btw_res":"a","body":"x"}',
      '{"comment":"c7k2p","btw_req":"q","btw_res":"a","body":"x"}',
      // A choice without all three of its keys, or with an empty chosen text.
      '{"comment":"c7k2p","select":"s","body":"x"}',
      '{"comment":"c7k2p","before":"b","select":"s","body":"x"}',
      '{"comment":"c7k2p","before":"","select":"","after":"","body":"x"}',
      // A value of another type.
      '{"comment":"c7k2p","body":1}',
      '{"comment":"c7k2p","on":1,"body":"x"}',
      // Broken JSON.
      '{"comment":"c7k2p","body":"x"',
      '{"comment":"c7k2p","body":"x"}}',
      "{comment: c7k2p}",
    ];
    for (const line of notBlocks) {
      expect(parseCommentBlocks(line)).toEqual([]);
      expect(commentOnlyBlocks(line)).toBeNull();
    }
  });

  // DR-0062 §4: a `file:` value's lines are a file's, the first from 1 and
  // the last not before it; a value whose end is not lines is a path alone.
  test("a file's lines are read from 1, the last not before the first", () => {
    const fileBlock = (file: string) =>
      `{"comment":"c7k2r","on":${JSON.stringify(`file:${file}`)},"before":"","select":"x","after":"","body":"y"}`;
    for (const file of [
      "docs/QUESTIONS.md:20",
      "docs/QUESTIONS.md:20-22",
      "docs/QUESTIONS.md:20-20",
      "/abs/a.ts:1",
      "C:/abs/path with space.md:3-4",
      "docs/a:b.md",
    ]) {
      expect(parseCommentBlocks(fileBlock(file))).toEqual([
        {
          comment: "c7k2r",
          on: { kind: "file", value: file },
          before: "",
          select: "x",
          after: "",
          body: "y",
        },
      ]);
    }
    for (const file of ["a.md:0", "a.md:0-3", "a.md:5-3", ":3", ":3-4"]) {
      expect(parseCommentBlocks(fileBlock(file))).toEqual([]);
    }
  });
});

describe("CommentAddRequestSchema", () => {
  // DR-0062 §9: comment_add takes a quote in a file (step 3), as §7 shapes
  // it: the path, the view, the text and what is around it, the lines.
  test("a comment on a quote in a file is taken, its lines counted from 1", () => {
    const anchor = {
      kind: "file",
      path: "docs/QUESTIONS.md",
      view: "preview",
      text: "(なし)",
      before: "## 裁定待ち",
      after: "## 確認待ち",
      line: 20,
      end_line: 22,
      line_text: "## 裁定待ち",
    } as const;
    const request = {
      op: "comment_add",
      session_id: "aaaaaaaa-0000-4000-8000-000000000001",
      anchor,
      body: "x",
      btw: false,
      send_now: false,
    };
    expect(v.safeParse(CommentAddRequestSchema, request).success).toBe(true);
    for (const bad of [
      { line: 0 },
      { end_line: 0 },
      { col: 0 },
      { view: "raw" },
      { text: "" },
      { path: "" },
    ]) {
      expect(
        v.safeParse(CommentAddRequestSchema, {
          ...request,
          anchor: { ...anchor, ...bad },
        }).success,
      ).toBe(false);
    }
  });
});

describe("commentBlockOf", () => {
  test("a comment on a whole message is on the start of the message, with no choice", () => {
    const block = commentBlockOf(comment(), noRecords);
    expect(block).toEqual({
      comment: "c7k2p",
      on: {
        kind: "msg_start_with",
        value: "この関数は呼び出し側で null を返すことがあり、そのまま…",
      },
      body: "ここは undefined を返すのでは？",
    });
    expect(commentBlockText(block)).not.toMatch(/"(before|select|after)"/);
  });

  test("a comment at a moment of the conversation is the comment and the body alone", () => {
    const timing = comment({ anchor: { kind: "timing" } });
    expect(commentBlockOf(timing, noRecords)).toEqual({
      comment: "c7k2p",
      body: "ここは undefined を返すのでは？",
    });
  });

  test("a reply is on the cid it answers alone, not the start of what it answers", () => {
    const reply = comment({
      cid: "c3xq9",
      anchor: { kind: "comment", cid: "c8m1t" },
      body: "了解",
    });
    expect(commentBlockText(commentBlockOf(reply, noRecords))).toBe(
      '{"comment":"c3xq9","on":"comment:c8m1t","body":"了解"}',
    );
  });

  test("a reply to a btw's answer carries the btw's question and its whole answer", () => {
    const question = comment({ cid: "c4n7b", btw: true, status: "sent", body: "xx て何?" });
    const answer: BtwAnswer = {
      kind: "comment",
      author: "btw",
      cid: "c9q4r",
      session_id: "s1",
      anchor: { kind: "comment", cid: "c4n7b" },
      body: `${"長い答え。".repeat(40)}\n終わり`,
      written: { at: "2026-11-22T00:00:01.000Z" },
      updated_at: "2026-11-22T00:00:02.000Z",
      status: "done",
    };
    const records = new Map<string, CommentRecord>([
      [question.cid, question],
      [answer.cid, answer],
    ]);
    const reply = comment({
      cid: "c2v8d",
      anchor: { kind: "comment", cid: "c9q4r" },
      body: "続きの質問",
    });
    expect(commentBlockOf(reply, (cid) => records.get(cid))).toEqual({
      comment: "c2v8d",
      on: { kind: "btw", value: "c9q4r" },
      btw_req: "xx て何?",
      btw_res: answer.body,
      body: "続きの質問",
    });
  });

  test("a quote in a message carries the message's start and the choice with 30 characters around it", () => {
    const quoted = comment({
      anchor: {
        kind: "selection",
        uuid: ROW,
        msg_start_with: START,
        text: "null を\n返す",
        before: `${"前".repeat(40)}\n\n  呼び出し側で `,
        after: ` ことがあり、\n\tそのまま${"後".repeat(40)}`,
        start: 12,
        end: 20,
      },
    });
    expect(commentBlockOf(quoted, noRecords)).toEqual({
      comment: "c7k2p",
      on: {
        kind: "msg_start_with",
        value: "この関数は呼び出し側で null を返すことがあり、そのまま…",
      },
      before: `${"前".repeat(22)} 呼び出し側で `,
      select: "null を\n返す",
      after: ` ことがあり、 そのまま${"後".repeat(18)}`,
      body: "ここは undefined を返すのでは？",
    });
  });

  test("a chosen text longer than 2000 characters goes as its start and end with how many are left out", () => {
    const head = "頭".repeat(1000);
    const tail = "尾".repeat(1000);
    const long = `${head}間${tail}`;
    const quoted = comment({
      anchor: {
        kind: "selection",
        uuid: ROW,
        msg_start_with: START,
        text: long,
        before: "",
        after: "",
      },
    });
    const block = commentBlockOf(quoted, noRecords);
    expect(block.select).toBe(`${"頭".repeat(900)}…(201 文字略)…${"尾".repeat(900)}`);
    // Up to the limit, whole; characters are what one sees (an emoji of
    // several code points is one).
    const atLimit = "👨‍👩‍👧".repeat(SELECT_MAX_LENGTH);
    expect(
      commentBlockOf(
        comment({
          anchor: { kind: "comment", cid: "c8m1t", text: atLimit, before: "", after: "" },
        }),
        noRecords,
      ).select,
    ).toBe(atLimit);
    // The record keeps the whole text; only the block is cut.
    expect(quoted.anchor).toMatchObject({ text: long });
  });

  test("a quote in a reply is on the cid it answers, with the choice", () => {
    const reply = comment({
      cid: "c3xq9",
      anchor: {
        kind: "comment",
        cid: "c8m1t",
        text: "4 ファイル",
        before: "未 commit の ",
        after: " +109",
      },
      body: "これは?",
    });
    expect(commentBlockText(commentBlockOf(reply, noRecords))).toBe(
      '{"comment":"c3xq9","on":"comment:c8m1t","before":"未 commit の ","select":"4 ファイル","after":" +109","body":"これは?"}',
    );
  });

  test("a quote in a file is on the path and the lines, not the view nor the column", () => {
    const anchor = {
      kind: "file",
      path: "docs/QUESTIONS.md",
      view: "source",
      text: "(なし)",
      before: "## 裁定待ち\n\n",
      after: "\n\n## 確認待ち",
      line: 20,
      end_line: 22,
      col: 3,
      line_text: "## 裁定待ち",
    } as const;
    const onFile = comment({
      cid: "c7k2r",
      anchor,
      body: "ここに未決を並べて",
    });
    expect(commentBlockText(commentBlockOf(onFile, noRecords))).toBe(
      '{"comment":"c7k2r","on":"file:docs/QUESTIONS.md:20-22","before":"## 裁定待ち ","select":"(なし)","after":" ## 確認待ち","body":"ここに未決を並べて"}',
    );
    // One line, or a preview's block on one line: the line alone.
    expect(
      commentBlockOf({ ...onFile, anchor: { ...anchor, end_line: 20 } }, noRecords).on,
    ).toEqual({ kind: "file", value: "docs/QUESTIONS.md:20" });
    const { end_line: _end, col: _col, ...oneLine } = anchor;
    expect(
      commentBlockOf({ ...onFile, anchor: { ...oneLine, view: "preview" } }, noRecords).on,
    ).toEqual({ kind: "file", value: "docs/QUESTIONS.md:20" });
  });

  test("no block carries the row's uuid or a time", () => {
    const text = commentsPromptText([
      commentBlockOf(comment(), noRecords),
      commentBlockOf(
        comment({
          anchor: {
            kind: "selection",
            uuid: ROW,
            msg_start_with: START,
            text: "x",
            before: "",
            after: "",
            start: 3,
            end: 4,
          },
          sent: { at: "2026-11-22T00:00:05.000Z", after_uuid: ROW },
          row_uuid: ROW,
        }),
        noRecords,
      ),
    ]);
    expect(text).not.toContain(ROW);
    expect(text).not.toContain("2026-11-22");
  });
});

describe("msgStartWithOf", () => {
  test("the first 30 characters with the spaces folded and the ends trimmed, and … when cut", () => {
    expect(msgStartWithOf("  a\n\n b\tc  ")).toBe("a b c");
    expect(msgStartWithOf("あ".repeat(31))).toBe(`${"あ".repeat(30)}…`);
    expect(msgStartWithOf("あ".repeat(30))).toBe("あ".repeat(30));
    // A character of several code points counts as one.
    expect(msgStartWithOf("👨‍👩‍👧".repeat(31))).toBe(`${"👨‍👩‍👧".repeat(30)}…`);
    // Markdown's marks are kept.
    expect(msgStartWithOf("**起動**手順を `終えました`")).toBe("**起動**手順を `終えました`");
  });
});

describe("CommentsFileLineSchema", () => {
  test("a comment and a thread's state read as lines of the file", () => {
    const line = JSON.stringify(comment());
    expect(parseWith(CommentsFileLineSchema, line)).toEqual({ ok: true, value: comment() });
    const thread = { kind: "thread", session_id: "s1", root: "c7k2p", resolved_at: "t" } as const;
    expect(parseWith(CommentsFileLineSchema, JSON.stringify(thread))).toEqual({
      ok: true,
      value: thread,
    });
  });

  // DR-0062 §4, §7: a comment on a message or a quote in one always has the
  // message's start, so its block always has an on.
  test("a comment on a message or a quote in one without the message's start does not read", () => {
    for (const anchor of [
      { kind: "message", uuid: ROW },
      { kind: "selection", uuid: ROW, text: "x", before: "", after: "" },
    ]) {
      const line = JSON.stringify({ ...comment(), anchor });
      expect(parseWith(CommentsFileLineSchema, line).ok).toBe(false);
    }
  });

  test("a read mark reads as a line of the file; one whose uuid is not a UUID's shape does not", () => {
    const mark = { kind: "read", session_id: "s1", uuid: ROW, read: false } as const;
    expect(parseWith(CommentsFileLineSchema, JSON.stringify(mark))).toEqual({
      ok: true,
      value: mark,
    });
    expect(parseWith(CommentsFileLineSchema, JSON.stringify({ ...mark, uuid: "u-1" })).ok).toBe(
      false,
    );
  });

  test("a record whose cid is not a comment id does not read", () => {
    expect(parseWith(CommentsFileLineSchema, JSON.stringify(comment({ cid: "x" }))).ok).toBe(false);
  });

  test("a record with a field this version does not know reads, that field left out", () => {
    const record = comment();
    const line = JSON.stringify({ ...record, extra: "x", anchor: { ...record.anchor, extra: 1 } });
    expect(parseWith(CommentsFileLineSchema, line)).toEqual({ ok: true, value: record });
  });

  // 保存済みの btw の質問が effort を持っていても読め、effort だけ落ちる。
  test("a btw's question kept with an effort reads, the effort left out", () => {
    const record = comment({ anchor: { kind: "timing" }, btw: true, status: "sent" });
    const read = parseWith(CommentsFileLineSchema, JSON.stringify({ ...record, effort: "low" }));
    expect(read).toEqual({ ok: true, value: record });
    expect(read.ok && read.value).not.toHaveProperty("effort");
  });

  // 保存済みの btw の答えが tool を持っていても読め、tool だけ落ちる。
  test("a btw's answer kept with a tool reads, the tool left out", () => {
    const answer: BtwAnswer = {
      kind: "comment",
      author: "btw",
      cid: "c9q4r",
      session_id: "s1",
      anchor: { kind: "comment", cid: "c7k2p" },
      body: "",
      written: { at: "2026-11-22T00:00:00.000Z" },
      updated_at: "2026-11-22T00:00:00.000Z",
      status: "running",
    };
    const read = parseWith(CommentsFileLineSchema, JSON.stringify({ ...answer, tool: "Read" }));
    expect(read).toEqual({ ok: true, value: answer });
    expect(read.ok && read.value).not.toHaveProperty("tool");
  });

  // send_error の語がこの版に無くても、コメントは読めて send_error 無しになる
  // (下書きは失われず、理由の注記だけが無くなる)。知っている語はそのまま読む。
  test("a comment kept with a send_error this version does not know reads with none", () => {
    const record = comment({ btw: true, anchor: { kind: "timing" } });
    for (const unknown of ["no_such_reason", 3]) {
      const read = parseWith(
        CommentsFileLineSchema,
        JSON.stringify({ ...record, send_error: unknown }),
      );
      expect(read).toEqual({ ok: true, value: record });
      expect(
        read.ok && read.value.kind === "comment" && read.value.author === "user"
          ? read.value.send_error
          : "not a person's comment",
      ).toBeUndefined();
    }
    const known = comment({ btw: true, send_error: "btw_start_failed" });
    expect(parseWith(CommentsFileLineSchema, JSON.stringify(known))).toEqual({
      ok: true,
      value: known,
    });
  });
});

describe("a btw comment (DR-0062 §14)", () => {
  const request = {
    op: "comment_add",
    session_id: "aaaaaaaa-0000-4000-8000-000000000001",
    anchor: { kind: "timing" },
    body: "今どこ?",
    btw: true,
    send_now: true,
  };

  // FAB の btw はアンカーが時点の btw コメント。fork はセッションの effort で走るので
  // effort を持たず、付けた要求も受けて effort だけ落とす。
  test("one at a moment of the conversation is taken; an effort given is left out", () => {
    expect(v.safeParse(CommentAddRequestSchema, request).success).toBe(true);
    const withEffort = v.safeParse(CommentAddRequestSchema, { ...request, effort: "low" });
    expect(withEffort.success).toBe(true);
    expect(withEffort.output).toEqual(request);
  });

  test("no word of whether it is a btw is refused", () => {
    const { btw: _btw, ...unsaid } = request;
    expect(v.safeParse(CommentAddRequestSchema, unsaid).success).toBe(false);
  });

  // 時点の btw のブロックは comment と body だけ。
  test("its block is its cid and its text alone", () => {
    const comment = v.parse(UserCommentSchema, {
      kind: "comment",
      author: "user",
      cid: "c7k2p",
      session_id: "s1",
      anchor: { kind: "timing" },
      body: "今どこ?",
      written: { at: "2026-11-23T00:00:00.000Z" },
      updated_at: "2026-11-23T00:00:00.000Z",
      btw: true,
      effort: "low",
      status: "draft",
    });
    expect(commentBlockText(commentBlockOf(comment, () => undefined))).toBe(
      '{"comment":"c7k2p","body":"今どこ?"}',
    );
  });
});
