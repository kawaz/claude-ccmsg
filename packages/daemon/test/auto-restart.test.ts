// The daemon's own restart of the sessions left idle on an older version
// (DR-0079), judged and patrolled apart from the daemon: the versions (§7),
// the idle time (§8), the exclusions (§9), the patrol's clock, choice and
// records (§6, §11, A6). The clock is the test's: nothing here sleeps.
//
// 何を保証するか (各 test の doc comment 参照):
//   - 版は module・Claude Code のどちらかが入っている版より古い時に古い。読めない軸は古くない
//   - 本体の turn が 6 時間以上 idle のセッションだけが対象。facts の無いもの・turn 中のものは対象外
//   - 除外: interactive 以外・2 つのプロセス・background の shell・turn を実行中の agent
//     (subagent・teammate)・watch・別のログイン・今のプロセスが始めた background の task・
//     生きている Cron。turn を実行していない teammate では外さない (A14)
//   - 見回りは起動から 60 分後に始まり、60 分ごと。1 回に 1 つ、止まっている時間の長い順
//   - 選んだセッションは直前に読み直し、外れていればその回は再起動しない
//   - 自動の再起動の後も古い軸は、入っている版が変わるまで対象にしない (A6)
//   - 記録: daemon.log の auto_restart: の行と、最後の自動の再起動 (時刻・理由・版・失敗)
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { JsonObject, JsonValue } from "@ccmsg/protocol";
import {
  assistantContentRow,
  line,
  systemRow,
  toolResultBlock,
  toolUseBlock,
  userContentRow,
} from "../../protocol/test/transcript-rows.ts";
import {
  AUTO_RESTART_IDLE_MS,
  AUTO_RESTART_PATROL_MS,
  AutoRestartPatrol,
  CronSchedules,
  claudeVersionOfOutput,
  foldHoldsWork,
  judgeSession,
  readInstalledModuleVersion,
  readVersion,
  transcriptHoldsWork,
  type AutoRestartPatrolDeps,
  type PatrolSession,
  type StartedAutoRestart,
} from "../src/auto-restart.ts";
import { createSessionStatusState } from "../src/session-status.ts";
import { perTestTmpDir } from "../../testkit/src/tmp.ts";

const tmp = perTestTmpDir();

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
/** The test's "now", epoch ms. */
const NOW = Date.parse("2026-12-11T12:00:00.000Z");
const SID_A = "aaaaaaaa-0000-4000-8000-00000000000a";
const SID_B = "bbbbbbbb-0000-4000-8000-00000000000b";
const SID_C = "cccccccc-0000-4000-8000-00000000000c";

/** A session the patrol may restart unless a test says otherwise: idle 7
 * hours, its module and Claude Code older than INSTALLED. */
function session(fields: Partial<PatrolSession> = {}): PatrolSession {
  return {
    sid: SID_A,
    pid: 4242,
    kind: "interactive",
    startedAt: NOW - 2 * DAY,
    status: "idle",
    configDir: "/config/a",
    claudeVersion: "2.1.334",
    moduleVersion: "0.516.0",
    turn: { state: "idle", since: NOW - 7 * HOUR },
    subagents: 0,
    processes: 1,
    watches: false,
    otherLogin: false,
    ...fields,
  };
}

const INSTALLED = { module: "0.518.0", claude: "2.1.345" };

