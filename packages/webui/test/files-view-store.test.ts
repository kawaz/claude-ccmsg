// Files タブの表示状態 (選択ファイル + viewMode) の per-sid 永続化テスト。
// 1on1 draft (session-input-store.test.ts) と同じ保存・削除規則を保証する:
// round-trip、不正 record の拒否、mount 時 sweep (peers 不在 / 10 日超非アクティブ)、
// 無関係キーや fresh record の保護。
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { PeerInfo } from "@ccmsg/protocol";
import {
  cleanupStaleFilesViews,
  FILES_VIEW_STALE_MS,
  filesViewKey,
  loadFilesView,
  resolveMarkdownViewMode,
  resolveMarkdownViewModePersist,
  saveFilesView,
} from "../src/client/files-view-store.ts";
import { initialState, type AppState } from "../src/client/store.ts";
import { defined, MemStorage, stubGlobal, peerLocation } from "./helpers.ts";

// テストごとに空の localStorage を差し替え、終了時に復元する。
let restoreStorage = () => {};

beforeEach(() => {
  restoreStorage = stubGlobal("localStorage", new MemStorage());
});

afterEach(() => {
  restoreStorage();
});

function makePeer(sid: string, opts: { lastActivityAt?: string } = {}): PeerInfo {
  return {
    sid,
    ...peerLocation("owner/test-repo", "test-ws"),
    cwd: "/test",
    ...(opts.lastActivityAt ? { last_activity_at: opts.lastActivityAt } : {}),
  };
}

function stateWithPeers(peers: PeerInfo[]): AppState {
  return { ...initialState(), peers };
}

describe("filesView save/load round-trip", () => {
  // 保存した path + viewMode が sid ごとにそのまま復元でき、sweep のフォールバック
  // 基準となる updatedAt が自動付与されること。
  test("saveFilesView + loadFilesView round-trips path and viewMode", () => {
    saveFilesView("sid-a", { path: "docs/README.md", viewMode: "preview" });
    const got = loadFilesView("sid-a");
    expect(got?.path).toBe("docs/README.md");
    expect(got?.viewMode).toBe("preview");
    expect(typeof got?.updatedAt).toBe("string");
    expect(Number.isFinite(Date.parse(defined(got, "the saved view").updatedAt))).toBe(true);
  });

  // 不正な JSON や未知の viewMode を含む壊れた record は安全側に倒し null を返す。
  test("loadFilesView rejects malformed records", () => {
    localStorage.setItem(filesViewKey("sid-b"), "not json");
    expect(loadFilesView("sid-b")).toBeNull();
    localStorage.setItem(
      filesViewKey("sid-c"),
      JSON.stringify({ path: "a.md", viewMode: "html", updatedAt: new Date().toISOString() }),
    );
    expect(loadFilesView("sid-c")).toBeNull();
    localStorage.setItem(filesViewKey("sid-d"), JSON.stringify({ viewMode: "code" }));
    expect(loadFilesView("sid-d")).toBeNull();
  });
});

