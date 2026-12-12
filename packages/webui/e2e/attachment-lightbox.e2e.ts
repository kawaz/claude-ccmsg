// The image lightbox opened from an attachment's chip in the boxes a body is
// written in (the main tab and the comment tab of the session's input), in a
// real browser, Chromium and WebKit:
//
// - Esc closes the lightbox alone: the box stays open with its text and its
//   attachment, and the focus goes back into the box.
// - Esc once more closes the box, as it does with no lightbox.
// - A tap on the image and × (tapped or by the keyboard) close the lightbox
//   alone too: the box stays open with its text and its attachment.
//
// The image is attached by the paste button (📋) with a PNG on the browser's
// own clipboard. The session is the test's own: a hello on the daemon's
// socket, with a transcript the test wrote in a config dir under the daemon's
// HOME. Nothing reaches a Claude Code session.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Browser, BrowserContext, Locator, Page } from "playwright";
import { shortTmpDir } from "../../testkit/src/tmp.ts";
import {
  assistantContentRow,
  line,
  textBlock,
  userContentRow,
} from "../../protocol/test/transcript-rows.ts";
import { attachmentDir } from "../../daemon/src/attachment.ts";
import { sessionConn, type TestClient } from "../../daemon/test/helpers.ts";
import { BROWSERS, E2E_TIMEOUT_MS, skipsEngine, startWebui, type Webui } from "./harness.ts";

const SID = "e2e66000-0000-4000-8000-000000000001";
const id = (k: number) => `e2e66000-0000-4000-8000-${String(k).padStart(12, "0")}`;

let dir: string;
let webui: Webui;
let session: TestClient;

beforeAll(async () => {
  dir = shortTmpDir("ccmsg-e2e-lightbox-");
  webui = await startWebui();
  const cwd = path.join(dir, "repo");
  fs.mkdirSync(cwd);
  const configDir = path.join(webui.home, ".claude-e2e");
  const transcript = path.join(configDir, "projects", "-e2e", `${SID}.jsonl`);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  const head = { sessionId: SID, cwd };
  fs.writeFileSync(
    transcript,
    [
      userContentRow("質問 1", { ...head, uuid: id(1), timestamp: "2020-01-01T00:00:01.000Z" }),
      assistantContentRow([textBlock("答え 1")], {
        ...head,
        uuid: id(2),
        timestamp: "2020-01-01T00:00:02.000Z",
      }),
    ]
      .map((r) => `${line(r)}\n`)
      .join(""),
  );
  session = await sessionConn({ sock: webui.sock }, SID, {
    cwd,
    transcript_path: transcript,
    config_dir: configDir,
  });
}, E2E_TIMEOUT_MS);

afterAll(async () => {
  await session.end();
  await webui.stop();
  fs.rmSync(dir, { recursive: true, force: true });
  // Where POST /attachment put the uploads (the daemon's TMPDIR is the run's).
  fs.rmSync(path.dirname(attachmentDir()), { recursive: true, force: true });
});

/** Put a PNG image alone on the browser's clipboard. */
async function copyImage(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 2;
    canvas.height = 2;
    const blob = await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((b) => (b === null ? reject(new Error("no image")) : resolve(b)), "image/png"),
    );
    await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
  });
}

/** Empty `box`: the comment tab keeps what was written on its target (the
 * text and the attachments) when the input closes, and the next test opens
 * it on the same target again. */
async function emptyBox(box: Locator, textarea: Locator): Promise<void> {
  const remove = box.locator(".composer-attachment-remove");
  while ((await remove.count()) > 0) await remove.first().click();
  await textarea.fill("");
  await textarea.focus();
}

/** Whether the focus is within `box`. */
async function focusWithin(box: Locator): Promise<boolean> {
  return box.evaluate((el) => el.contains(document.activeElement));
}

