import { expect, test } from "@playwright/test";
import {
  at,
  base,
  origin,
  project,
  response,
  serveWorkspace,
  shots,
  staticHash,
  thread,
} from "./shot-fixture.ts";

test.use({
  browserName: "firefox",
  launchOptions: process.env.FIREFOX_BIN ? { executablePath: process.env.FIREFOX_BIN } : {},
  colorScheme: "light",
});
for (const width of [1440, 390])
  test(`記憶管理の閲覧と削除 ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    const secure = origin.replace("http:", "https:");
    const coord = thread("coord", "調整役", "idle");
    const service = { running: true, generation: "a", updateAvailable: false };
    const memory = base + "/memory";
    const topic = "review";
    const detail = memory + "/" + topic;
    const topics = [{ topic, description: "レビューの進め方", at }];
    const responses = {
      "/api/system": { staticHash, web: service, hub: service },
      "/api/models": { agents: [] },
      [base + "/inbox"]: {
        threads: [coord],
        hub: service,
        replies: [],
        coordinator: { agent: "codex", model: null, effort: null },
      },
      [base + "/threads/coord"]: response(coord, []),
      [base + "/diagnostics"]: null,
      [base + "/files"]: { files: [] },
      [base + "/decisions/summary"]: {
        counts: { total: 0, ask: 0, delivery: 0, stop: 0 },
        cursor: 0,
      },
      [memory]: { topics },
      [detail]: {
        topic,
        version: "v1",
        body: "## レビューの進め方\n\n変更の目的と **確認結果** を最初にまとめます。\n\n- 関連するテストを実行する\n- 画面の変更には画像を添える",
        proposals: [1],
        cards: [],
      },
      [detail + "/delete-challenge"]: {
        challenge: "AQ",
        rpId: "casm.local",
        allowCredentials: [{ type: "public-key", id: "AQ" }],
      },
    };
    await page.addInitScript(() => {
      document.addEventListener("securitypolicyviolation", (e) =>
        console.error("CSP", e.violatedDirective),
      );
      Object.defineProperty(navigator.credentials, "get", {
        value: async () => {
          const bytes = new Uint8Array([1]).buffer;
          return Object.create(PublicKeyCredential.prototype, {
            id: { value: "AQ" },
            response: {
              value: Object.create(AuthenticatorAssertionResponse.prototype, {
                clientDataJSON: { value: bytes },
                authenticatorData: { value: bytes },
                signature: { value: bytes },
              }),
            },
          });
        },
      });
    });
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("console", (m) => {
      if (/CSP|Content.Security.Policy/i.test(m.text())) errors.push(m.text());
    });
    await serveWorkspace(page, responses, secure);
    let attempts = 0;
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/memory/review/delete", async (route) => {
      expect(route.request().postDataJSON().credential.id).toBe("AQ");
      if (++attempts === 1)
        return route.fulfill({ status: 400, json: { error: "確認に失敗しました" } });
      await waiting;
      topics.pop();
      return route.fulfill({ json: { topic } });
    });
    await page.goto(secure + "/#/p/" + project);
    if (width === 390) await page.getByRole("tab", { name: /スレッド一覧/ }).click();
    const entry = page.getByRole("button", { name: /記憶管理/ });
    await entry.click();
    const drawer = page.getByRole("dialog", { name: "記憶と棚" });
    const button = (name: string) => drawer.getByRole("button", { name, exact: true });
    async function capture(name: string) {
      expect(
        await page.evaluate(() =>
          [
            document.documentElement,
            document.body,
            ...document.querySelectorAll<HTMLElement>(
              ".library,.library-list,.library-reader,.memory-confirm",
            ),
          ].every((el) => el.scrollWidth <= el.clientWidth),
        ),
      ).toBe(true);
      if (process.env.CASM_CAPTURE_MEMORY_SHOTS)
        await page.screenshot({ path: new URL(`memory-${name}-${width}.png`, shots).pathname });
    }
    await expect(drawer.getByRole("tab", { name: /記憶.*1/ })).toBeVisible();
    await capture("list");
    await drawer.getByRole("button", { name: /review.*レビュー/ }).click();
    await expect(drawer.locator(".library-markdown strong")).toHaveText("確認結果");
    await capture("reader");
    await button("削除").click();
    await expect(drawer.getByText(/未反映の提案 1 件も却下/)).toBeVisible();
    await capture("confirm");
    await button("キャンセル").click();
    expect(attempts).toBe(0);
    await button("削除").click();
    await button("passkey で削除").click();
    await expect(drawer.getByRole("alert")).toContainText("確認に失敗しました");
    await button("passkey で削除").click();
    await expect(button("削除中…")).toBeDisabled();
    release();
    await expect(drawer.getByText("まだ記録された記憶はありません。")).toBeVisible();
    await expect(drawer.getByRole("tab", { name: /記憶.*0/ })).toBeVisible();
    await button("閉じる").click();
    await expect(drawer).toBeHidden();
    await expect(entry).toContainText("0");
    expect(errors).toEqual([]);
  });
