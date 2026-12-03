// 観測用の script (製品の試験ではない): webui の履歴 (Navigation API) が、主な操作の列でどう積まれ、戻るでどこへ戻るかを、実ブラウザ (Chromium と WebKit) で記録する。
// 記録の読み方と結論は同じ名前の .md (docs/findings/2026-12-03-navigation-history-audit.md)。
//
// 走らせ方 (リポ直下で):
//   env -u CLAUDE_CODE_SESSION_ID -u CLAUDE_CODE_CHILD_SESSION -u CCMSG_SID \
//     bun test --preload ./packages/webui/e2e/screen-check.ts ./docs/findings/2026-12-03-navigation-history-audit.e2e.ts
// 各段の記録は `NAVLOG ` で始まる 1 行の JSON で標準出力に出る。
//
// セッションは試験自身のもの (daemon の socket への hello と、daemon の HOME の下の transcript)。Claude Code のセッションには何も届かない。
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Browser, Page } from "playwright";
import { shortTmpDir } from "../../packages/testkit/src/tmp.ts";
import {
  sessionConn,
  type TestClient,
} from "../../packages/daemon/test/helpers.ts";
import {
  BROWSERS,
  startWebui,
  type Webui,
} from "../../packages/webui/e2e/harness.ts";

const SID_A = "e2ea0000-0000-4000-8000-0000000000a1";
const SID_B = "e2ea0000-0000-4000-8000-0000000000b1";
const AGENT_ID = "a0123456789abcdef";
const TIMEOUT_MS = 180_000;
const SETTLE_MS = 10_000;

const row = (fields: object): string => `${JSON.stringify(fields)}\n`;

declare global {
  interface Window {
    /** installTrace が積む navigate / currententrychange の記録。 */
    __navTrace?: unknown[];
    /** settle が数える、同じ URL が続いたフレームの数。 */
    __settle?: { url: string; n: number };
  }
}

/** 要素の click() (ページの中で走る)。 */
function clickElement(el: Element): void {
  if (el instanceof HTMLElement) el.click();
}

let dir: string;
let webui: Webui;
const sessions: TestClient[] = [];

function writeSession(
  configDir: string,
  sid: string,
  cwd: string,
  answer: string,
): string {
  const transcript = path.join(configDir, "projects", "-e2e", `${sid}.jsonl`);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  const base = { parentUuid: null, isSidechain: false, sessionId: sid, cwd };
  const lines = Array.from({ length: 12 }, (_, i) => [
    row({
      ...base,
      uuid: `${sid.slice(0, 24)}${String(2 * i).padStart(12, "0")}`,
      timestamp: `2026-12-03T00:${String(2 * i).padStart(2, "0")}:00.000Z`,
      type: "user",
      message: { role: "user", content: `質問 ${String(i)}` },
    }),
    row({
      ...base,
      uuid: `${sid.slice(0, 24)}${String(2 * i + 1).padStart(12, "0")}`,
      timestamp: `2026-12-03T00:${String(2 * i + 1).padStart(2, "0")}:00.000Z`,
      type: "assistant",
      message: {
        model: "claude-opus-5-5",
        role: "assistant",
        stop_reason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 },
        content: [{ type: "text", text: `${answer} ${String(i)}` }],
      },
    }),
  ]).flat();
  fs.writeFileSync(transcript, lines.join(""));
  return transcript;
}

