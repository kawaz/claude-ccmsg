// macOS のログイン (`bootsessionuuid` と `asid` の組) の読み取り (DR-0074 §6〜§9)。
//
// - 自プロセスのログインは `getaudit_addr` と `sysctlbyname` で読み、
//   `/usr/bin/id -A` と `sysctl -n kern.bootsessionuuid` の値と一致する
// - Unix socket の接続相手の `asid` は `LOCAL_PEERTOKEN` で読み、接続相手が
//   自プロセスであれば自分の `asid` と一致する
// - 「現在のログイン」は `launchctl print user/<uid>` の `gui asid` の行から
//   読む。結果は既知・ログインなし・不明の 3 つで、launchctl の出力は API では
//   ないため、解釈できない出力は「ログインが変化した」ではなく「不明」とする
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  bootSessionUuid,
  LoginWatch,
  ownAsid,
  ownLogin,
  readGuiAsid,
  readLaunchctlUser,
  type CurrentLoginRead,
  type GuiAsidRead,
} from "../src/login-identity.ts";
import { peerAsid, socketPeerAsid } from "../src/peer-pid.ts";

const UID = 501;
const UUID = "F43D1F64-B0CE-4F28-B399-0D881D03E2F0";

/** `launchctl print user/501` の出力の形 (macOS 26 で観測した先頭部分)。
 * `security context` の中の `asid` は user ドメイン自身の session であり、GUI
 * のログインの値ではない。 */
function userDomain(lines: readonly string[]): string {
  return [
    "user/501 = {",
    "\ttype = user",
    "\thandle = 501",
    "\tsession = Background",
    ...lines,
    "\tsecurity context = {",
    "\t\tuid = 501",
    "\t\tasid = 100038",
    "\t}",
    "}",
    "",
  ].join("\n");
}

describe("readLaunchctlUser: the GUI login's asid from launchctl print user/<uid>", () => {
  // 既知: `gui asid = <数値>` の行が 1 つある。`security context` の `asid` の
  // 行 (user ドメイン自身の session) は読まない。
  test("a gui asid line with a number is known", () => {
    expect(readLaunchctlUser(userDomain(["\tgui asid = 100023"]), UID)).toEqual({
      state: "known",
      asid: 100023,
    });
  });

  // ログインなし: 出力の構造 (先頭の `user/<uid> = {` と、最後の行の対応する
  // 閉じ括弧 `}`) を確認でき、`gui asid` の語を含む行が 1 つも無い。GUI の
  // ログインが無い状態 (ログアウト中) を表す。この形の実際の出力は未観測であり、
  // 観測できた出力の形から `gui asid` の行を除いたものを入力とする。
  test("the user domain between its braces with no gui asid line is no GUI login", () => {
    expect(readLaunchctlUser(userDomain([]), UID)).toEqual({ state: "none" });
  });

  // 不明: 構造を確認できない出力 (閉じ括弧が無い、途中で切れた出力) は、
  // `gui asid` の行が無くても「ログインなし」としない。
  test("an output without the closing brace is unknown, not no GUI login", () => {
    const cut = userDomain([]).replace(/\}\n$/u, "");
    expect(readLaunchctlUser(cut, UID).state).toBe("unknown");
    expect(readLaunchctlUser("user/501 = {\n\ttype = user\n", UID).state).toBe("unknown");
    expect(readLaunchctlUser("user/501 = {\n", UID).state).toBe("unknown");
  });

  // 不明: `gui asid` の語を含むが既知の形 (1 つのタブ、`gui asid = <10 進の
  // 整数>`) と一致しない行は、形式が変わった出力であり、「ログインなし」にも
  // 既知にもしない (行に接頭辞がある、区切りが異なる、字下げが異なる)。
  test("a line naming gui asid in another form is unknown", () => {
    for (const line of [
      "\tprevious gui asid = 100023",
      "\tgui asid: 100023",
      "\tgui asid=100023",
      "\t\tgui asid = 100023",
      "    gui asid = 100023",
      "\tgui asid = 100023 (active)",
    ]) {
      expect(readLaunchctlUser(userDomain([line]), UID).state).toBe("unknown");
    }
  });

  // 不明: 先頭の行が `user/<uid> = {` でない出力は、別の形式の出力か別の
  // 利用者のドメインであり、`gui asid` の行が無くても「ログインなし」としない。
  test("an output whose first line is not the user domain's is unknown", () => {
    expect(readLaunchctlUser("Bad request.\nCould not find domain for user/501\n", UID).state).toBe(
      "unknown",
    );
    expect(readLaunchctlUser(userDomain(["\tgui asid = 100023"]), 502).state).toBe("unknown");
    expect(readLaunchctlUser("", UID).state).toBe("unknown");
    expect(readLaunchctlUser(` ${userDomain([])}`, UID).state).toBe("unknown");
  });

  // 不明: `gui asid` の値が 10 進の整数でない行、または値の異なる複数の行は、
  // 形式が変わった出力であり、どの値も採用しない。
  test("a gui asid that is not a number, or two that differ, is unknown", () => {
    expect(readLaunchctlUser(userDomain(["\tgui asid = 0x186b7"]), UID).state).toBe("unknown");
    expect(readLaunchctlUser(userDomain(["\tgui asid = "]), UID).state).toBe("unknown");
    expect(readLaunchctlUser(userDomain(["\tgui asid = -1"]), UID).state).toBe("unknown");
    expect(
      readLaunchctlUser(userDomain(["\tgui asid = 100023", "\tgui asid = 100100"]), UID).state,
    ).toBe("unknown");
  });

  // 同じ値の行が重複する場合は、値が 1 つに定まるため既知とする。
  test("the same gui asid twice is still known", () => {
    expect(
      readLaunchctlUser(userDomain(["\tgui asid = 100023", "\tgui asid = 100023"]), UID),
    ).toEqual({ state: "known", asid: 100023 });
  });
});