describe("versions (DR-0079 §7)", () => {
  // 何を保証するか: 版は x.y.z (接尾辞可) のみを読み、それ以外は読めない
  test("a version reads as x.y.z, with or without a suffix; anything else does not", () => {
    expect(readVersion("0.518.0")).toBe("0.518.0");
    expect(readVersion("2.1.345-beta.1")).toBe("2.1.345-beta.1");
    expect(readVersion("2.1")).toBeUndefined();
    expect(readVersion("latest")).toBeUndefined();
    expect(readVersion(undefined)).toBeUndefined();
  });

  // 何を保証するか: claude --version の出力の先頭の語を版として読む (A5)
  test("claude --version is read for the version it starts with", () => {
    expect(claudeVersionOfOutput("2.1.345 (Claude Code)\n")).toBe("2.1.345");
    expect(claudeVersionOfOutput("command not found")).toBeUndefined();
    expect(claudeVersionOfOutput("")).toBeUndefined();
  });

  // 何を保証するか: 入っている module の版は config dir の installed_plugins.json の
  // ccmsg の plugin の user scope の version。読めない・無い時は undefined (A3)
  test("the installed module is the user scope's version in installed_plugins.json", async () => {
    const dir = tmp("ccmsg-auto-restart-");
    const write = (record: JsonValue | string): void => {
      fs.mkdirSync(path.join(dir, "plugins"), { recursive: true });
      fs.writeFileSync(
        path.join(dir, "plugins", "installed_plugins.json"),
        typeof record === "string" ? record : JSON.stringify(record),
      );
    };
    expect(await readInstalledModuleVersion(dir)).toBeUndefined();
    write({
      version: 2,
      plugins: {
        "other@other": [{ scope: "user", version: "9.9.9" }],
        "ccmsg-v1@ccmsg-v1": [
          { scope: "project", version: "0.600.0" },
          { scope: "user", version: "0.518.0", installPath: "/cache/0.518.0" },
        ],
      },
    });
    expect(await readInstalledModuleVersion(dir)).toBe("0.518.0");
    write({ plugins: { "ccmsg-v1@ccmsg-v1": [{ scope: "project", version: "0.600.0" }] } });
    expect(await readInstalledModuleVersion(dir)).toBeUndefined();
    write("{ not json");
    expect(await readInstalledModuleVersion(dir)).toBeUndefined();
    write({ plugins: { "ccmsg-v1@ccmsg-v1": [{ scope: "user", version: "next" }] } });
    expect(await readInstalledModuleVersion(dir)).toBeUndefined();
  });

  // 何を保証するか: module か Claude Code のどちらかが古ければ対象で、理由はその軸。
  // 同じ版・新しい版は古くない
  test("either axis older makes the session stale, and names the reason", () => {
    expect(judgeSession(session(), INSTALLED, undefined, NOW)).toMatchObject({
      reason: "both",
      module: { from: "0.516.0", to: "0.518.0" },
      claude: { from: "2.1.334", to: "2.1.345" },
    });
    expect(
      judgeSession(session({ claudeVersion: "2.1.345" }), INSTALLED, undefined, NOW),
    ).toMatchObject({ reason: "module" });
    expect(
      judgeSession(session({ moduleVersion: "0.518.0" }), INSTALLED, undefined, NOW),
    ).toMatchObject({ reason: "claude" });
    expect(
      judgeSession(
        session({ moduleVersion: "0.519.0", claudeVersion: "2.1.345" }),
        INSTALLED,
        undefined,
        NOW,
      ),
    ).toBeUndefined();
  });

  // 何を保証するか: 片方の軸が読めない時 (名乗りが版を持たない、installed_plugins.json が
  // 読めない、claude --version が読めない) は、その軸を古いとしない
  test("an axis whose either side does not read is not older", () => {
    const claudeCurrent = { claudeVersion: "2.1.345" };
    const { moduleVersion: _m, ...noModule } = session(claudeCurrent);
    expect(judgeSession(noModule, INSTALLED, undefined, NOW)).toBeUndefined();
    expect(
      judgeSession(session(claudeCurrent), { claude: "2.1.345" }, undefined, NOW),
    ).toBeUndefined();
    expect(
      judgeSession(session({ moduleVersion: "dev", ...claudeCurrent }), INSTALLED, undefined, NOW),
    ).toBeUndefined();
    expect(
      judgeSession(session({ moduleVersion: "0.518.0" }), { module: "0.518.0" }, undefined, NOW),
    ).toBeUndefined();
  });
});

describe("idle time (DR-0079 §8)", () => {
  // 何を保証するか: facts の turn が idle で since から 6 時間以上の時だけ対象 (境界は 6 時間ちょうどを含む)
  test("the main thread idle 6 hours or more, by the facts' since", () => {
    const at = (since: number) =>
      judgeSession(session({ turn: { state: "idle", since } }), INSTALLED, undefined, NOW);
    expect(at(NOW - AUTO_RESTART_IDLE_MS)).toMatchObject({ idleSince: NOW - AUTO_RESTART_IDLE_MS });
    expect(at(NOW - AUTO_RESTART_IDLE_MS + 1)).toBeUndefined();
  });

  // 何を保証するか: turn 中のセッションと、facts の無いセッションは対象にしない
  test("a session answering a turn, or with no facts, is not stale", () => {
    expect(
      judgeSession(
        session({ turn: { state: "responding", since: NOW - DAY } }),
        INSTALLED,
        undefined,
        NOW,
      ),
    ).toBeUndefined();
    const { turn: _t, ...noFacts } = session();
    expect(judgeSession(noFacts, INSTALLED, undefined, NOW)).toBeUndefined();
  });
});

