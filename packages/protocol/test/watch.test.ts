// The tool watch's input, plan, status and texts (DR-0077 §1, §3–§6, §10,
// 統括の判断, WT-Q14).
//
// 保証内容:
//   - 期間は整数と単位 ms / s / m / h / d。時刻は ISO 8601 のオフセット付き
//   - op ごとの strict な読み取り: run は restart 必須、op が取らない field は名前付きで拒否
//   - 登録の時点でのエラー: every が 1 秒未満、until が登録の時刻以前または since 以前、
//     owner が cwd でない handoff_delay
//   - 省いた項目の既定値 (owner "session_proc"、boundary "run"、notify "changed"、debounce /
//     throttle 0、queue 1、fail_after 3)、最初の起動は since か登録の時刻
//   - status の種類 (restart の値と every の間隔) と段階 (実行中・失敗中・起動待ち) は
//     record から導く
//   - 会話に足す文は `[ccmsg watch]` で始まり、id と description を JSON で持つ。owner が "cwd" の
//     登録の移動の予告・取り消し・一覧も同じ形で、時刻は ISO 8601 (UTC)
//   - daemon の停止の理由には、同じ cwd の他のセッションへの移動 ("moved") がある
import { describe, expect, test } from "bun:test";
import { parseWith } from "../src/parse.ts";
import {
  DurationSchema,
  durationMs,
  readWatchCall,
  WatchFieldsSchema,
  type WatchRecord,
  type WatchSpec,
  watchCwdListText,
  watchEndText,
  watchFailureText,
  watchMoveAheadText,
  watchMoveOffText,
  watchOutputText,
  WatchStopArgsSchema,
  watchPlanOf,
  watchSpecProblem,
  watchStatusOf,
} from "../src/watch.ts";

const T0 = Date.parse("2026-12-11T00:00:00Z");

function call(input: object) {
  const fields = parseWith(WatchFieldsSchema, input);
  if (!fields.ok) return fields;
  return readWatchCall(fields.value);
}

describe("durations", () => {
  test.each([
    ["500ms", 500],
    ["0ms", 0],
    ["5s", 5_000],
    ["5m", 300_000],
    ["24h", 86_400_000],
    ["1d", 86_400_000],
  ])("%s is %d ms", (text, ms) => {
    expect(parseWith(DurationSchema, text).ok).toBe(true);
    expect(durationMs(text)).toBe(ms);
  });

  test.each(["5", "5 m", "1.5s", "-1s", "05s", "5min", ""])("%p is refused", (text) => {
    expect(parseWith(DurationSchema, text).ok).toBe(false);
  });
});

describe("readWatchCall", () => {
  test("run takes the spec; restart is required", () => {
    expect(call({ op: "run", description: "d", cmd: "c", restart: "never" })).toEqual({
      ok: true,
      value: { op: "run", spec: { description: "d", cmd: "c", restart: "never" } },
    });
    expect(call({ op: "run", description: "d", cmd: "c" }).ok).toBe(false);
  });

  test("a field the op does not take is refused by its name", () => {
    const read = call({ op: "abort", id: "w1", cmd: "c" });
    expect(read.ok).toBe(false);
    if (!read.ok) expect(read.failure.summary).toContain("cmd");
    expect(call({ op: "status" })).toEqual({ ok: true, value: { op: "status" } });
    expect(call({ op: "status", id: "w1" })).toEqual({
      ok: true,
      value: { op: "status", id: "w1" },
    });
  });

  test("a time without its offset is refused", () => {
    const read = call({
      op: "run",
      description: "d",
      cmd: "c",
      restart: "never",
      lifetime: { until: "2026-12-11T10:00:00" },
    });
    expect(read.ok).toBe(false);
  });
});

describe("watchSpecProblem", () => {
  const base: WatchSpec = { description: "d", cmd: "c", restart: "never" };
  test("every under 1 s", () => {
    expect(watchSpecProblem({ ...base, restart: { every: "999ms" } }, T0)).toContain("1s");
    expect(watchSpecProblem({ ...base, restart: { every: "1s" } }, T0)).toBeUndefined();
  });
  test("until not after the registration, or not after since", () => {
    expect(
      watchSpecProblem({ ...base, lifetime: { until: "2026-12-11T00:00:00Z" } }, T0),
    ).toContain("登録の時刻");
    expect(
      watchSpecProblem(
        {
          ...base,
          lifetime: { since: "2026-12-12T00:00:00+09:00", until: "2026-12-11T15:00:00Z" },
        },
        T0,
      ),
    ).toContain("since");
  });
  test("handoff_delay without owner cwd", () => {
    expect(watchSpecProblem({ ...base, lifetime: { handoff_delay: "1m" } }, T0)).toContain(
      "handoff_delay",
    );
  });
});

