import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import { append, initProject } from "../../src/project/store.ts";
import { createWebHandler } from "../../src/project/web/server.ts";
import { webJson } from "../project-helpers.ts";
import {
  base,
  origin,
  project,
  serveWorkspace,
  shots,
  staticHash,
  thread,
} from "./shot-fixture.ts";

test.use({
  browserName: process.env.CASM_TEST_CHROMIUM ? "chromium" : "firefox",
  launchOptions:
    !process.env.CASM_TEST_CHROMIUM && process.env.FIREFOX_BIN
      ? { executablePath: process.env.FIREFOX_BIN }
      : {},
  hasTouch: true,
  colorScheme: "light",
});

const worker = "t-0000000a";
const secure = origin.replace("http:", "https:");
const sourceText = "見出しの色を確認しました。";
const text = "本文の配色も確認してください。";
const original = "ボタンの余白も見てください。";

async function fixture(page: Page, info: TestInfo, target = "coord", proxy = false) {
  const dir = info.outputPath("state");
  const repo = info.outputPath("repo");
  await mkdir(repo, { recursive: true });
  initProject(dir, { name: project, repo, coordinator: "codex" });
  const views = [thread("coord", "調整役", "idle"), thread(worker, "配色の確認", "idle")];
  for (const view of views)
    append(dir, project, {
      kind: "thread.created",
      thread: view.thread,
      title: view.title,
      awaitingBase: view.thread === worker,
      origin: "human",
      agent: "codex",
    });
  const source = append(dir, project, {
    kind: target === "coord" ? "reply" : "post",
    thread: target,
    origin: "agent",
    text: sourceText,
  });
  const message = append(dir, project, {
    kind: "message",
    thread: target,
    text,
    replyTo: source.seq,
    ...(proxy
      ? { origin: "agent" as const, vouched: true, from: "codex:local" }
      : { origin: "human" as const }),
  });
  const server = createServer(
    await createWebHandler(dir, {
      host: "hub.test",
      owner: "owner",
      port: 0,
      httpsPort: 443,
      notify: { ntfy: null },
    }),
  );
  const service = { running: true, generation: "a", updateAvailable: false, gitHead: null };
  await serveWorkspace(
    page,
    {
      "/api/system": { staticHash, web: service, hub: service },
      [base + "/inbox"]: {
        threads: views,
        replies: [],
        hub: service,
        coordinator: { agent: "codex", model: null, effort: null },
      },
      [base + "/diagnostics"]: null,
      [base + "/memory"]: { topics: [] },
      [base + "/files"]: { files: [] },
    },
    secure,
  );
  const fetchMessage = base + "/threads/" + target + "/messages/" + message.seq;
  const reads: string[] = [];
  const posts: string[] = [];
  await page.route(/\/threads\/(coord|t-\w+)(?:\?|\/messages\/|\/events\?)/, async (route) => {
    const { pathname, search } = new URL(route.request().url());
    const post = route.request().method() === "POST";
    (post ? posts : reads).push(pathname + search);
    await route.fulfill({ json: await webJson(server, pathname + search, post ? {} : undefined) });
  });
  await page.addInitScript(() => {
    const Native = window.EventSource;
    window.EventSource = class extends Native {
      constructor(url: string | URL) {
        super(url);
        if (!String(url).startsWith("/api/p/")) return;
        this.close();
        window.addEventListener("fixture-queue", (event) =>
          this.dispatchEvent(new MessageEvent("queue", { data: (event as CustomEvent).detail })),
        );
        window.addEventListener("fixture-change", () => this.dispatchEvent(new Event("changed")));
      }
    };
  });
  await page.goto(secure + "/#/p/" + project + (target === "coord" ? "" : "/t/" + target));
  const pane = page.locator(target === "coord" ? ".pane-main" : ".pane-sub");
  const row = pane.locator(`[data-seq="${message.seq}"]`);
  const promote = row.getByRole("button", { name: "割り込みに変更" });
  const withdraw = row.getByRole("button", { name: "編集欄に戻す" });
  await expect(withdraw).toBeVisible();
  return {
    pane,
    row,
    promote,
    withdraw,
    box: pane.getByRole("textbox"),
    reads,
    posts,
    fetchMessage,
    dir,
    message,
    source,
    server,
  };
}

