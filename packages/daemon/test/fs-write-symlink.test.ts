// 書き込み (fs_delete / fs_edit / fs_create) の、名前そのものが symlink の時の扱い。
//
// 何を保証するか:
// - fs_delete は要求の名前 (字面の最後の要素) が symlink なら invalid_args で拒否し、link も
//   その先の実体も消さない。認可は realpath で行うので、拒否しないと先の実体が消える
// - fs_delete で途中の dir が symlink の場合は今まで通り realpath で判定する (先が root の中
//   なら消せる、外なら path_forbidden)
// - fs_edit は名前が file symlink でも先が root の中なら先を書き換える (editor と同じ)。先が
//   root の外なら path_forbidden で、先は変わらない
// - fs_create は既にある名前 (symlink を含む、壊れた symlink も) を file_exists で拒み、link の
//   先に新しいファイルを作らない
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  fixtureDir,
  sessionConn,
  startInProcessDaemon,
  stopInProcessDaemon,
  userConn,
} from "./helpers.ts";

const A = "aaaaaaaa-0000-4000-8000-000000000001";

/** root の中に実体 `real.txt` と、それを指す `link.txt`、root の外の `outside.txt` を指す
 * `link_out.txt`、無い `missing.txt` を指す `dangling.txt`、`sub/` を指す `link_dir` を置く。 */
function fixture(): { root: string; outside: string } {
  const root = fs.realpathSync(fixtureDir("fs-write-symlink-root"));
  const outside = fs.realpathSync(fixtureDir("fs-write-symlink-outside"));
  fs.writeFileSync(path.join(root, "real.txt"), "real");
  fs.symlinkSync("real.txt", path.join(root, "link.txt"));
  fs.writeFileSync(path.join(outside, "outside.txt"), "outside");
  fs.symlinkSync(path.join(outside, "outside.txt"), path.join(root, "link_out.txt"));
  fs.symlinkSync("missing.txt", path.join(root, "dangling.txt"));
  fs.mkdirSync(path.join(root, "sub"));
  fs.writeFileSync(path.join(root, "sub", "in_sub.txt"), "in sub");
  fs.symlinkSync("sub", path.join(root, "link_dir"));
  return { root, outside };
}

function isSymlink(p: string): boolean {
  return fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
}