describe("exclusions held by the daemon (DR-0079 §9)", () => {
  // 何を保証するか: 除外の条件ごとに、ほかが対象の条件を満たしていても外す
  test.each<[string, Partial<PatrolSession>]>([
    ["a process not interactive (A20)", { kind: "background" }],
    ["two processes of the session (A19)", { processes: 2 }],
    ["a background shell running (status shell, A9)", { status: "shell" }],
    ["a subagent or a teammate running a turn (A13, A14)", { subagents: 1 }],
    ["a registration of the tool watch", { watches: true }],
    ["another login (A18)", { otherLogin: true }],
  ])("%s holds the session out", (_name, fields) => {
    expect(judgeSession(session(), INSTALLED, undefined, NOW)).toBeDefined();
    expect(judgeSession(session(fields), INSTALLED, undefined, NOW)).toBeUndefined();
  });

  // 何を保証するか: ダイアログ待ち (status waiting) だけでは外さない (A10)
  test("a dialog waiting alone does not hold the session out", () => {
    expect(judgeSession(session({ status: "waiting" }), INSTALLED, undefined, NOW)).toBeDefined();
  });
});

const PROCESS_START = "2026-12-10T00:00:00.000Z";
const BEFORE = "2026-12-09T23:00:00.000Z";
const AFTER = "2026-12-10T01:00:00.000Z";

function toolUse(id: string, name: string, input: JsonObject, timestamp: string): string {
  return line(assistantContentRow([toolUseBlock(name, input, id)], { timestamp }));
}

function toolResult(
  id: string,
  result: JsonValue,
  timestamp: string,
  content: JsonValue = "observed result",
  extra: JsonObject = {},
): string {
  return line(
    userContentRow([toolResultBlock(content, { tool_use_id: id, ...extra })], {
      timestamp,
      toolUseResult: result,
    }),
  );
}

function monitorStart(taskId: string, at: string): string[] {
  return [
    toolUse(`mon-${taskId}`, "Monitor", { command: "tail -f run.log", description: "watch" }, at),
    toolResult(`mon-${taskId}`, { taskId, timeoutMs: 0, persistent: true }, at),
  ];
}

function teammateSpawn(name: string, at: string): string[] {
  return [
    toolUse(`spawn-${name}`, "Agent", { name, description: "d", prompt: "p" }, at),
    toolResult(
      `spawn-${name}`,
      { status: "teammate_spawned", teammate_id: `${name}@t`, agent_id: `${name}@t`, name },
      at,
    ),
  ];
}

async function holdsWork(lines: readonly string[], now = NOW): Promise<boolean> {
  const file = path.join(tmp("ccmsg-auto-restart-"), "t.jsonl");
  fs.writeFileSync(file, lines.map((row) => `${row}\n`).join(""));
  return transcriptHoldsWork(file, Date.parse(PROCESS_START), now);
}

describe("exclusions read off the transcript (DR-0079 §9)", () => {
  // 何を保証するか: 今のプロセスが始めた Monitor が running なら外し、前のプロセスが
  // 始めたもの (fold が終わりを読まず running に残ったもの) は数えない (A9)
  test("a Monitor the process started holds it out; one of the process before does not", async () => {
    expect(await holdsWork(monitorStart("b1", AFTER))).toBe(true);
    expect(await holdsWork(monitorStart("b1", BEFORE))).toBe(false);
  });

  // 何を保証するか: teammate は agent と同じ扱いで、transcript に spawn があるだけでは
  // 外さない (turn を実行中なら facts の subagents で外れる、A14)
  test("a teammate spawned by the process does not hold it out by itself", async () => {
    expect(await holdsWork(teammateSpawn("m1", AFTER))).toBe(false);
  });

  // 何を保証するか: fold の状態が終わった task は数えない。始まりの時刻が読めないものも数えない
  test("ended tasks and starts that do not read are not counted", () => {
    const startedAt = Date.parse(PROCESS_START);
    const state = createSessionStatusState();
    state.background.set("b1", {
      task_id: "b1",
      kind: "bash",
      description: "d",
      status: "completed",
      started_at: AFTER,
    });
    state.background.set("b2", {
      task_id: "b2",
      kind: "agent",
      description: "d",
      status: "running",
      started_at: "not a time",
    });
    expect(foldHoldsWork(state, startedAt)).toBe(false);
    state.background.set("b3", {
      task_id: "b3",
      kind: "agent",
      description: "d",
      status: "running",
      started_at: AFTER,
    });
    expect(foldHoldsWork(state, startedAt)).toBe(true);
  });
});

