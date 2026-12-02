// fs_list / fs_list_workspace の symlink の扱い (DR-0008 §3)。
//
// 何を保証するか: 一覧の symlink は `type: "symlink"` のまま、指す先が解決できる時は
// (root の外でも) `target` に指す先の種別が付き、壊れたもの・循環するものには付かない。
// webui はこの `target` を見て dir の symlink を展開し、file の symlink を開き、それ以外を
// 開けない行にする。dir の symlink は dir と同じく先頭に並ぶ。
// 読み出し (fs_list / fs_read / fs_list_workspace / fs_read_workspace / fs_stat_batch) は
// 要求の path の字面が root (folder) の中なら、途中の symlink の先が root の外でも通り、
// fs_list の返す path は要求の綴り。書き込み (fs_create / fs_edit / fs_delete) は同じ経路でも
// 解決先が root の外なら拒否する。絶対パスと `..` での脱出は読み出しでも拒否する。
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  defined,
  fixtureDir,
  sessionConn,
  startInProcessDaemon,
  stopInProcessDaemon,
  userConn,
} from "./helpers.ts";

const A = "aaaaaaaa-0000-4000-8000-000000000001";

describe("fs_list の symlink の target", () => {
  test("dir / file を指すものには root の外でも target が付き、壊れたもの・循環するものには付かない", async () => {
    const ctx = await startInProcessDaemon();
    const root = fixtureDir("fs-symlink-root");
    const outside = fixtureDir("fs-symlink-outside");
    try {
      fs.mkdirSync(path.join(root, "real_dir"));
      fs.writeFileSync(path.join(root, "real_dir", "hello.txt"), "hi");
      fs.writeFileSync(path.join(root, "real.txt"), "file");
      fs.mkdirSync(path.join(outside, "secret_dir"));
      fs.writeFileSync(path.join(outside, "secret.txt"), "secret");
      fs.symlinkSync(path.join(root, "real_dir"), path.join(root, "link_dir"));
      // 相対の綴りの link も同じ扱い (指す先は link の置き場所から解決される)。
      fs.symlinkSync("real.txt", path.join(root, "link_file"));
      fs.symlinkSync(path.join(outside, "secret_dir"), path.join(root, "link_out_dir"));
      fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "link_out_file"));
      fs.symlinkSync(path.join(root, "missing"), path.join(root, "link_broken"));
      // 循環 (a -> b -> a) も壊れたものと同じく target 無し。
      fs.symlinkSync(path.join(root, "loop_b"), path.join(root, "loop_a"));
      fs.symlinkSync(path.join(root, "loop_a"), path.join(root, "loop_b"));

      const c = await sessionConn(ctx, A, { cwd: root });
      const list = await c.requestOk({ op: "fs_list", sid: A });
      const byName = new Map(list.entries.map((e) => [e.name, e]));
      const entry = (name: string) => defined(byName.get(name), name);

      expect(entry("link_dir")).toMatchObject({ type: "symlink", target: "dir" });
      expect(entry("link_file")).toMatchObject({ type: "symlink", target: "file" });
      expect(entry("link_out_dir")).toMatchObject({ type: "symlink", target: "dir" });
      expect(entry("link_out_file")).toMatchObject({ type: "symlink", target: "file" });
      for (const name of ["link_broken", "loop_a", "loop_b"]) {
        expect(entry(name).type).toBe("symlink");
        expect(entry(name).target).toBeUndefined();
      }
      // symlink でない entry には target が付かない。
      expect(entry("real_dir").target).toBeUndefined();
      expect(entry("real.txt").target).toBeUndefined();
      // size は file の entry だけ (file を指す symlink には付けない)。
      expect(entry("link_file").size).toBeUndefined();

      // dir の symlink は dir と同じく先頭の組に並ぶ。
      expect(list.entries.slice(0, 3).map((e) => e.name)).toEqual([
        "link_dir",
        "link_out_dir",
        "real_dir",
      ]);
    } finally {
      await stopInProcessDaemon(ctx);
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  test("dir の symlink の下の fs_list と fs_read が通り、さらに下の dir も開ける", async () => {
    const ctx = await startInProcessDaemon();
    const root = fixtureDir("fs-symlink-root");
    try {
      fs.mkdirSync(path.join(root, "real_dir", "sub"), { recursive: true });
      fs.writeFileSync(path.join(root, "real_dir", "hello.txt"), "hi");
      fs.writeFileSync(path.join(root, "real_dir", "sub", "deep.txt"), "deep");
      fs.symlinkSync(path.join(root, "real_dir"), path.join(root, "link_dir"));

      const c = await sessionConn(ctx, A, { cwd: root });
      const listed = await c.requestOk({ op: "fs_list", sid: A, path: "link_dir" });
      expect(listed.entries.map((e) => e.name)).toEqual(["sub", "hello.txt"]);
      const sub = await c.requestOk({ op: "fs_list", sid: A, path: "link_dir/sub" });
      expect(sub.entries.map((e) => e.name)).toEqual(["deep.txt"]);
      const read = await c.requestOk({ op: "fs_read", sid: A, path: "link_dir/sub/deep.txt" });
      expect(read.content).toBe("deep");
    } finally {
      await stopInProcessDaemon(ctx);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("自分の親を指す symlink は何段辿っても daemon が応答し続ける", async () => {
    // 展開は 1 段ずつの遅延読みなので、循環する link も 1 回の要求で 1 段しか進まない。
    const ctx = await startInProcessDaemon();
    const root = fixtureDir("fs-symlink-root");
    try {
      fs.writeFileSync(path.join(root, "a.txt"), "a");
      fs.symlinkSync(".", path.join(root, "self"));

      const c = await sessionConn(ctx, A, { cwd: root });
      const top = await c.requestOk({ op: "fs_list", sid: A });
      expect(top.entries.find((e) => e.name === "self")).toMatchObject({
        type: "symlink",
        target: "dir",
      });
      const deep = await c.requestOk({ op: "fs_list", sid: A, path: "self/self/self/self" });
      expect(deep.entries.map((e) => e.name).sort()).toEqual(["a.txt", "self"]);
      const read = await c.requestOk({ op: "fs_read", sid: A, path: "self/self/a.txt" });
      expect(read.content).toBe("a");
    } finally {
      await stopInProcessDaemon(ctx);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("root の外を指す symlink の下の読み出しと書き込み", () => {
  /** root の中に、root の外の dir を指す `tmp` を置いた fixture ($TMPDIR = <repo>/tmp.local/<id>
   * の形)。 */
  function outsideFixture(): { root: string; outside: string } {
    const root = fs.realpathSync(fixtureDir("fs-symlink-root"));
    const outside = fs.realpathSync(fixtureDir("fs-symlink-outside"));
    fs.mkdirSync(path.join(outside, "sub"));
    fs.writeFileSync(path.join(outside, "note.txt"), "note");
    fs.writeFileSync(path.join(outside, "sub", "deep.txt"), "deep");
    fs.writeFileSync(path.join(root, "top.txt"), "top");
    fs.symlinkSync(outside, path.join(root, "tmp"));
    return { root, outside };
  }

  test("fs_list / fs_read が通り、fs_list の path は要求の綴りで返る", async () => {
    const ctx = await startInProcessDaemon();
    const { root, outside } = outsideFixture();
    try {
      const c = await sessionConn(ctx, A, { cwd: root });
      const top = await c.requestOk({ op: "fs_list", sid: A });
      expect(top.entries.find((e) => e.name === "tmp")).toMatchObject({
        type: "symlink",
        target: "dir",
      });
      const listed = await c.requestOk({ op: "fs_list", sid: A, path: "tmp" });
      expect(listed.path).toBe("tmp");
      expect(listed.entries.map((e) => e.name)).toEqual(["sub", "note.txt"]);
      const sub = await c.requestOk({ op: "fs_list", sid: A, path: "tmp/sub/" });
      expect(sub.path).toBe("tmp/sub");
      const read = await c.requestOk({ op: "fs_read", sid: A, path: "tmp/sub/deep.txt" });
      expect(read.content).toBe("deep");
      expect(read.path).toBe("tmp/sub/deep.txt");
      // 無いファイルは not_found (root の中の綴りなので存在を隠す必要が無い)。
      const missing = await c.requestError({ op: "fs_read", sid: A, path: "tmp/missing" });
      expect(missing.error.code).toBe("not_found");
      // `link/..` は字面で畳むので root に戻り、link の先の親には出ない。
      const back = await c.requestOk({ op: "fs_read", sid: A, path: "tmp/../top.txt" });
      expect(back.content).toBe("top");
      expect(back.path).toBe("top.txt");
    } finally {
      await stopInProcessDaemon(ctx);
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  test("絶対パスと、字面で root の外に出る `..` は読み出しでも path_forbidden", async () => {
    const ctx = await startInProcessDaemon();
    const { root, outside } = outsideFixture();
    try {
      const c = await sessionConn(ctx, A, { cwd: root });
      for (const bad of [
        path.join(outside, "note.txt"),
        path.join(root, "tmp", "note.txt"),
        "../x",
        "tmp/../../x",
        `../${path.basename(outside)}/note.txt`,
      ]) {
        const read = await c.requestError({ op: "fs_read", sid: A, path: bad });
        expect({ bad, code: read.error.code }).toEqual({ bad, code: "path_forbidden" });
        const list = await c.requestError({ op: "fs_list", sid: A, path: bad });
        expect({ bad, code: list.error.code }).toEqual({ bad, code: "path_forbidden" });
      }
    } finally {
      await stopInProcessDaemon(ctx);
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  test("同じ経路の fs_edit / fs_create / fs_delete は path_forbidden で、ファイルは変わらない", async () => {
    const ctx = await startInProcessDaemon();
    const { root, outside } = outsideFixture();
    try {
      await sessionConn(ctx, A, { cwd: root });
      const user = await userConn(ctx);
      const read = await user.requestOk({ op: "fs_read", sid: A, path: "tmp/note.txt" });

      const edit = await user.requestError({
        op: "fs_edit",
        sid: A,
        path: "tmp/note.txt",
        kind: "contained",
        content: "changed",
        expected_mtime: read.mtime,
        expected_size: read.size,
      });
      expect(edit.error.code).toBe("path_forbidden");
      const create = await user.requestError({
        op: "fs_create",
        sid: A,
        path: "tmp/new.txt",
        kind: "contained",
        content: "",
      });
      expect(create.error.code).toBe("path_forbidden");
      const del = await user.requestError({
        op: "fs_delete",
        sid: A,
        path: "tmp/note.txt",
        kind: "contained",
      });
      expect(del.error.code).toBe("path_forbidden");

      expect(fs.readFileSync(path.join(outside, "note.txt"), "utf-8")).toBe("note");
      expect(fs.existsSync(path.join(outside, "new.txt"))).toBe(false);
    } finally {
      await stopInProcessDaemon(ctx);
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  test("fs_stat_batch は symlink を通る綴りの絶対パスを contained として返す", async () => {
    const ctx = await startInProcessDaemon();
    const { root, outside } = outsideFixture();
    try {
      await sessionConn(ctx, A, { cwd: root });
      const user = await userConn(ctx);
      const res = await user.requestOk({
        op: "fs_stat_batch",
        sid: A,
        paths: [path.join(root, "tmp", "sub", "deep.txt"), path.join(outside, "note.txt")],
      });
      // 2 つめは root の外の綴りなので、どの面にも入らない。
      expect(res.results).toEqual([{ kind: "contained", path: "tmp/sub/deep.txt" }, null]);
    } finally {
      await stopInProcessDaemon(ctx);
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("fs_list_workspace の symlink", () => {
  test("folder の外を指すものにも target が付き、その下の一覧・読み出しが通り、書き込みは拒否する", async () => {
    const ctx = await startInProcessDaemon();
    const parent = fs.realpathSync(fixtureDir("fs-symlink-ws"));
    const cwd = path.join(parent, "cwd");
    const listed = path.join(parent, "listed");
    const outside = path.join(parent, "outside");
    fs.mkdirSync(cwd);
    fs.mkdirSync(path.join(listed, "inner"), { recursive: true });
    fs.writeFileSync(path.join(listed, "inner", "x.txt"), "x");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "o.txt"), "o");
    fs.symlinkSync(path.join(listed, "inner"), path.join(listed, "link_in"));
    fs.symlinkSync(path.join(listed, "inner", "x.txt"), path.join(listed, "link_file"));
    fs.symlinkSync(outside, path.join(listed, "link_out"));
    fs.symlinkSync(path.join(listed, "missing"), path.join(listed, "link_broken"));
    try {
      fs.writeFileSync(
        path.join(cwd, "test.code-workspace"),
        JSON.stringify({ folders: [{ path: "../listed" }] }),
      );
      const transcript = path.join(cwd, `${A}.jsonl`);
      fs.writeFileSync(transcript, "");
      await sessionConn(ctx, A, { cwd, transcript_path: transcript });
      const user = await userConn(ctx);

      const list = await user.requestOk({ op: "fs_list_workspace", sid: A, path: listed });
      const byName = new Map(list.entries.map((e) => [e.name, e]));
      expect(defined(byName.get("link_in"), "link_in")).toMatchObject({
        type: "symlink",
        target: "dir",
      });
      expect(defined(byName.get("link_file"), "link_file")).toMatchObject({
        type: "symlink",
        target: "file",
      });
      expect(defined(byName.get("link_out"), "link_out")).toMatchObject({
        type: "symlink",
        target: "dir",
      });
      expect(defined(byName.get("link_broken"), "link_broken").target).toBeUndefined();

      const under = await user.requestOk({
        op: "fs_list_workspace",
        sid: A,
        path: path.join(listed, "link_in"),
      });
      expect(under.entries.map((e) => e.name)).toEqual(["x.txt"]);
      const out = await user.requestOk({
        op: "fs_list_workspace",
        sid: A,
        path: path.join(listed, "link_out"),
      });
      expect(out.entries.map((e) => e.name)).toEqual(["o.txt"]);
      const read = await user.requestOk({
        op: "fs_read_workspace",
        sid: A,
        path: path.join(listed, "link_out", "o.txt"),
      });
      expect(read.content).toBe("o");

      // 書き込みは解決先で判定するので拒否する。
      const del = await user.requestError({
        op: "fs_delete",
        sid: A,
        path: path.join(listed, "link_out", "o.txt"),
        kind: "workspace",
      });
      expect(del.error.code).toBe("path_forbidden");
      expect(fs.existsSync(path.join(outside, "o.txt"))).toBe(true);
      // `..` で folder の外に出る綴りは読み出しでも拒否する。
      const escape = await user.requestError({
        op: "fs_read_workspace",
        sid: A,
        path: path.join(listed, "..", "outside", "o.txt"),
      });
      expect(escape.error.code).toBe("path_forbidden");
    } finally {
      await stopInProcessDaemon(ctx);
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });
});