describe("fs_delete と symlink", () => {
  test("名前が file symlink なら invalid_args で、link も先の実体も残る", async () => {
    const ctx = await startInProcessDaemon();
    const { root, outside } = fixture();
    try {
      await sessionConn(ctx, A, { cwd: root });
      const user = await userConn(ctx);
      const res = await user.requestError({
        op: "fs_delete",
        sid: A,
        path: "link.txt",
        kind: "contained",
      });
      expect(res.error.code).toBe("invalid_args");
      expect(fs.readFileSync(path.join(root, "real.txt"), "utf-8")).toBe("real");
      expect(isSymlink(path.join(root, "link.txt"))).toBe(true);
    } finally {
      await stopInProcessDaemon(ctx);
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  test("root の外を指す file symlink と壊れた symlink も消さない", async () => {
    const ctx = await startInProcessDaemon();
    const { root, outside } = fixture();
    try {
      await sessionConn(ctx, A, { cwd: root });
      const user = await userConn(ctx);
      const out = await user.requestError({
        op: "fs_delete",
        sid: A,
        path: "link_out.txt",
        kind: "contained",
      });
      expect(out.error.code).toBe("path_forbidden");
      const dangling = await user.requestError({
        op: "fs_delete",
        sid: A,
        path: "dangling.txt",
        kind: "contained",
      });
      expect(dangling.error.code).toBe("not_found");
      expect(fs.readFileSync(path.join(outside, "outside.txt"), "utf-8")).toBe("outside");
      expect(isSymlink(path.join(root, "link_out.txt"))).toBe(true);
      expect(isSymlink(path.join(root, "dangling.txt"))).toBe(true);
    } finally {
      await stopInProcessDaemon(ctx);
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  test("途中の dir が root の中を指す symlink なら、その下の普通のファイルは消せる", async () => {
    const ctx = await startInProcessDaemon();
    const { root, outside } = fixture();
    try {
      await sessionConn(ctx, A, { cwd: root });
      const user = await userConn(ctx);
      const res = await user.requestOk({
        op: "fs_delete",
        sid: A,
        path: "link_dir/in_sub.txt",
        kind: "contained",
      });
      expect(res.path).toBe("link_dir/in_sub.txt");
      expect(fs.existsSync(path.join(root, "sub", "in_sub.txt"))).toBe(false);
      expect(isSymlink(path.join(root, "link_dir"))).toBe(true);
    } finally {
      await stopInProcessDaemon(ctx);
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  test("workspace の節でも名前が file symlink なら invalid_args で、先の実体が残る", async () => {
    const ctx = await startInProcessDaemon();
    const parent = fs.realpathSync(fixtureDir("fs-write-symlink-ws"));
    const cwd = path.join(parent, "cwd");
    const listed = path.join(parent, "listed");
    fs.mkdirSync(cwd);
    fs.mkdirSync(listed);
    fs.writeFileSync(path.join(listed, "real.txt"), "real");
    fs.symlinkSync("real.txt", path.join(listed, "link.txt"));
    try {
      fs.writeFileSync(
        path.join(cwd, "test.code-workspace"),
        JSON.stringify({ folders: [{ path: "../listed" }] }),
      );
      const transcript = path.join(cwd, `${A}.jsonl`);
      fs.writeFileSync(transcript, "");
      await sessionConn(ctx, A, { cwd, transcript_path: transcript });
      const user = await userConn(ctx);
      const res = await user.requestError({
        op: "fs_delete",
        sid: A,
        path: path.join(listed, "link.txt"),
        kind: "workspace",
      });
      expect(res.error.code).toBe("invalid_args");
      expect(fs.readFileSync(path.join(listed, "real.txt"), "utf-8")).toBe("real");
      expect(isSymlink(path.join(listed, "link.txt"))).toBe(true);
    } finally {
      await stopInProcessDaemon(ctx);
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });
});

describe("fs_edit と symlink", () => {
  test("名前が root の中を指す file symlink なら先を書き換え、link は link のまま", async () => {
    const ctx = await startInProcessDaemon();
    const { root, outside } = fixture();
    try {
      await sessionConn(ctx, A, { cwd: root });
      const user = await userConn(ctx);
      const read = await user.requestOk({ op: "fs_read", sid: A, path: "link.txt" });
      const res = await user.requestOk({
        op: "fs_edit",
        sid: A,
        path: "link.txt",
        kind: "contained",
        content: "edited",
        expected_mtime: read.mtime,
        expected_size: read.size,
      });
      expect(res.path).toBe("link.txt");
      expect(fs.readFileSync(path.join(root, "real.txt"), "utf-8")).toBe("edited");
      expect(isSymlink(path.join(root, "link.txt"))).toBe(true);
    } finally {
      await stopInProcessDaemon(ctx);
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  test("名前が root の外を指す file symlink なら path_forbidden で、先は変わらない", async () => {
    const ctx = await startInProcessDaemon();
    const { root, outside } = fixture();
    try {
      await sessionConn(ctx, A, { cwd: root });
      const user = await userConn(ctx);
      const read = await user.requestOk({ op: "fs_read", sid: A, path: "link_out.txt" });
      const res = await user.requestError({
        op: "fs_edit",
        sid: A,
        path: "link_out.txt",
        kind: "contained",
        content: "edited",
        expected_mtime: read.mtime,
        expected_size: read.size,
      });
      expect(res.error.code).toBe("path_forbidden");
      expect(fs.readFileSync(path.join(outside, "outside.txt"), "utf-8")).toBe("outside");
    } finally {
      await stopInProcessDaemon(ctx);
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("fs_create と symlink", () => {
  test("既にある symlink の名前 (壊れたものを含む) は file_exists で、先に何も作らない", async () => {
    const ctx = await startInProcessDaemon();
    const { root, outside } = fixture();
    try {
      await sessionConn(ctx, A, { cwd: root });
      const user = await userConn(ctx);
      for (const name of ["link.txt", "dangling.txt"]) {
        const res = await user.requestError({
          op: "fs_create",
          sid: A,
          path: name,
          kind: "contained",
          content: "created",
        });
        expect({ name, code: res.error.code }).toEqual({ name, code: "file_exists" });
      }
      expect(fs.readFileSync(path.join(root, "real.txt"), "utf-8")).toBe("real");
      expect(fs.existsSync(path.join(root, "missing.txt"))).toBe(false);
      expect(isSymlink(path.join(root, "dangling.txt"))).toBe(true);
    } finally {
      await stopInProcessDaemon(ctx);
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});