async function fit(page: Page) {
  const root = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  expect(root).toBe(0);
  for (const group of await page.locator(".queue-actions:visible, .draft-choices:visible").all())
    expect(await group.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
}

async function shot(page: Page, name: string) {
  if (process.env.CASM_CAPTURE_QUEUE_SHOTS)
    await page.screenshot({
      path: new URL("queue-" + name + ".png", shots).pathname,
      animations: "disabled",
    });
}

for (const target of ["coord", worker]) {
  for (const proxy of [false, true]) {
    const width = proxy ? 390 : 360;
    test(`${target} ${proxy ? "代理投稿" : "本人投稿"}を割り込みに変更し、引用とともに取り戻す (${width}px)`, async ({
      page,
    }, info) => {
      await page.setViewportSize({ width, height: 844 });
      const { pane, row, promote, withdraw, box, source, reads, posts, fetchMessage } =
        await fixture(page, info, target, proxy);
      await expect(row).toContainText(proxy ? "外部エージェント（Codex）" : "あなた");
      await expect(row.getByRole("button", { name: "返信", exact: true })).toHaveCount(0);
      await expect(promote).toBeInViewport();
      expect(
        await box.evaluate((el) => parseFloat(getComputedStyle(el).fontSize)),
      ).toBeGreaterThanOrEqual(16);
      await fit(page);
      if (target === "coord" && !proxy) await shot(page, "actions-360");
      await promote.click();
      await expect(promote).toHaveCount(0);
      await expect(row).toContainText("割り込みの届け待ち");
      await box.fill(original);
      await withdraw.click();
      const group = pane.getByRole("group", { name: "編集欄に残す本文" });
      await expect(row).toHaveCount(0);
      await expect(box).toHaveValue(text + "\n" + original);
      await expect(group.getByRole("button", { name: "連結のまま" })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      await expect(pane.locator(".reply-preview")).toContainText(sourceText);
      await fit(page);
      if (target === worker && proxy) await shot(page, "draft-390");
      await group.getByRole("button", { name: "元の下書きだけ" }).click();
      await expect(box).toHaveValue(original);
      await expect(pane.locator(".reply-preview")).toHaveCount(0);
      await group.getByRole("button", { name: "取り戻した文だけ" }).click();
      await expect(box).toHaveValue(text);
      await expect(pane.locator(".reply-preview")).toContainText("返信元 #" + source.seq);
      await group.getByRole("button", { name: "連結のまま" }).click();
      await expect(box).toHaveValue(text + "\n" + original);
      await box.fill(text + "\n" + original + " 続き");
      await expect(group).toHaveCount(0);
      const detail = pane.getByLabel("詳細ログを表示");
      await detail.check();
      await expect(row).toContainText("取り下げ済み");
      await expect(row).toContainText(text);
      await expect(pane.getByText("message.withdrawn", { exact: true })).toBeVisible();
      await fit(page);
      if (target === "coord" && proxy) await shot(page, "history-390");
      await detail.uncheck();
      await expect(row).toHaveCount(0);
      expect(reads.some((path) => path.includes("detail=1"))).toBe(true);
      expect(posts).toEqual([fetchMessage + "/promote", fetchMessage + "/withdraw"]);
    });
  }
}

test("配達開始との競合では二重押下を防ぎ、応答待ちに編集した下書きも保つ", async ({
  page,
}, info) => {
  const { pane, box, row, promote, withdraw, fetchMessage, dir, message, reads } = await fixture(
    page,
    info,
  );
  await box.fill(original);
  const held = Promise.withResolvers<void>();
  let requests = 0;
  await page.route("**" + fetchMessage + "/withdraw", async (route) => {
    requests++;
    await held.promise;
    append(dir, project, {
      kind: "delivered",
      thread: "coord",
      origin: "hub",
      seqs: [message.seq],
    });
    await route.fulfill({ status: 409, json: { error: "Queue conflict: delivered" } });
  });
  try {
    await withdraw.evaluate((el: HTMLButtonElement) => {
      el.click();
      el.click();
    });
    const busy = row.getByRole("button", { name: "取り戻し中…" });
    await expect(busy).toBeDisabled();
    await expect(busy).toHaveAttribute("aria-busy", "true");
    await expect(promote).toBeDisabled();
    await box.fill(original + " 続き");
  } finally {
    held.resolve();
  }
  await expect(page.getByText("投稿の状態を確認しました。配達済みです")).toBeVisible();
  expect(reads).toContain(fetchMessage);
  expect(requests).toBe(1);
  await expect(box).toHaveValue(original + " 続き");
  await expect(row).toContainText(text);
  await expect(row.getByRole("group", { name: "届け待ちの投稿" })).toHaveCount(0);
  await expect(pane.locator(".draft-choices")).toHaveCount(0);
});

test("取り下げ後の応答消失は単件取得で照合し一度だけ復元する", async ({ page }, info) => {
  const { box, row, withdraw, fetchMessage, server, reads } = await fixture(page, info);
  await box.fill(original);
  await page.route("**" + fetchMessage + "/withdraw", async (route) => {
    await webJson(server, fetchMessage + "/withdraw", {});
    await route.abort();
  });
  await withdraw.click();
  await expect(box).toHaveValue(text + "\n" + original);
  await expect(row).toHaveCount(0);
  expect(reads).toContain(fetchMessage);
});

test("queue 通知と履歴差分が元の投稿を更新する", async ({ page }, info) => {
  const { row, promote, withdraw, dir, message, fetchMessage, server, reads, box } = await fixture(
    page,
    info,
  );
  await box.fill(original);
  const change = await webJson(server, fetchMessage + "/promote", {});
  await page.evaluate(
    (data) => window.dispatchEvent(new CustomEvent("fixture-queue", { detail: data })),
    JSON.stringify({ messages: [change.message], cursor: change.operationSeq }),
  );
  await expect(promote).toHaveCount(0);
  await expect(withdraw).toBeEnabled();
  await expect(row).toContainText("割り込みの届け待ち");
  append(dir, project, {
    kind: "message.withdrawn",
    origin: "human",
    thread: "coord",
    about: message.seq,
  });
  await page.evaluate(() => window.dispatchEvent(new Event("fixture-change")));
  await expect(row).toHaveCount(0);
  expect(reads.some((path) => path.includes("afterSeq="))).toBe(true);
  await expect(box).toHaveValue(original);
});

test("先に届いた取り下げ通知を、遅い割り込み変更の応答で巻き戻さない", async ({ page }, info) => {
  const { box, row, promote, withdraw, fetchMessage, server } = await fixture(page, info);
  const held = Promise.withResolvers<void>();
  const promoted = Promise.withResolvers<void>();
  await page.route("**" + fetchMessage + "/promote", async (route) => {
    const result = await webJson(server, fetchMessage + "/promote", {});
    promoted.resolve();
    await held.promise;
    await route.fulfill({ json: result });
  });
  await box.fill(original);
  try {
    await promote.click();
    await expect(row.getByRole("button", { name: "変更中…" })).toHaveAttribute("aria-busy", "true");
    await expect(withdraw).toBeDisabled();
    await promoted.promise;
    const result = await webJson(server, fetchMessage + "/withdraw", {});
    await page.evaluate(
      (data) => window.dispatchEvent(new CustomEvent("fixture-queue", { detail: data })),
      JSON.stringify({ cursor: result.operationSeq, messages: [result.message] }),
    );
    await expect(row).toHaveCount(0);
    // Keep the final refresh from masking an incorrect application of the older POST result.
    await page.route(/\/threads\/coord\?afterSeq=/, (route) => route.abort());
  } finally {
    held.resolve();
  }
  await expect(page.getByText("割り込みに変更しました", { exact: true })).toBeVisible();
  await expect(row).toHaveCount(0);
  await expect(box).toHaveValue(original);
});

test("競合後の単件取得に失敗しても履歴の差分で復旧する", async ({ page }, info) => {
  const { row, box, withdraw, message, fetchMessage, dir } = await fixture(page, info);
  await box.fill(original);
  await page.route("**" + fetchMessage + "/withdraw", async (route) => {
    append(dir, project, {
      kind: "queue.claimed",
      origin: "hub",
      thread: "coord",
      seqs: [message.seq],
    });
    await route.fulfill({ status: 409, json: { error: "Queue conflict: delivering" } });
  });
  await page.route("**" + fetchMessage, (route) => route.abort());
  await withdraw.click();
  await expect(page.getByText("応答を確認できなかったため、会話を再取得しました")).toBeVisible();
  await expect(row).toContainText("配達中");
  await expect(row.getByRole("group", { name: "届け待ちの投稿" })).toHaveCount(0);
  await expect(box).toHaveValue(original);
});

test("空の編集欄では引用付き本文を直接復元し、再送直後に別端末で取り下げても送信表示を残さない", async ({
  page,
}, info) => {
  const { pane, box, withdraw, source, server } = await fixture(page, info);
  await withdraw.click();
  await expect(box).toHaveValue(text);
  await expect(pane.locator(".draft-choices")).toHaveCount(0);
  await expect(pane.locator(".reply-preview")).toContainText(sourceText);
  let sent: unknown;
  await page.route("**" + base + "/say", async (route) => {
    sent = route.request().postDataJSON();
    const result = await webJson(server, base + "/say", sent);
    await webJson(server, base + "/threads/coord/messages/" + result.seq + "/withdraw", {});
    await route.fulfill({ json: result });
  });
  await pane.getByRole("button", { name: "調整役に送る" }).click();
  await expect(box).toHaveValue("");
  await expect(pane.locator(".reply-preview")).toHaveCount(0);
  await expect(pane.locator(".msg-bubble").filter({ hasText: text })).toHaveCount(0);
  expect(sent).toEqual({ text, replyTo: source.seq });
});