/** `own` のログインと、`reads` を順に返す読み取りで作った LoginWatch。
 * `changed` に渡された値と、読み取りの回数を記録する。 */
function watchOf(reads: GuiAsidRead[], own = { bootsessionuuid: UUID, asid: 100023 }) {
  const changes: CurrentLoginRead[] = [];
  let count = 0;
  const watch = new LoginWatch({
    own,
    readGuiAsid: async () => {
      count += 1;
      const next = reads.shift();
      if (next === undefined) throw new Error("no more reads");
      return next;
    },
    changed: (current) => changes.push(current),
    log: { info() {} },
  });
  return { watch, changes, count: () => count };
}

describe("LoginWatch: the daemon's read of the current login", () => {
  // 読み取りの結果は wire の値に変換する: 既知はログイン (`bootsessionuuid`
  // は daemon 自身の値)、ログインなしは null、不明は undefined。結果が前回と
  // 異なる場合にのみ changed を呼ぶ (Web UI への push は変化時のみ)。
  test("each read that differs from the one before is told, and only those", async () => {
    const { watch, changes } = watchOf([
      { state: "known", asid: 100023 },
      { state: "known", asid: 100023 },
      { state: "none" },
      { state: "known", asid: 100200 },
      { state: "unknown", why: "test" },
      { state: "unknown", why: "test" },
    ]);
    expect(watch.current).toBeUndefined();
    for (let i = 0; i < 6; i++) await watch.refresh();
    expect(changes).toEqual([
      { bootsessionuuid: UUID, asid: 100023 },
      null,
      { bootsessionuuid: UUID, asid: 100200 },
      undefined,
    ]);
    expect(watch.current).toBeUndefined();
  });

  // 読み取りの最中に依頼された読み取りは、同じ読み取りの結果を共有する
  // (接続のたびに launchctl を重ねて起動しない)。
  test("reads asked while one is under way share it", async () => {
    const { watch, count } = watchOf([{ state: "known", asid: 100023 }]);
    const [a, b] = await Promise.all([watch.refresh(), watch.refresh()]);
    expect(a).toEqual({ bootsessionuuid: UUID, asid: 100023 });
    expect(b).toEqual(a);
    expect(count()).toBe(1);
  });

  // daemon 自身のログインが無い (macOS 以外) 場合は読み取りを行わず、現在の
  // ログインは常に不明とする。警告は表示されない。
  test("with no own login nothing is read", async () => {
    const changes: CurrentLoginRead[] = [];
    const watch = new LoginWatch({
      own: undefined,
      readGuiAsid: () => Promise.reject(new Error("must not be read")),
      changed: (current) => changes.push(current),
      log: { info() {} },
    });
    expect(await watch.refresh()).toBeUndefined();
    watch.start();
    watch.stop();
    expect(changes).toEqual([]);
  });
});

/** このプロセスの `/usr/bin/id -A` の `asid` (`PATH` の `id` は GNU coreutils
 * の場合 `-A` を受け付けないため絶対パスで実行する)。 */
function idAsid(): number {
  const out = Bun.spawnSync(["/usr/bin/id", "-A"], { stdout: "pipe" }).stdout.toString();
  const match = /^asid=(\d+)$/mu.exec(out);
  if (match?.[1] === undefined) throw new Error(`id -A printed no asid: ${out}`);
  return Number(match[1]);
}

describe.skipIf(process.platform !== "darwin")("the kernel's values on macOS", () => {
  // 自プロセスのログインは外部コマンドを起動せずに読み、`/usr/bin/id -A` と
  // `sysctl -n kern.bootsessionuuid` の値と一致する。
  test("this process's login is what id -A and sysctl say", () => {
    const sysctl = Bun.spawnSync(["/usr/sbin/sysctl", "-n", "kern.bootsessionuuid"], {
      stdout: "pipe",
    });
    expect(bootSessionUuid()).toBe(sysctl.stdout.toString().trim());
    expect(ownAsid()).toBe(idAsid());
    expect(ownLogin()).toEqual({
      bootsessionuuid: sysctl.stdout.toString().trim(),
      asid: idAsid(),
    });
  });

  // 接続相手の `asid` はカーネルが記録した値であり、接続相手が自プロセスの
  // 場合は自分の `asid` と一致する。daemon が run の接続から各セッションの
  // ログインを読み取る手段 (LOCAL_PEERTOKEN) の確認。
  test("the peer of a connection from this process has this process's asid", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccmsg-asid-"));
    const sock = path.join(dir, "s.sock");
    const read = Promise.withResolvers<number | undefined>();
    const server = Bun.listen({
      unix: sock,
      socket: {
        open(socket) {
          read.resolve(socketPeerAsid(socket));
        },
        data() {},
      },
    });
    try {
      const client = await Bun.connect({ unix: sock, socket: { data() {} } });
      expect(await read.promise).toBe(idAsid());
      client.end();
    } finally {
      server.stop(true);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // Unix socket でない記述子からは読み取れない。
  test("a descriptor that is not a Unix socket has no peer asid", () => {
    const fd = fs.openSync(os.devNull, "r");
    try {
      expect(peerAsid(fd)).toBeUndefined();
    } finally {
      fs.closeSync(fd);
    }
  });

  // このマシンの `launchctl print user/<uid>` は解釈でき、結果は既知か
  // ログインなしのいずれかになる (不明にならない)。
  test("this machine's launchctl print user/<uid> reads", async () => {
    const uid = process.getuid?.();
    if (uid === undefined) throw new Error("no uid");
    const read = await readGuiAsid(uid);
    expect(read.state === "known" || read.state === "none").toBe(true);
  });
});