beforeAll(async () => {
  dir = shortTmpDir("ccmsg-e2e-navaudit-");
  webui = await startWebui();
  const configDir = path.join(webui.home, ".claude-e2e");
  for (const [sid, answer] of [
    [SID_A, "A の答え"],
    [SID_B, "B の答え"],
  ] as const) {
    const cwd = path.join(dir, sid.slice(-2));
    fs.mkdirSync(path.join(cwd, "docs"), { recursive: true });
    fs.writeFileSync(
      path.join(cwd, "README.md"),
      "# README\n\nreadme の本文\n",
    );
    fs.writeFileSync(path.join(cwd, "docs", "b.md"), "# B\n\nb の本文\n");
    const transcript = writeSession(configDir, sid, cwd, answer);
    if (sid === SID_A) {
      // TL のファイルのリンク (Read の行) を 1 つ置く。
      const base = {
        parentUuid: null,
        isSidechain: false,
        sessionId: sid,
        cwd,
      };
      fs.appendFileSync(
        transcript,
        row({
          ...base,
          uuid: "e2ea0000-0000-4000-8000-00000000e001",
          timestamp: "2026-12-03T00:40:00.000Z",
          type: "assistant",
          message: {
            model: "claude-opus-5-5",
            role: "assistant",
            stop_reason: "tool_use",
            usage: { input_tokens: 1, output_tokens: 1 },
            content: [
              {
                type: "tool_use",
                id: "toolu_e2e_read",
                name: "Read",
                input: { file_path: path.join(cwd, "README.md") },
              },
            ],
          },
        }) +
          row({
            ...base,
            uuid: "e2ea0000-0000-4000-8000-00000000e002",
            timestamp: "2026-12-03T00:40:01.000Z",
            type: "user",
            message: {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "toolu_e2e_read",
                  content: "1\t# README",
                },
              ],
            },
          }),
      );
      const subagents = path.join(path.dirname(transcript), sid, "subagents");
      fs.mkdirSync(subagents, { recursive: true });
      fs.writeFileSync(
        path.join(subagents, `agent-${AGENT_ID}.meta.json`),
        JSON.stringify({
          agentType: "general-purpose",
          description: "調べ物の worker",
        }),
      );
      fs.writeFileSync(
        path.join(subagents, `agent-${AGENT_ID}.jsonl`),
        row({
          parentUuid: null,
          isSidechain: true,
          sessionId: sid,
          agentId: AGENT_ID,
          cwd,
          uuid: "e2ea0000-0000-4000-8000-00000000f001",
          timestamp: "2026-12-03T00:30:00.000Z",
          type: "user",
          message: { role: "user", content: "サブエージェントへの指示" },
        }),
      );
    }
    sessions.push(
      await sessionConn({ sock: webui.sock }, sid, {
        cwd,
        transcript_path: transcript,
        config_dir: configDir,
      }),
    );
  }
}, TIMEOUT_MS);
afterAll(async () => {
  for (const s of sessions) await s.end();
  await webui.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** ページの中で navigate / currententrychange を記録する (app の listener より先に足す)。 */
async function installTrace(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const log: unknown[] = [];
    window.__navTrace = log;
    window.navigation.addEventListener("navigate", (e) => {
      const entry: Record<string, unknown> = {
        ev: "navigate",
        type: e.navigationType,
        to:
          new URL(e.destination.url).pathname +
          new URL(e.destination.url).search,
        info: e.info,
        cancelable: e.cancelable,
      };
      log.push(entry);
      // listener の間に microtask が走るので、全 listener の後に読むには task を 1 つ挟む。
      setTimeout(() => {
        entry.prevented = e.defaultPrevented;
      }, 0);
    });
    window.navigation.addEventListener("currententrychange", (e) => {
      log.push({
        ev: "entrychange",
        type: e.navigationType,
        now: location.pathname + location.search,
        index: window.navigation.currentEntry?.index,
        length: window.navigation.entries().length,
      });
    });
  });
}

/** URL と遷移が落ち着くまで待つ: transition が無く、URL が 20 フレーム続けて同じ。 */
async function settle(page: Page): Promise<void> {
  await page.waitForFunction(
    () => {
      const w = window;
      const url = location.href;
      if (window.navigation.transition !== null) {
        w.__settle = { url, n: 0 };
        return false;
      }
      if (w.__settle?.url !== url) {
        w.__settle = { url, n: 0 };
        return false;
      }
      w.__settle.n += 1;
      return w.__settle.n >= 20;
    },
    undefined,
    { polling: "raf", timeout: SETTLE_MS },
  );
}

interface Snapshot {
  step: string;
  url: string;
  index: number;
  length: number;
  entries: string[];
  screen: Record<string, unknown>;
  trace: unknown[];
}

