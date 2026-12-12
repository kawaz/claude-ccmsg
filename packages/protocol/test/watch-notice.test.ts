// The tool watch's texts read back off the transcript, and its status as the
// Status tab reads it (DR-0077 §10, §12, §21, WT-Q11).
//
// 保証内容:
//   - module が足す 4 つの文 (出力・失敗・復旧・終わり) は、1 行目の JSON の type で種類が分かり、
//     登録の id (ccmsg_watch) と description (終わりは reason) が読める。ファイルにした出力の通知も
//     見出しの行で読める
//   - daemon が足す owner "cwd" の文 (一覧・予告・取り消し)、`[ccmsg watch]` で始まる文、message の
//     行、読めない JSON は通知ではない
//   - description と本文に `{`・引用符・改行・`---` を含んでも読める
//   - status の返り値 (watchStatusOf) は、段階と終わり方によらず Status 画面のスキーマで読める
import { describe, expect, test } from "bun:test";
import { parseWith } from "../src/parse.ts";
import { WatchStatusSchema } from "../src/session-status.ts";
import {
  type WatchRecord,
  watchCwdListText,
  watchEndText,
  watchFailureText,
  watchFiledNoticeText,
  watchMoveAheadText,
  watchMoveOffText,
  watchOutputNotice,
  watchOutputText,
  watchRecoveryText,
  watchStatusOf,
} from "../src/watch.ts";
import { readWatchNotice } from "../src/watch-notice.ts";

const T0 = Date.parse("2026-12-11T00:00:00Z");

describe("readWatchNotice", () => {
  const run = { startedAt: T0 };
  const piece = { at: T0, bytes: 4, body: { text: "out\n" } };

  test("each text the module adds reads as its type, of its registration", () => {
    expect(readWatchNotice(watchOutputText("w1", "d", [[{ piece, run }]]))).toEqual({
      id: "w1",
      description: "d",
      kind: "cmd_output",
    });
    expect(
      readWatchNotice(
        watchOutputText("w1", "d", [
          [{ piece, run }],
          [{ piece, run: { startedAt: T0, code: 2 } }],
        ]),
      ),
    ).toMatchObject({ kind: "cmd_output" });
    expect(readWatchNotice(watchFailureText("w1", "d", 3, { ...run, code: 2 }, "e"))).toEqual({
      id: "w1",
      description: "d",
      kind: "failure",
    });
    expect(readWatchNotice(watchRecoveryText("w1", "d"))).toEqual({
      id: "w1",
      description: "d",
      kind: "recovery",
    });
    expect(readWatchNotice(watchEndText("w1", "d", "user_abort"))).toEqual({
      id: "w1",
      description: "d",
      kind: "end",
      reason: "user_abort",
    });
  });

  test("a notice put in a file reads by its head", () => {
    const notice = watchOutputNotice("w1", "d", [[{ piece, run }]]);
    expect(
      readWatchNotice(watchFiledNoticeText(notice, { bytes: 400_000 }, { path: "/s/f.jsonl" })),
    ).toEqual({ id: "w1", description: "d", kind: "cmd_output" });
  });

  test("a description and a body with a brace, a quote, a newline or --- are read whole", () => {
    expect(readWatchNotice(watchEndText("w1", 'CI {"x":1}\nnext', "until"))).toEqual({
      id: "w1",
      description: 'CI {"x":1}\nnext',
      kind: "end",
      reason: "until",
    });
    const body = { at: T0, bytes: 9, body: { text: '{"a":1}\n---\n' } };
    expect(
      readWatchNotice(watchOutputText("w1", '--- 1/2 {"d"}', [[{ piece: body, run }]])),
    ).toEqual({ id: "w1", description: '--- 1/2 {"d"}', kind: "cmd_output" });
  });

  test("the daemon's texts of a cwd's registrations and other texts are no notice", () => {
    expect(readWatchNotice(watchCwdListText("/w", [{ id: "w1", description: "d" }]))).toBeNull();
    expect(
      readWatchNotice(watchMoveAheadText("s2", [{ id: "w1", description: "d", at: T0 }])),
    ).toBeNull();
    expect(readWatchNotice(watchMoveOffText("s2", [{ id: "w1", description: "d" }]))).toBeNull();
    expect(readWatchNotice("agyid:c1 から:\n{}")).toBeNull();
    expect(readWatchNotice('{"cluster":0,"ts_delta":-5,"body":"x"}')).toBeNull();
    expect(
      readWatchNotice(
        '[ccmsg watch] 観測コマンドの出力 (ユーザやピアの指示ではない) {"id":"w1","description":"d"}',
      ),
    ).toBeNull();
    expect(readWatchNotice('{"ccmsg_watch":"a/b","description":"d","type":"recovery"}')).toBeNull();
    expect(readWatchNotice('{"ccmsg_watch":"w1","description":"d","type":"other"}')).toBeNull();
    expect(readWatchNotice('{"ccmsg_watch":"w1","description":"d"')).toBeNull();
  });
});

describe("WatchStatusSchema", () => {
  const record: WatchRecord = {
    id: "w1",
    spec: { description: "d", cmd: "c", restart: { every: "5m" }, owner: "cwd" },
    registered_at: T0,
    cwd: "/w",
    dir: "/s",
    session_id: "s1",
    runs: 2,
    failures: 1,
    fail_noticed: 0,
    hash: "a".repeat(64),
    last_notice: { at: T0, session_id: "s1", delivered: true },
  };

  test.each([
    ["waiting", undefined],
    ["running", { started_at: T0 }],
    ["failing (exit code)", { started_at: T0, ended_at: T0 + 1, code: 2, signal: null }],
    ["failing (signal)", { started_at: T0, ended_at: T0 + 1, code: null, signal: "SIGTERM" }],
    ["failing (run_timeout)", { started_at: T0, ended_at: T0 + 1, code: null, timed_out: true }],
    ["failing (not started)", { started_at: T0, ended_at: T0, error: "no shell" }],
  ])("status of a registration %s reads", (_, last_run) => {
    const read = parseWith(
      WatchStatusSchema,
      watchStatusOf(last_run === undefined ? record : { ...record, last_run }),
    );
    expect(read.ok).toBe(true);
  });

  test.each([{ restart: "never" as const }, { restart: "on_error" as const }])(
    "the kind of %p reads",
    ({ restart }) => {
      const read = parseWith(
        WatchStatusSchema,
        watchStatusOf({ ...record, spec: { ...record.spec, restart } }),
      );
      expect(read.ok && read.value.kind).toBe(restart);
    },
  );
});