/** The rows of a CronCreate call and its result, as Claude Code writes them. */
function cronCreate(
  id: string,
  opts: { recurring: boolean; at?: string; text?: string; isError?: boolean },
): string[] {
  const at = opts.at ?? AFTER;
  const text =
    opts.text ??
    (opts.recurring
      ? `Scheduled recurring job ${id} (Every 5 minutes). Session-only (not written to disk, dies when Claude exits). Auto-expires after 3 days. Use CronDelete to cancel sooner.`
      : `Scheduled one-shot task ${id} (33 0 16 8 *). Session-only (not written to disk, dies when Claude exits). It will fire once then auto-delete.`);
  return [
    toolUse(
      `cc-${id}`,
      "CronCreate",
      { cron: "*/5 * * * *", prompt: "p", recurring: opts.recurring },
      at,
    ),
    toolResult(
      `cc-${id}`,
      opts.isError === true
        ? "Error: invalid cron"
        : { id, humanSchedule: "Every 5 minutes", recurring: opts.recurring, durable: false },
      at,
      text,
      opts.isError === true ? { is_error: true } : {},
    ),
  ];
}

function cronDelete(id: string): string[] {
  return [
    toolUse(`cd-${id}`, "CronDelete", { id }, AFTER),
    toolResult(`cd-${id}`, { id }, AFTER, `Cancelled job ${id}.`),
  ];
}

function cronFire(taskId: string): string {
  return line(
    systemRow({ subtype: "scheduled_task_fire", content: "Running scheduled task", taskId }),
  );
}

function cronsLive(lines: readonly string[], now: number): boolean {
  const crons = new CronSchedules();
  for (const row of lines) crons.take(row);
  return crons.live(now);
}

describe("Cron schedules (DR-0079 §9, A11)", () => {
  // 何を保証するか: one-shot は作成から発火の行まで生きている。前のプロセスで作ったものも
  // resume で復元されるので数える
  test("a one-shot lives from its creation to its fire row", () => {
    const created = cronCreate("424929bf", { recurring: false, at: BEFORE });
    expect(cronsLive(created, NOW)).toBe(true);
    expect(cronsLive([...created, cronFire("424929bf")], NOW)).toBe(false);
    expect(cronsLive([...created, cronFire("other")], NOW)).toBe(true);
  });

  // 何を保証するか: recurring は結果の文の Auto-expires after N days の期限まで生きている
  // (3 日と 7 日)。発火では消えない
  test("a recurring schedule lives until the expiry its result names", () => {
    const at = Date.parse(AFTER);
    const three = [...cronCreate("0a1fd349", { recurring: true }), cronFire("0a1fd349")];
    expect(cronsLive(three, at + 3 * DAY - 1)).toBe(true);
    expect(cronsLive(three, at + 3 * DAY)).toBe(false);
    const seven = cronCreate("0a1fd34a", {
      recurring: true,
      text: "Scheduled recurring job 0a1fd34a (Every hour). Auto-expires after 7 days. Use CronDelete to cancel sooner.",
    });
    expect(cronsLive(seven, at + 6 * DAY)).toBe(true);
    expect(cronsLive(seven, at + 7 * DAY)).toBe(false);
  });

  // 何を保証するか: 期限が読めない recurring は CronDelete まで生きている
  test("a recurring schedule with no expiry lives until CronDelete", () => {
    const created = cronCreate("02fefb8f", {
      recurring: true,
      text: "Scheduled recurring job 02fefb8f.",
    });
    expect(cronsLive(created, NOW + 365 * DAY)).toBe(true);
    expect(cronsLive([...created, ...cronDelete("02fefb8f")], NOW)).toBe(false);
  });

  // 何を保証するか: 失敗した CronCreate は予定を作らない
  test("a CronCreate that failed makes no schedule", () => {
    expect(cronsLive(cronCreate("x1", { recurring: false, isError: true }), NOW)).toBe(false);
  });

  // 何を保証するか: transcript の読み取りでも、生きている予定があれば外す
  test("a live schedule in the transcript holds the session out", async () => {
    expect(await holdsWork(cronCreate("424929bf", { recurring: false, at: BEFORE }))).toBe(true);
  });
});