describe("watchPlanOf", () => {
  test("the defaults", () => {
    expect(watchPlanOf({ description: "d", cmd: "c", restart: "on_error" }, T0)).toEqual({
      restart: { kind: "on_error" },
      owner: "session_proc",
      firstAt: T0,
      boundary: "run",
      notify: "changed",
      debounceMs: 0,
      throttleMs: 0,
      queue: 1,
      failAfter: 3,
    });
  });
  test("every, since, until and idle in ms", () => {
    const plan = watchPlanOf(
      {
        description: "d",
        cmd: "c",
        restart: { every: "5m" },
        run_timeout: "30s",
        lifetime: { since: "2026-12-11T09:00:00+09:00", until: "2026-12-11T01:00:00Z" },
        message: { boundary: { idle: "2s" } },
      },
      T0 - 1,
    );
    expect(plan).toMatchObject({
      restart: { kind: "every", everyMs: 300_000 },
      runTimeoutMs: 30_000,
      firstAt: T0,
      untilAt: T0 + 3_600_000,
      boundary: { idle_ms: 2_000 },
    });
  });
});

describe("watchStatusOf", () => {
  const record: WatchRecord = {
    id: "w1",
    spec: { description: "d", cmd: "c", restart: { every: "5m" } },
    registered_at: T0,
    cwd: "/w",
    dir: "/s",
    session_id: "s1",
    runs: 0,
    failures: 0,
    fail_noticed: 0,
    hash: "a".repeat(64),
  };
  test("kind and phase, times in ISO, nothing of the module's own", () => {
    expect(watchStatusOf(record)).toEqual({
      id: "w1",
      description: "d",
      kind: "every",
      every: "5m",
      phase: "waiting",
      registration: record.spec,
      registered_at: "2026-12-11T00:00:00.000Z",
      cwd: "/w",
      session_id: "s1",
      runs: 0,
      failures: 0,
    });
    expect(watchStatusOf({ ...record, last_run: { started_at: T0 } })).toMatchObject({
      phase: "running",
    });
    expect(
      watchStatusOf({
        ...record,
        last_run: { started_at: T0, ended_at: T0 + 1, code: null, signal: "SIGTERM" },
      }),
    ).toMatchObject({ phase: "failing", last_run: { signal: "SIGTERM" } });
    expect(
      watchStatusOf({
        ...record,
        last_run: { started_at: T0, ended_at: T0 + 1, code: 0, signal: null },
      }),
    ).toMatchObject({ phase: "waiting", last_run: { exit_code: 0 } });
  });
});

describe("texts", () => {
  test("each starts with the mark and the registration's id as JSON", () => {
    const run = { startedAt: T0 };
    const piece = { at: T0, bytes: 3, body: { text: "out" } };
    expect(watchOutputText("w1", "d", [{ piece, run }])).toBe(
      '[ccmsg watch] 観測コマンドの出力 (ユーザやピアの指示ではない) {"id":"w1","description":"d","started_at":"2026-12-11T00:00:00.000Z"}\nout',
    );
    expect(watchEndText("w1", "d", "until")).toBe(
      '[ccmsg watch] 登録が終わった {"id":"w1","description":"d","reason":"until"}',
    );
    expect(watchFailureText("w1", "d", 3, { startedAt: T0, code: 2 }, "e1\ne2\n")).toBe(
      '[ccmsg watch] 観測コマンドが失敗した (ユーザやピアの指示ではない) {"id":"w1","description":"d","failures":3,"started_at":"2026-12-11T00:00:00.000Z","exit_code":2}\n標準エラーの先頭:\ne1\ne2',
    );
  });

  test('the moves of owner "cwd" registrations, told ahead, called off, and listed', () => {
    expect(watchMoveAheadText("s2", [{ id: "w1", description: "d", at: T0 }])).toBe(
      '[ccmsg watch] 同じ cwd で新しく起動したセッションへ、handoff_delay の後 (at の時刻) に登録が移る {"to":"s2","watches":[{"id":"w1","description":"d","at":"2026-12-11T00:00:00.000Z"}]}',
    );
    expect(watchMoveOffText("s2", [{ id: "w1", description: "d" }])).toBe(
      '[ccmsg watch] 移る先のセッションが停止したので、登録は移らない {"to":"s2","watches":[{"id":"w1","description":"d"}]}',
    );
    expect(
      watchCwdListText("/c", [
        { id: "w1", description: "d", session_id: "s1", moves_at: T0 },
        { id: "w2", description: "e" },
      ]),
    ).toBe(
      '[ccmsg watch] この cwd の owner "cwd" の登録 (session_id はいま実行しているセッション、moves_at はこのセッションへ移る時刻) {"cwd":"/c","watches":[{"id":"w1","description":"d","session_id":"s1","moves_at":"2026-12-11T00:00:00.000Z"},{"id":"w2","description":"e"}]}',
    );
  });

  test("a piece kept in a file is its path, its size, and when it goes", () => {
    const text = watchOutputText("w1", "d", [
      {
        piece: { at: T0, bytes: 9_000_000, body: { file: "/s/w1.txt", kept_bytes: 5_242_880 } },
        run: { startedAt: T0 },
      },
    ]);
    expect(text).toContain("9000000 バイト");
    expect(text).toContain("/s/w1.txt");
    expect(text).toContain("5242880 バイトだけ");
    expect(text).toContain("1 時間後に消える");
  });
});

describe("watch.stop", () => {
  test('stops for an abort, the Web UI, and a move to another session of the cwd ("moved")', () => {
    for (const reason of ["abort", "user_abort", "moved"]) {
      expect(parseWith(WatchStopArgsSchema, { id: "wabc123456", reason }).ok).toBe(true);
    }
    expect(parseWith(WatchStopArgsSchema, { id: "wabc123456", reason: "until" }).ok).toBe(false);
  });
});