async function snapshot(page: Page, step: string): Promise<Snapshot> {
  await settle(page);
  const data = await page.evaluate(() => {
    const visible = (sel: string): Element | null => {
      const el = document.querySelector(sel);
      return el !== null && el.getClientRects().length > 0 ? el : null;
    };
    const panel = document.querySelector(".session-tab-panel:not([hidden])");
    const visibleAll = (sel: string): Element[] =>
      [...document.querySelectorAll(sel)].filter(
        (el) => el.getClientRects().length > 0,
      );
    const selectedTab = visibleAll("[role=tab][aria-selected=true]").find(
      (el) => /^\/s\//.test(el.getAttribute("href") ?? ""),
    );
    const trace = window.__navTrace?.splice(0) ?? [];
    return {
      url: location.pathname + location.search + location.hash,
      index: window.navigation.currentEntry?.index ?? -1,
      length: window.navigation.entries().length,
      entries: window.navigation.entries().map((e) => {
        const u = new URL(e.url ?? "about:blank");
        return u.pathname + u.search;
      }),
      screen: {
        tab: selectedTab?.textContent ?? null,
        panelClass: panel?.className ?? null,
        agentHeader: visible(".tl-agent-header-back") !== null,
        fileSelected:
          visibleAll(".tree-selected")[0]?.textContent?.trim() ?? null,
        viewerText:
          visibleAll(".viewer-preview, .viewer-body")[0]
            ?.textContent?.trim()
            .slice(0, 20) ?? null,
        sidebarToggle: document
          .querySelector("#menu-toggle")
          ?.getAttribute("aria-pressed"),
        agentListVisible:
          visible(".session-tab-panel:not([hidden]) .timeline-pane-tree") !==
          null,
        layoutScroll: (() => {
          const l = document.querySelector("#layout");
          return l === null
            ? null
            : `${String(Math.round(l.scrollLeft))}/${String(l.scrollWidth - l.clientWidth)}`;
        })(),
        searchPanel: document
          .querySelector("#session-search-toggle")
          ?.getAttribute("aria-pressed"),
        canGoBack: window.navigation.canGoBack,
      },
      trace,
    };
  });
  const snap = { step, ...data };
  console.log(`NAVLOG ${JSON.stringify(snap)}`);
  return snap;
}

/** 押す。WebKit は画面が消えている / ロックされている間はポインタの click がページに届かない (packages/webui/e2e/screen.ts) ので、要素の click() で押す。どちらも同じ click の既定動作 (リンクなら navigate) を起こす。 */
async function press(
  page: Page,
  engineName: string,
  selector: string,
): Promise<void> {
  const target = page.locator(selector).first();
  await target.waitFor({ timeout: SETTLE_MS });
  if (engineName === "webkit") await target.evaluate(clickElement);
  else await target.click();
}

