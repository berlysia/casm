// Run after build:web with node test/web-ui/phase-one-shots.ts. No listening port is required.
import { chromium, expect, firefox, type Page } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { firefoxJapanese, japanesePages } from "./japanese-locale.ts";
import { join } from "node:path";
import {
  base,
  event,
  origin,
  project,
  response,
  serveWorkspace,
  shots,
  staticHash,
  thread,
  workspace,
} from "./shot-fixture.ts";
const messages = [
  "一覧で選んだスレッドの変更内容を確認したいです。",
  "差分の追加行と削除行の配色を調整しました。右の「差分」で確認できます。",
];
const coord = thread("coord", "調整役", "idle");
const review = thread("t-0000000a", "差分の配色を調整", "review_ready");
const completed = thread("t-0000000b", "一覧の並び順を確認", "done");
const rows = [coord, review, completed];
const projects = [
  { name: project, cards: 0, open: 1, threads: 2, outstanding: ["未納品"] },
  { name: "release-notes", cards: 1, open: 2, threads: 3 },
];
const diff = {
  branch: "ui/diff-colors",
  files: "theme.css | 4 ++--",
  truncated: false,
  patch: [
    "diff --git a/theme.css b/theme.css",
    "--- a/theme.css",
    "+++ b/theme.css",
    "@@ -1,4 +1,4 @@",
    " :root {",
    "-  --added: #eee;",
    "-  --removed: #ddd;",
    "+  --added: #e1f4ec;",
    "+  --removed: #fdeae5;",
    " }",
    "",
  ].join("\n"),
};
async function serve(page: Page) {
  const web = { running: true, generation: "A", gitHead: "426a97b80f5c", updateAvailable: true };
  const system = {
    staticHash,
    web,
    hub: { ...web, gitHead: null, running: false, updateAvailable: false },
  };
  const responses: Record<string, unknown> = {
    "/api/projects": projects,
    "/api/projects/manage": {
      active: projects.map(({ name }) => ({
        name,
        projectId: name,
        revision: 1,
        archivedAt: null,
      })),
      archived: [],
      proposals: [],
      repos: ["/workspace/workspace-ui"],
    },
    "/api/models": {
      agents: [{ agent: "codex", models: [], efforts: [], default: { model: null, effort: null } }],
    },
    [base + "/inbox"]: {
      coordinator: { agent: coord.agent, model: coord.model, effort: coord.effort },
      replies: [],
      threads: rows,
      hub: { running: false },
    },
    [base + "/threads/coord"]: response(coord, [
      event(1, "message", { origin: "human", text: messages[0] }),
      event(2, "reply", { text: messages[1], replyTo: 1 }),
      event(3, "report", { about: completed.thread, state: "done" }),
    ]),
    [base + "/threads/" + review.thread]: {
      ...response(review, [
        event(4, "thread.created", {
          thread: review.thread,
          briefHead: "差分の配色を調整してください。",
        }),
        event(5, "post", {
          thread: review.thread,
          text: "追加行と削除行をライト・ダークの両方で確認しました。",
        }),
      ]),
      diff,
    },
    "/api/system": system,
  };
  await serveWorkspace(page, responses);
}

// In verify mode keep the worktree clean and write one screenshot only after all checks pass.
const stdout = process.argv.indexOf("--stdout");
const selected = stdout === -1 ? undefined : process.argv[stdout + 1];
if (stdout !== -1 && !selected) throw new Error("--stdout requires a screenshot name");
let capture: Buffer | undefined;
const browser = japanesePages(
  process.argv.includes("--firefox")
    ? await firefox.launch({
        ...firefoxJapanese,
        ...(process.env.FIREFOX_BIN && { executablePath: process.env.FIREFOX_BIN }),
      })
    : await chromium.launch({ channel: "chromium" }),
);
try {
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
    colorScheme: "light",
    timezoneId: "Asia/Tokyo",
  });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (msg) => {
    if (msg.type() === "error" && /Content Security Policy/i.test(msg.text()))
      errors.push(msg.text());
  });
  await serve(page);
  if (!selected) await mkdir(shots, { recursive: true });
  async function shot(name: string) {
    await expect(page.locator("style, [style]")).toHaveCount(0);
    expect(errors).toEqual([]);
    if (!selected) await page.screenshot({ path: join(shots.pathname, name + ".png") });
    else if (selected === name) capture = await page.screenshot();
  }
  await page.goto(workspace + "/t/" + review.thread);
  const chat = page.locator(".pane-main .chat");
  await expect(chat.locator(".msg-meta .reply-action")).toHaveCount(1);
  await expect(chat.getByRole("separator")).toContainText("完了");
  await expect(
    page.locator(
      "[data-seq]:has(.sys-divider, .brief, .msg-card, .msg-answer, .log-line) .reply-action",
    ),
  ).toHaveCount(0);
  await chat.getByRole("button", { name: "返信", exact: true }).first().click();
  await expect(page.locator(".reply-preview")).toContainText(messages[1]!);
  const menu = page.getByRole("button", { name: /^システム/ });
  const dialog = page.getByRole("dialog", { name: "システムと表示設定" });
  await menu.click();
  await expect(dialog.getByText("casm hub run", { exact: true })).toBeVisible();
  await expect(dialog).toHaveCSS("background-color", "rgb(255, 255, 255)");
  await shot("desktop-system-menu");
  await dialog.getByRole("button", { name: "ダーク", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.getByRole("tab", { name: /^差分/ }).click();
  await expect(page.locator(".d2h-code-line-ctn").filter({ hasText: "#e1f4ec" })).toBeVisible();
  await shot("desktop-dark");
  await page.getByRole("tab", { name: "採否・終了", exact: true }).click();
  await expect(page.getByRole("button", { name: "納品案を確認" })).toBeVisible();
  await expect(page.getByLabel("中間統合先", { exact: true })).toBeVisible();
  await page.locator(".coord-model > summary").click();
  await expect(page.locator(".coord-model-form").getByLabel("エージェント")).toBeVisible();
  await page.locator(".coord-model > summary").click();
  await menu.click();
  await dialog.getByRole("button", { name: "自動", exact: true }).click();
  await page.locator(".pane-main .pane-title").click();
  await expect(dialog).toBeHidden();
  await page.goto(origin + "/#/");
  await expect(page.getByRole("button", { name: "新しいプロジェクト" })).toBeVisible();
  await expect(page.locator(".project-card").filter({ hasText: project })).toContainText("未納品");
  await shot("desktop-projects");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(workspace);
  const header = await page.locator(".topbar").boundingBox();
  const tabs = await page.locator(".ws-tabs").boundingBox();
  expect(header && tabs && header.y + header.height <= tabs.y + 1).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  await menu.click();
  const bounds = await dialog.boundingBox();
  expect(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 390).toBe(true);
  await page.keyboard.press("Escape");
  await shot("mobile-workspace");
} finally {
  await browser.close();
}
if (selected) {
  if (!capture) throw new Error("Unknown screenshot: " + selected);
  process.stdout.write(capture);
}