/** A patrol on the test's clock: a timer's `fire()` runs its round, and
 * settles when the round ends. */
function patrolHarness(opts: {
  sessions: () => PatrolSession[];
  holdsWork?: (sid: string) => boolean;
  installed?: { module?: string; claude?: string };
  canStart?: () => boolean;
  restartResult?: { failure?: string };
}) {
  let now = NOW;
  const timers: { ms: number; fire: () => Promise<void>; cancelled: boolean }[] = [];
  const restarts: string[] = [];
  const recorded: string[] = [];
  const logs: string[] = [];
  let installed = opts.installed ?? INSTALLED;
  const deps: AutoRestartPatrolDeps = {
    now: () => now,
    after: (ms, fire) => {
      const timer = { ms, fire, cancelled: false };
      timers.push(timer);
      return { cancel: () => (timer.cancelled = true) };
    },
    canStart: opts.canStart ?? (() => true),
    sessions: async () => opts.sessions(),
    installedModule: async () => installed.module,
    installedClaude: async () => installed.claude,
    holdsWork: async (sid) => opts.holdsWork?.(sid) ?? false,
    restart: (sid): StartedAutoRestart => {
      restarts.push(sid);
      return { ok: true, running: Promise.resolve(opts.restartResult ?? {}) };
    },
    recorded: (sid) => recorded.push(sid),
    log: { info: (msg) => logs.push(msg), error: (msg) => logs.push(`error: ${msg}`) },
  };
  const patrol = new AutoRestartPatrol(deps);
  return {
    patrol,
    timers,
    restarts,
    recorded,
    logs,
    advance: (ms: number) => {
      now += ms;
    },
    setInstalled: (next: { module?: string; claude?: string }) => {
      installed = next;
    },
  };
}