describe("resolveMarkdownViewMode / …Persist (A→B→A 復元)", () => {
  // saved.viewMode は per-sid の markdown 表示モードとして扱い、path が違っても
  // 復元する (path 一致を要求すると A(preview) → B → A の遷移で preview が失われる)。
  test("markdown file restores saved viewMode regardless of path mismatch", () => {
    const saved = { path: "docs/OTHER.md", viewMode: "preview" as const, updatedAt: "t" };
    expect(resolveMarkdownViewMode(saved, "docs/QUESTIONS.md")).toBe("preview");
    expect(resolveMarkdownViewMode(saved, "docs/QUESTIONS.markdown")).toBe("preview");
  });

  // 未保存 (saved が null) の markdown は既定で preview を開く。
  // 一方 "code" が記憶されていればその選択を維持する。
  test("markdown file opens in preview without memory and keeps a remembered code", () => {
    expect(resolveMarkdownViewMode(null, "docs/README.md")).toBe("preview");
    expect(
      resolveMarkdownViewMode(
        { path: "docs/README.md", viewMode: "code", updatedAt: "t" },
        "docs/README.md",
      ),
    ).toBe("code");
  });

  // 非 markdown ファイルはトグルが存在しないため常に "code" を返す。
  test("non-markdown file always resolves to code", () => {
    const saved = { path: "src/foo.ts", viewMode: "preview" as const, updatedAt: "t" };
    expect(resolveMarkdownViewMode(saved, "src/foo.ts")).toBe("code");
    expect(resolveMarkdownViewMode(saved, "package.json")).toBe("code");
  });

  // 非 markdown を開いた時に saved.viewMode を "code" で上書きすると
  // A(preview) → B(非md) → A でモード記憶が失われるため、既存の記憶を継承する。
  test("persist inherits saved markdown mode when selecting a non-markdown path", () => {
    const saved = { path: "docs/QUESTIONS.md", viewMode: "preview" as const, updatedAt: "t" };
    // .ts を選んでも markdown モード ("preview") の記憶を維持
    expect(resolveMarkdownViewModePersist(saved, "src/foo.ts", "code")).toBe("preview");
    // saved が無い場合は既定のプレビュー (markdown をまだトグルしていない)
    expect(resolveMarkdownViewModePersist(null, "src/foo.ts", "code")).toBe("preview");
  });

  // markdown を開いた時は復元後の viewMode をそのまま記憶に書き戻す。
  test("persist writes restored value verbatim for markdown paths", () => {
    expect(resolveMarkdownViewModePersist(null, "docs/README.md", "preview")).toBe("preview");
    expect(
      resolveMarkdownViewModePersist(
        { path: "docs/OTHER.md", viewMode: "code", updatedAt: "t" },
        "docs/README.md",
        "code",
      ),
    ).toBe("code");
  });

  // FileViewer の復元 effect と同じ手順で A(preview) → B(非md) → A を遷移させ、
  // preview が復元されることを統合検証する。
  test("integration: A(preview) → B(non-md) → A restores preview", () => {
    const sid = "sid-abcs";
    const A = "docs/QUESTIONS.md";
    const B = "src/foo.ts";

    // A(preview) 選択 + 手動 preview 切替
    saveFilesView(sid, { path: A, viewMode: "preview" });

    // B 選択の path 遷移 effect と同じ手順 (restored + persist)
    let saved = loadFilesView(sid);
    const restoredB = resolveMarkdownViewMode(saved, B);
    saveFilesView(sid, {
      path: B,
      viewMode: resolveMarkdownViewModePersist(saved, B, restoredB),
    });
    // record は path=B に更新されるが viewMode は "preview" のまま継承
    expect(loadFilesView(sid)?.path).toBe(B);
    expect(loadFilesView(sid)?.viewMode).toBe("preview");

    // A に戻る path 遷移 effect
    saved = loadFilesView(sid);
    const restoredA = resolveMarkdownViewMode(saved, A);
    expect(restoredA).toBe("preview");
    saveFilesView(sid, {
      path: A,
      viewMode: resolveMarkdownViewModePersist(saved, A, restoredA),
    });
    expect(loadFilesView(sid)?.path).toBe(A);
    expect(loadFilesView(sid)?.viewMode).toBe("preview");
  });

  // 行範囲指定 (`file.md:42` 等) では指定行を行番号付きで表示する必要があるため、
  // 記憶された preview モードより code 表示を優先する。
  test("a line range forces code even when preview is remembered", () => {
    const saved = { path: "docs/QUESTIONS.md", viewMode: "preview" as const, updatedAt: "t" };
    expect(resolveMarkdownViewMode(saved, "docs/QUESTIONS.md", true)).toBe("code");
    // 行指定なしでは従来どおり記憶を復元する
    expect(resolveMarkdownViewMode(saved, "docs/QUESTIONS.md", false)).toBe("preview");
  });

  // 行指定による code 強制はその遷移限りとし、記憶に書き戻さない
  // (書き戻すと行付きリンクを一度踏んだ後にすべての markdown が code で開いてしまう)。
  test("the forced code mode is not written back to the remembered choice", () => {
    const saved = { path: "docs/QUESTIONS.md", viewMode: "preview" as const, updatedAt: "t" };
    expect(resolveMarkdownViewModePersist(saved, "docs/QUESTIONS.md", "code", true)).toBe(
      "preview",
    );
  });

  test("integration: a line-range visit leaves the next plain visit in preview", () => {
    const sid = "sid-lineRange";
    const A = "docs/QUESTIONS.md";
    saveFilesView(sid, { path: A, viewMode: "preview" });

    // 行付きリンクで A を開く
    let saved = loadFilesView(sid);
    const restoredWithLine = resolveMarkdownViewMode(saved, A, true);
    expect(restoredWithLine).toBe("code");
    saveFilesView(sid, {
      path: A,
      viewMode: resolveMarkdownViewModePersist(saved, A, restoredWithLine, true),
    });

    // 次に行指定なしで A を開くと preview が戻る
    saved = loadFilesView(sid);
    expect(resolveMarkdownViewMode(saved, A)).toBe("preview");
  });
});

