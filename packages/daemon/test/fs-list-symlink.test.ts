// fs_list / fs_list_workspace の symlink の扱い (DR-0008 §3)。
//
// 何を保証するか: 一覧の symlink は `type: "symlink"` のまま、指す先が一覧の認可の
// 範囲 (fs_list は containment root、fs_list_workspace は workspace folders) の中に
// 解決できる時だけ `target` に指す先の種別が付く。webui はこの `target` を見て
// dir の symlink を展開し、file の symlink を開き、それ以外を開けない行にする。
// dir の symlink は dir と同じく先頭に並び、その下の fs_list / fs_read が通る。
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
  test("root の中の dir / file を指すものに target が付き、外を指すもの・壊れたものには付かない", async () => {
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
      for (const name of ["link_out_dir", "link_out_file", "link_broken", "loop_a", "loop_b"]) {
        expect(entry(name).type).toBe("symlink");
        expect(entry(name).target).toBeUndefined();
      }
      // symlink でない entry には target が付かない。
      expect(entry("real_dir").target).toBeUndefined();
      expect(entry("real.txt").target).toBeUndefined();
      // size は file の entry だけ (file を指す symlink には付けない)。
      expect(entry("link_file").size).toBeUndefined();

      // dir の symlink は dir と同じく先頭の組に並ぶ。
      expect(list.entries.slice(0, 2).map((e) => e.name)).toEqual(["link_dir", "real_dir"]);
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

describe("fs_list_workspace の symlink の target", () => {
  test("workspace folder の中を指すものに target が付き、外を指すものには付かない", async () => {
    const ctx = await startInProcessDaemon();
    const parent = fs.realpathSync(fixtureDir("fs-symlink-ws"));
    const cwd = path.join(parent, "cwd");
    const listed = path.join(parent, "listed");
    const outside = path.join(parent, "outside");
    fs.mkdirSync(cwd);
    fs.mkdirSync(path.join(listed, "inner"), { recursive: true });
    fs.writeFileSync(path.join(listed, "inner", "x.txt"), "x");
    fs.mkdirSync(outside);
    fs.symlinkSync(path.join(listed, "inner"), path.join(listed, "link_in"));
    fs.symlinkSync(path.join(listed, "inner", "x.txt"), path.join(listed, "link_file"));
    fs.symlinkSync(outside, path.join(listed, "link_out"));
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
      expect(defined(byName.get("link_out"), "link_out").target).toBeUndefined();

      const under = await user.requestOk({
        op: "fs_list_workspace",
        sid: A,
        path: path.join(listed, "link_in"),
      });
      expect(under.entries.map((e) => e.name)).toEqual(["x.txt"]);
    } finally {
      await stopInProcessDaemon(ctx);
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });
});