describe("the patrol (DR-0079 §6, §11, A6)", () => {
  // 何を保証するか: 最初の見回りは start から 60 分後。見回りが終わると次を 60 分後に置く。
  // stop の後は置かない
  test("the first round is 60 minutes after start, and each next 60 minutes after", async () => {
    const h = patrolHarness({ sessions: () => [] });
    h.patrol.start();
    expect(h.timers.map((t) => t.ms)).toEqual([AUTO_RESTART_PATROL_MS]);
    await h.timers[0]?.fire();
    expect(h.timers.map((t) => t.ms)).toEqual([AUTO_RESTART_PATROL_MS, AUTO_RESTART_PATROL_MS]);
    h.patrol.stop();
    expect(h.timers[1]?.cancelled).toBe(true);
  });

  // 何を保証するか: 1 回の見回りで再起動するのは 1 つで、止まっている時間が最も長いもの
  test("a round restarts one session, the one idle the longest", async () => {
    const sessions = [
      session({ sid: SID_A, pid: 1, turn: { state: "idle", since: NOW - 7 * HOUR } }),
      session({ sid: SID_B, pid: 2, turn: { state: "idle", since: NOW - 30 * HOUR } }),
      session({ sid: SID_C, pid: 3, turn: { state: "idle", since: NOW - 9 * HOUR } }),
    ];
    const h = patrolHarness({ sessions: () => sessions });
    await h.patrol.round();
    expect(h.restarts).toEqual([SID_B]);
  });

  // 何を保証するか: transcript に作業があるものは飛ばし、次に長いものを再起動する
  test("a session whose transcript holds work is passed over for the next", async () => {
    const sessions = [
      session({ sid: SID_A, pid: 1, turn: { state: "idle", since: NOW - 7 * HOUR } }),
      session({ sid: SID_B, pid: 2, turn: { state: "idle", since: NOW - 30 * HOUR } }),
    ];
    const h = patrolHarness({ sessions: () => sessions, holdsWork: (sid) => sid === SID_B });
    await h.patrol.round();
    expect(h.restarts).toEqual([SID_A]);
  });

  // 何を保証するか: 起動できない時 (終了中・起動コマンドの設定なし・同時の起動の上限) は
  // その回は見送る
  test("a round that cannot start a restart restarts nothing", async () => {
    const h = patrolHarness({ sessions: () => [session()], canStart: () => false });
    await h.patrol.round();
    expect(h.restarts).toEqual([]);
  });

  // 何を保証するか: 選んでから再起動の直前までに turn が始まったら、その回は再起動しない
  // (次の候補にも移らない)
  test("a turn begun after the choice ends the round with no restart", async () => {
    let reads = 0;
    const h = patrolHarness({
      sessions: () => {
        reads += 1;
        return [
          session({
            sid: SID_A,
            pid: 1,
            turn:
              reads === 1
                ? { state: "idle", since: NOW - 8 * HOUR }
                : { state: "responding", since: NOW },
          }),
          session({ sid: SID_B, pid: 2, turn: { state: "idle", since: NOW - 7 * HOUR } }),
        ];
      },
    });
    await h.patrol.round();
    expect(reads).toBe(2);
    expect(h.restarts).toEqual([]);
  });

  // 何を保証するか: daemon.log の行 (理由・両方の軸の版・止まっていた時間) と、
  // 最後の自動の再起動の記録 (時刻・理由・古かった軸の版) が残り、Status へ知らせる
  test("a restart is logged and recorded, and the Status is told", async () => {
    const h = patrolHarness({
      sessions: () => [
        session({ claudeVersion: "2.1.345", turn: { state: "idle", since: NOW - 7.5 * HOUR } }),
      ],
    });
    await h.patrol.round();
    expect(h.logs).toEqual([
      `auto_restart: session_id=${SID_A} reason=module module=0.516.0->0.518.0 claude=2.1.345->2.1.345 idle_hours=7`,
    ]);
    expect(h.patrol.lastOf(SID_A)).toEqual({
      at: new Date(NOW).toISOString(),
      reason: "module",
      module: { from: "0.516.0", to: "0.518.0" },
    });
    expect(h.recorded).toEqual([SID_A]);
    expect(h.patrol.lastOf(SID_B)).toBeUndefined();
  });

  // 何を保証するか: 読めない版は daemon.log で - と書く
  test("a version that does not read is logged as -", async () => {
    const { moduleVersion: _m, ...noModule } = session();
    const h = patrolHarness({ sessions: () => [noModule], installed: { claude: "2.1.345" } });
    await h.patrol.round();
    expect(h.logs[0]).toContain("reason=claude module=-->- claude=2.1.334->2.1.345");
  });

  // 何を保証するか: resume しなかった再起動は、その理由を記録する
  test("a restart that did not resume records why", async () => {
    const h = patrolHarness({
      sessions: () => [session()],
      restartResult: { failure: "the launch command exited 2" },
    });
    await h.patrol.round();
    expect(h.patrol.lastOf(SID_A)?.failure).toBe("the launch command exited 2");
  });

  // 何を保証するか: 自動の再起動の後も同じ軸で古いままなら、その軸の入っている版が
  // 変わるまで対象にしない。別の軸が古くなれば対象になる (A6)
  test("a session still older after its restart waits for the installed version to move", async () => {
    const h = patrolHarness({ sessions: () => [session({ claudeVersion: "2.1.345" })] });
    await h.patrol.round();
    expect(h.restarts).toEqual([SID_A]);
    h.advance(7 * HOUR);
    await h.patrol.round();
    expect(h.restarts).toEqual([SID_A]);
    h.setInstalled({ module: "0.519.0", claude: "2.1.345" });
    await h.patrol.round();
    expect(h.restarts).toEqual([SID_A, SID_A]);
    h.setInstalled({ module: "0.519.0", claude: "2.1.346" });
    await h.patrol.round();
    expect(h.restarts).toEqual([SID_A, SID_A, SID_A]);
    expect(h.patrol.lastOf(SID_A)?.reason).toBe("claude");
  });

  // 何を保証するか: 起動に失敗した再起動も記録し、同じ版の間は繰り返さない
  // (長く止まっている 1 つが毎回選ばれて他を止めないため)
  test("a failed restart is not retried while the installed version stays", async () => {
    const sessions = [
      session({ sid: SID_A, pid: 1, turn: { state: "idle", since: NOW - 30 * HOUR } }),
      session({ sid: SID_B, pid: 2, turn: { state: "idle", since: NOW - 7 * HOUR } }),
    ];
    const h = patrolHarness({
      sessions: () => sessions,
      restartResult: { failure: "not_found: gone" },
    });
    await h.patrol.round();
    await h.patrol.round();
    expect(h.restarts).toEqual([SID_A, SID_B]);
  });
});