describe("cleanupStaleFilesViews (1on1 draft と同じ 2 規則の sweep)", () => {
  // 規則 a: peers に存在しない sid の record は復元先がないため削除する。
  test("removes records whose sid is absent from peers", () => {
    saveFilesView("sid-gone", { path: "a.ts", viewMode: "code" });
    saveFilesView("sid-alive", { path: "b.ts", viewMode: "code" });
    cleanupStaleFilesViews(stateWithPeers([makePeer("sid-alive")]));
    expect(loadFilesView("sid-gone")).toBeNull();
    expect(loadFilesView("sid-alive")?.path).toBe("b.ts");
  });

  // 規則 b: peer が存在しても 10 日超非アクティブ (last_activity_at 基準) なら削除する
  // (1on1 draft の CLEANUP_STALE_DAYS と同じ保持期間)。
  test("removes records for peers inactive beyond the stale window", () => {
    const now = Date.now();
    const staleTs = new Date(now - FILES_VIEW_STALE_MS - 1000).toISOString();
    const freshTs = new Date(now - 1000).toISOString();
    saveFilesView("sid-stale", { path: "a.ts", viewMode: "code" });
    saveFilesView("sid-fresh", { path: "b.ts", viewMode: "preview" });
    cleanupStaleFilesViews(
      stateWithPeers([
        makePeer("sid-stale", { lastActivityAt: staleTs }),
        makePeer("sid-fresh", { lastActivityAt: freshTs }),
      ]),
      now,
    );
    expect(loadFilesView("sid-stale")).toBeNull();
    expect(loadFilesView("sid-fresh")?.viewMode).toBe("preview");
  });

  // peer に last_activity_at がない場合は record 自身の updatedAt で判定し、
  // 期限内の record は残す。
  test("falls back to the record's own updatedAt when the peer has no activity stamp", () => {
    const now = Date.now();
    localStorage.setItem(
      filesViewKey("sid-old-record"),
      JSON.stringify({
        path: "a.ts",
        viewMode: "code",
        updatedAt: new Date(now - FILES_VIEW_STALE_MS - 1000).toISOString(),
      }),
    );
    saveFilesView("sid-new-record", { path: "b.ts", viewMode: "code" });
    cleanupStaleFilesViews(
      stateWithPeers([makePeer("sid-old-record"), makePeer("sid-new-record")]),
      now,
    );
    expect(loadFilesView("sid-old-record")).toBeNull();
    expect(loadFilesView("sid-new-record")?.path).toBe("b.ts");
  });

  // sweep 対象は ccmsg.filesView. プレフィックスのみとし、1on1 draft や since cursor 等の
  // 無関係な localStorage キーは削除しない。
  test("leaves unrelated localStorage keys alone", () => {
    localStorage.setItem("ccmsg.1on1.sid-x", JSON.stringify({ text: "draft", updatedAt: "t" }));
    localStorage.setItem("ccmsg.since_seq", '{"r1":5}');
    cleanupStaleFilesViews(stateWithPeers([makePeer("sid-alive")]));
    expect(localStorage.getItem("ccmsg.1on1.sid-x")).not.toBeNull();
    expect(localStorage.getItem("ccmsg.since_seq")).toBe('{"r1":5}');
  });

  // 表示中のセッション (Files / Timeline いずれでも) の record は、終了済みや
  // 10 日超非アクティブであっても削除しない (Timeline から Files に戻った際に
  // 直前のファイルを復元するため)。非表示の他セッションは通常どおり削除する。
  test("keeps the record of the session on screen", () => {
    const now = Date.now();
    const staleTs = new Date(now - FILES_VIEW_STALE_MS - 1000).toISOString();
    const base = stateWithPeers([makePeer("sid-idle", { lastActivityAt: staleTs })]);
    const cases = [
      { view: "session", onScreen: "sid-ended", offScreen: "sid-idle" },
      { view: "timeline", onScreen: "sid-ended", offScreen: "sid-idle" },
      { view: "session", onScreen: "sid-idle", offScreen: "sid-ended" },
      { view: "timeline", onScreen: "sid-idle", offScreen: "sid-ended" },
    ] as const;
    for (const { view, onScreen, offScreen } of cases) {
      saveFilesView("sid-ended", { path: "a.ts", viewMode: "code" });
      saveFilesView("sid-idle", { path: "b.ts", viewMode: "code" });
      cleanupStaleFilesViews({ ...base, view, currentSid: onScreen }, now);
      expect(loadFilesView(onScreen)).not.toBeNull();
      expect(loadFilesView(offScreen)).toBeNull();
    }
  });
});