for (const engine of BROWSERS) {
  describe.skipIf(skipsEngine(engine))(
    `the lightbox of an attachment's chip, in ${engine.name()}`,
    () => {
      let browser: Browser;
      let context: BrowserContext;
      let page: Page;
      beforeAll(async () => {
        browser = await engine.launch();
        context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
        // WebKit has no clipboard-write to give: its write needs none.
        await context.grantPermissions(
          engine.name() === "chromium" ? ["clipboard-read", "clipboard-write"] : ["clipboard-read"],
          { origin: new URL(webui.url).origin },
        );
        page = await context.newPage();
        await page.goto(`${webui.url}s/${SID}/timeline/head`);
        await page.locator(".tl-bubble-right").filter({ hasText: "質問 1" }).waitFor();
      }, E2E_TIMEOUT_MS);
      afterAll(async () => {
        await browser.close();
      });

      /** Type "ab" into `textarea`, attach an image by 📋, open the lightbox
       * from its chip, press Esc, and check that the lightbox alone closed;
       * then Esc once more closes `box`. */
      async function escClosesTheLightboxAlone(box: Locator, textarea: Locator): Promise<void> {
        await emptyBox(box, textarea);
        await page.keyboard.type("ab");
        await copyImage(page);
        await box.getByRole("button", { name: "貼り付け方を選ぶ" }).click();
        const chip = box.locator("a.composer-attachment-label").filter({ hasText: "pasted.png" });
        await chip.waitFor();
        const value = await textarea.inputValue();
        expect(value).toMatch(/^ab\[FILE\d+\]$/);

        await chip.click();
        const lightbox = page.getByRole("dialog", { name: "画像プレビュー" });
        await lightbox.waitFor();
        // The focus is on the lightbox itself, not on its × (no focus ring).
        expect(await lightbox.evaluate((el) => document.activeElement === el)).toBe(true);
        await page.keyboard.press("Escape");
        await lightbox.waitFor({ state: "detached" });
        expect(await box.count()).toBe(1);
        expect(await box.isVisible()).toBe(true);
        expect(await textarea.inputValue()).toBe(value);
        expect(await chip.count()).toBe(1);
        expect(await focusWithin(box)).toBe(true);

        await page.keyboard.press("Escape");
        await box.waitFor({ state: "hidden" });
      }

      test(
        "the FAB's box: Esc closes the lightbox alone, the next Esc the box",
        async () => {
          await page.locator(".session-input-fab").click();
          const box = page.getByRole("dialog", { name: "セッションへの入力" });
          await escClosesTheLightboxAlone(box, box.locator(".session-input-textarea"));
        },
        E2E_TIMEOUT_MS,
      );

      /** Type "ab" into `textarea`, attach an image by 📋, open the lightbox
       * from its chip, and close it by a tap on the image, by ×, and by × from
       * the keyboard: each time the lightbox alone closes, `box` staying open with its text and
       * its attachment. Then Esc closes `box`. */
      async function tapAndXCloseTheLightboxAlone(box: Locator, textarea: Locator): Promise<void> {
        await emptyBox(box, textarea);
        await page.keyboard.type("ab");
        await copyImage(page);
        await box.getByRole("button", { name: "貼り付け方を選ぶ" }).click();
        const chip = box.locator("a.composer-attachment-label").filter({ hasText: "pasted.png" });
        await chip.waitFor();
        const value = await textarea.inputValue();
        expect(value).toMatch(/^ab\[FILE\d+\]$/);
        const lightbox = page.getByRole("dialog", { name: "画像プレビュー" });

        await chip.click();
        await lightbox.locator(".image-lightbox-img").click();
        await lightbox.waitFor({ state: "detached" });
        expect(await box.isVisible()).toBe(true);
        expect(await textarea.inputValue()).toBe(value);
        expect(await chip.count()).toBe(1);

        await chip.click();
        await lightbox.getByRole("button", { name: "閉じる" }).click();
        await lightbox.waitFor({ state: "detached" });
        expect(await box.isVisible()).toBe(true);
        expect(await textarea.inputValue()).toBe(value);
        expect(await chip.count()).toBe(1);
        expect(await focusWithin(box)).toBe(true);

        // × by the keyboard: a click with no press of a pointer before it.
        await chip.click();
        await lightbox.getByRole("button", { name: "閉じる" }).focus();
        await page.keyboard.press("Enter");
        await lightbox.waitFor({ state: "detached" });
        expect(await box.isVisible()).toBe(true);
        expect(await textarea.inputValue()).toBe(value);
        expect(await chip.count()).toBe(1);
        expect(await focusWithin(box)).toBe(true);

        await page.keyboard.press("Escape");
        await box.waitFor({ state: "hidden" });
      }

      test(
        "the FAB's box: a tap on the image and × close the lightbox alone, the box staying open",
        async () => {
          await page.locator(".session-input-fab").click();
          const box = page.getByRole("dialog", { name: "セッションへの入力" });
          await tapAndXCloseTheLightboxAlone(box, box.locator(".session-input-textarea"));
        },
        E2E_TIMEOUT_MS,
      );

      /** The session's input opened on its comment tab by the response's
       * 返信, and the tab's text. */
      async function openCommentTab(): Promise<{ box: Locator; textarea: Locator }> {
        await page.locator(".tl-bubble-assistant").getByRole("button", { name: "返信" }).click();
        const box = page.getByRole("dialog", { name: "セッションへの入力" });
        const textarea = box.getByRole("textbox", { name: "コメントの本文" });
        await textarea.waitFor();
        return { box, textarea };
      }

      test(
        "the comment tab: a tap on the image and × close the lightbox alone, the input staying open",
        async () => {
          const { box, textarea } = await openCommentTab();
          await tapAndXCloseTheLightboxAlone(box, textarea);
        },
        E2E_TIMEOUT_MS,
      );

      test(
        "the comment tab: Esc closes the lightbox alone, the next Esc the input",
        async () => {
          const { box, textarea } = await openCommentTab();
          await escClosesTheLightboxAlone(box, textarea);
        },
        E2E_TIMEOUT_MS,
      );
    },
  );
}