for (const engine of BROWSERS) {
  describe(`history audit in ${engine.name()}`, () => {
    let browser: Browser;
    let page: Page;
    const name = engine.name();
    beforeAll(async () => {
      browser = await engine.launch();
    }, TIMEOUT_MS);
    afterAll(async () => {
      await browser.close();
    });

    test(
      "the main flow, then back to the start",
      async () => {
        page = await browser.newPage({
          viewport: { width: 1400, height: 900 },
        });
        await installTrace(page);
        const log: Snapshot[] = [];
        const inView = ".session-tab-panel:not([hidden])";
        await page.goto(webui.url);
        log.push(await snapshot(page, "0 open /"));

        // 1. セッション A を sidebar から開く
        await press(page, name, `a.session-main-link[href="/s/${SID_A}"]`);
        await page
          .getByText("A の答え 11")
          .first()
          .waitFor({ timeout: SETTLE_MS });
        log.push(await snapshot(page, "1 open session A (sidebar link)"));

        // 2. TL のメッセージを押して位置を選ぶ
        await press(
          page,
          name,
          `${inView} [data-timeline-uuid="${SID_A.slice(0, 24)}000000000011"]`,
        );
        log.push(await snapshot(page, "2 click a TL message (position)"));

        // 3. Files タブ
        await press(page, name, `a[role=tab][href="/s/${SID_A}/files"]`);
        log.push(await snapshot(page, "3 tab Files"));

        // 4. ファイルを開く (README.md)
        await press(
          page,
          name,
          `${inView} button.tree-dir[aria-expanded=false]`,
        );
        await press(page, name, `${inView} a.tree-file[href*="README.md"]`);
        await page
          .getByText("readme の本文")
          .first()
          .waitFor({ timeout: SETTLE_MS });
        log.push(await snapshot(page, "4 open file README.md"));

        // 5. 別のファイル (docs/b.md): ディレクトリを開いてから
        await page
          .locator(`${inView} button.tree-dir`)
          .filter({ hasText: "docs" })
          .first()
          .evaluate(clickElement);
        await press(page, name, `${inView} a.tree-file[href*="b.md"]`);
        await page
          .getByText("b の本文")
          .first()
          .waitFor({ timeout: SETTLE_MS });
        log.push(await snapshot(page, "5 open file docs/b.md"));

        // 6. Status タブ
        await press(page, name, `a[role=tab][href="/s/${SID_A}/status"]`);
        log.push(await snapshot(page, "6 tab Status"));

        // 7. Timeline タブ
        await press(page, name, `a[role=tab][href^="/s/${SID_A}/timeline"]`);
        log.push(await snapshot(page, "7 tab Timeline"));

        // 8. サブエージェントの TL
        await press(
          page,
          name,
          `${inView} a.agent-tree-label[href*="${AGENT_ID}"]`,
        );
        await page
          .locator(".tl-agent-header-back")
          .first()
          .waitFor({ timeout: SETTLE_MS });
        log.push(await snapshot(page, "8 open subagent TL (agent list)"));

        // 9. 呼び出し元に戻る (agent の TL の見出しの戻るリンク)
        await press(page, name, ".tl-agent-header-back:visible");
        log.push(await snapshot(page, "9 back to caller (header link)"));

        // 10. sessions を隠す / 出す (並べきれる幅ではメニューのボタン)
        await press(page, name, "#menu-toggle");
        log.push(await snapshot(page, "10 hide sessions (menu toggle)"));
        await press(page, name, "#menu-toggle");
        log.push(await snapshot(page, "10b show sessions again"));

        // 11. Session Search のパネルを開く
        await press(page, name, "#session-search-toggle");
        log.push(await snapshot(page, "11 open Session Search panel"));
        await press(page, name, "#session-search-toggle");
        log.push(
          await snapshot(page, "11b close Session Search panel (toggle)"),
        );
        await press(page, name, "#session-search-toggle");
        log.push(await snapshot(page, "11c open Session Search panel again"));

        // 12. 別のセッション B (sidebar)
        await press(page, name, `a.session-main-link[href="/s/${SID_B}"]`);
        await page
          .getByText("B の答え 11")
          .first()
          .waitFor({ timeout: SETTLE_MS });
        log.push(await snapshot(page, "12 open session B (sidebar link)"));

        // 13. セッション A に戻る (sidebar、recent の復元)
        await press(page, name, `a.session-main-link[href="/s/${SID_A}"]`);
        log.push(
          await snapshot(page, "13 open session A again (sidebar link)"),
        );

        // 戻るボタン (ヘッダの ←) を押せなくなるまで
        for (let i = 1; i <= 20; i += 1) {
          if (await page.locator("#app-back").isDisabled()) break;
          await press(page, name, "#app-back");
          log.push(await snapshot(page, `back ${String(i)}`));
          // agent の TL に戻った時、見出しが出るまでの時間 (出なければ null)
          if (page.url().includes("/agent/")) {
            const t0 = Date.now();
            const shown = await page
              .locator(".tl-agent-header-back:visible")
              .first()
              .waitFor({ timeout: 5_000 })
              .then(() => Date.now() - t0)
              .catch(() => null);
            console.log(
              `NAVLOG ${JSON.stringify({ step: `back ${String(i)} agent header after ms`, shown })}`,
            );
          }
        }
        // 進むで最後まで
        for (let i = 1; i <= 20; i += 1) {
          if (await page.locator("#app-forward").isDisabled()) break;
          await press(page, name, "#app-forward");
          log.push(await snapshot(page, `forward ${String(i)}`));
        }
        expect(log.length).toBeGreaterThan(5);
        await page.close();
      },
      TIMEOUT_MS,
    );

    // TL のファイルのリンク (Read の行) から Files へ移り、戻る。
    test(
      "a file link in the Timeline, then back",
      async () => {
        page = await browser.newPage({
          viewport: { width: 1400, height: 900 },
        });
        await installTrace(page);
        await page.goto(`${webui.url}s/${SID_A}/timeline/head`);
        await page
          .getByText("A の答え 11")
          .first()
          .waitFor({ timeout: SETTLE_MS });
        await press(page, name, `a.session-main-link[href="/s/${SID_B}"]`);
        await page
          .getByText("B の答え 11")
          .first()
          .waitFor({ timeout: SETTLE_MS });
        await press(page, name, `a.session-main-link[href="/s/${SID_A}"]`);
        await snapshot(page, "F0 B then A (TL)");
        // 道具の行はまとめの fold (tl-fold-group) の中にあり、本文は開いた時に描かれる。
        const group = page
          .locator(
            ".session-tab-panel:not([hidden]) details.tl-fold-group > summary",
          )
          .last();
        await group.waitFor({ state: "attached", timeout: SETTLE_MS });
        await group.evaluate(clickElement);
        const fold = page
          .locator(
            ".session-tab-panel:not([hidden]) details.tl-file-tool-fold > summary",
          )
          .first();
        await fold.waitFor({ state: "attached", timeout: SETTLE_MS });
        await fold.evaluate(clickElement);
        const link = page
          .locator(".session-tab-panel:not([hidden]) a.tl-file-tool-path")
          .first();
        await link.waitFor({ state: "attached", timeout: SETTLE_MS });
        await link.evaluate(clickElement);
        await snapshot(page, "F1 click the file link in the TL (Read)");
        await press(page, name, "#app-back");
        await snapshot(page, "F2 back button");
        await page.close();
      },
      TIMEOUT_MS,
    );

    // 消えたセッションの entry へ戻る: C を開いてから A へ移り、C の接続を切ってリロードし、戻るを押す。
    test(
      "back to an entry of a session that is gone, after a reload",
      async () => {
        const sidC = `e2ea0000-0000-4000-8000-0000000000c${name === "webkit" ? "2" : "1"}`;
        const configDir = path.join(webui.home, ".claude-e2e");
        const cwd = path.join(dir, sidC.slice(-2));
        fs.mkdirSync(cwd, { recursive: true });
        const transcript = writeSession(configDir, sidC, cwd, "C の答え");
        const conn = await sessionConn({ sock: webui.sock }, sidC, {
          cwd,
          transcript_path: transcript,
          config_dir: configDir,
        });
        page = await browser.newPage({
          viewport: { width: 1400, height: 900 },
        });
        await installTrace(page);
        await page.goto(`${webui.url}s/${sidC}/timeline/head`);
        await page
          .getByText("C の答え 11")
          .first()
          .waitFor({ timeout: SETTLE_MS });
        await snapshot(page, "G0 open session C");
        await press(page, name, `a.session-main-link[href="/s/${SID_A}"]`);
        await page
          .getByText("A の答え 11")
          .first()
          .waitFor({ timeout: SETTLE_MS });
        await snapshot(page, "G1 open session A");
        await conn.end();
        await page
          .locator(`a.session-main-link[href="/s/${sidC}"]`)
          .waitFor({ state: "detached", timeout: SETTLE_MS })
          .catch(() => {});
        await snapshot(page, "G2 session C disconnected");
        await page.reload();
        await page
          .getByText("A の答え 11")
          .first()
          .waitFor({ timeout: SETTLE_MS });
        await snapshot(page, "G3 reload");
        await press(page, name, "#app-back");
        await snapshot(page, "G4 back button");
        await page.close();
      },
      TIMEOUT_MS,
    );

    // スマホの幅: sessions を横スクロールで隠し、サブエージェントの TL から見出しのリンクで戻る (並行して調べている bug の経路)。
    test(
      "phone width: hide sessions, subagent TL, back to caller",
      async () => {
        page = await browser.newPage({ viewport: { width: 390, height: 844 } });
        await installTrace(page);
        const inView = ".session-tab-panel:not([hidden])";
        await page.goto(`${webui.url}s/${SID_A}/timeline/head`);
        await page
          .getByText("A の答え 11")
          .first()
          .waitFor({ timeout: SETTLE_MS });
        await snapshot(page, "P0 open session A TL (phone)");
        await page.evaluate(() => {
          const layout = document.querySelector("#layout");
          if (layout) layout.scrollLeft = layout.scrollWidth;
        });
        await snapshot(page, "P1 hide sessions (scroll #layout to the end)");
        if (
          (await page
            .locator(`${inView} .timeline-pane-tree a.agent-tree-label`)
            .count()) === 0 ||
          !(await page
            .locator(`${inView} a.agent-tree-label`)
            .first()
            .isVisible())
        ) {
          await press(
            page,
            name,
            "button.pane-tree-toggle:not([disabled]):visible",
          );
          await snapshot(page, "P1b show the agent list (pane-tree-toggle)");
        }
        await press(
          page,
          name,
          `${inView} a.agent-tree-label[href*="${AGENT_ID}"]`,
        );
        await page
          .locator(".tl-agent-header-back")
          .first()
          .waitFor({ timeout: SETTLE_MS });
        await snapshot(page, "P2 open subagent TL");
        await press(page, name, ".tl-agent-header-back:visible");
        await snapshot(page, "P3 back to caller (header link)");
        await press(page, name, "#app-back");
        await snapshot(page, "P4 back button");
        await press(page, name, "#app-back");
        await snapshot(page, "P5 back button");
        await page.close();
      },
      TIMEOUT_MS,
    );
  });
}
