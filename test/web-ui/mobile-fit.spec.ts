// CASM_TEST_CHROMIUM: included in the worktree host check (docs/verify-ui.md).
import { expect, test, type Locator, type Page } from "@playwright/test";
import { autoDeliveryLabel } from "../../src/project/auto-delivery.ts";
import { diagnoseProject } from "../../src/project/diagnostics.ts";
import { cardsOf } from "../../src/project/derive.ts";
import type { DeliveryPlan } from "../../src/project/types.ts";
import type { DiagnosticsResponse } from "../../src/project/web/types.ts";
import {
  at,
  event,
  origin,
  project as fixtureProject,
  response,
  serveWorkspace,
  shots,
  staticHash,
  thread,
} from "./shot-fixture.ts";

test.use({
  colorScheme: "light",
  hasTouch: true,
});

const secure = origin.replace("http:", "https:");
const project = fixtureProject + "-release-integration-work";
const base = "/api/p/" + project;
const workspace = secure + "/#/p/" + project;
const workerId = "t-00000001";
const otherId = "t-00000002";
const workerPath = base + "/threads/" + workerId;
const token = "unbroken".repeat(18);
const url = "https://example.test/" + token;
const branch = "casm/mobile-" + token;
const path = "src/project/" + token + "/responsive-layout.ts";
const sha = "abcde01234".repeat(4);
const command = "keys ssh unlock";
const waiting = "SSH 鍵の解錠を待っています";
const plan: DeliveryPlan = {
  id: sha,
  repo: "/work/" + token,
  branch,
  localBranch: branch,
  defaultBranch: "main",
  target: branch,
  head: sha,
  remote: url,
  remoteId: "fixture/project",
  remoteBranch: branch,
  previousRemoteHead: sha,
  worktree: "/worktrees/" + token,
  cloudSource: null,
  intermediate: true,
  method: "merge commit",
};

async function fixture(page: Page) {
  const coord = { ...thread("coord", "調整役", "idle"), model: "codex-long-context-" + token };
  const worker = {
    ...thread(workerId, "モバイル表示の修正 " + token, "failed"),
    branch,
    reason: "確認中にターンが失敗しました。",
    targetRef: branch,
  };
  const other = {
    ...thread(otherId, "長い題のスレッド " + token, "review_ready"),
    delivery: {
      stage: "pushed",
      owner: "hub",
      label: "未納品（PR 待ち）",
      next: "PR を作成または再利用する",
      reason: branch,
    },
  };
  const rows = [coord, worker, other];
  const question = event(3, "ask", {
    question: "確認先はこの URL でよいですか？ " + url,
    options: [
      { label: "こちらを確認する " + url, consequence: path },
      { label: "後で確認する", consequence: "このまま待機します" },
    ],
    recommended: 0,
  });
  coord.cards = [...cardsOf([question]).values()];
  const topic = "mobile-layout-regression";
  const file = workerId + "/" + path;
  const coordEvents = [
    event(1, "thread.requested", {
      title: "端末表示の動作確認 " + token.slice(0, 56),
      agent: "codex",
    }),
    event(2, "report", { about: otherId, state: "review_ready", origin: "hub" }),
    question,
    event(4, "reply", {
      replyTo: 3,
      text: [
        "長い URL・コード・表の表示例",
        "",
        url,
        "",
        "参照ファイル `" + path + "`",
        "",
        "\x60\x60\x60ts",
        'const address = "' + url + '";',
        "\x60\x60\x60",
        "",
        "| 名前 | 参照先 |",
        "| --- | --- |",
        "| モバイル表示 | " + token + " |",
      ].join("\n"),
    }),
  ];
  const workerEvents = [
    event(5, "post", { thread: workerId, text: "差分は残っています。追送で作業を再開できます。" }),
  ];
  const diff = {
    branch,
    files: path + " | 2 +-",
    truncated: false,
    patch: [
      "diff --git a/" + path + " b/" + path,
      "--- a/" + path,
      "+++ b/" + path,
      "@@ -1 +1 @@",
      "-// adjust mobile overflow",
      '+const file = "' + path + '";',
      "",
    ].join("\n"),
  };
  const hub: DiagnosticsResponse["hub"] = {
    ssh: { locked: true, watcher: "keys", command, since: at, error: null },
    running: true,
    activeCount: 0,
    maxConcurrent: 3,
    activeWorkers: [],
  };
  const diagnostics = diagnoseProject(
    {
      schemaVersion: 1,
      name: project,
      repo: plan.repo,
      createdAt: at,
      coordinator: "codex",
      agents: ["codex"],
      autonomy: { coordinatorTurns: 4, threadSendsPerDay: 10 },
    },
    coordEvents,
    rows,
    hub,
    ["request:1", otherId],
  );
  const failed = diagnostics.threads[workerId]!;
  failed.block = {
    kind: "failed",
    action: "send_to_resume",
    needsHuman: true,
    summary: "スレッドのターンに失敗しました",
    resolution: "メッセージを送ると同じセッションで再開します。",
    error: worker.reason,
  };
  const service = { running: true, generation: "a", updateAvailable: true, gitHead: sha };
  const projects = [{
    name: project,
    cards: 1,
    threads: 2,
    open: 2,
    outstanding: ["未納品", autoDeliveryLabel("取り込みの順番待ち")],
  }];
  const responses = {
    "/api/projects": projects,
    "/api/projects/manage": {
      active: [
        { ...projects[0], projectId: "demo", revision: 1, repo: plan.repo, archivedAt: null },
      ],
      archived: [
        { name: "archived-" + token.slice(0, 31), projectId: "old", revision: 1, archivedAt: at },
      ],
      repos: [plan.repo],
      proposals: [],
    },
    "/api/system": { staticHash, web: service, hub: service },
    "/api/models": { agents: [] },
    [base + "/inbox"]: {
      hub: { running: true },
      threads: rows,
      replies: [],
      coordinator: { agent: "codex", model: null, effort: null },
    },
    [base + "/diagnostics"]: diagnostics,
    [base + "/decisions/summary"]: {
      counts: { total: 2, ask: 1, delivery: 0, stop: 1 },
      cursor: 5,
    },
    [base + "/memory"]: { topics: [{ topic, description: url, at }] },
    [base + "/memory/" + topic]: { body: coordEvents.at(-1)!.text },
    [base + "/files"]: { files: [{ path: file, thread: workerId, bytes: 1024, at }] },
    [base + "/files/" + file]: { text: path },
    [base + "/threads/coord"]: response(coord, coordEvents),
    [base + "/threads/" + otherId]: response(other, []),
    [workerPath]: { ...response(worker, workerEvents), diff },
  };
  const errors: string[] = [];
  const copied: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.exposeFunction("checkMobileCsp", (directive: string) => errors.push(directive));
  await page.exposeFunction("captureCopiedText", (text: string) => copied.push(text));
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (e) => {
      void Reflect.get(window, "checkMobileCsp")(e.effectiveDirective);
    });
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: Reflect.get(window, "captureCopiedText") },
    });
    const Native = EventSource;
    window.EventSource = class extends Native {
      constructor(streamUrl: string | URL) {
        super(streamUrl);
        if (!String(streamUrl).endsWith("/events") || !String(streamUrl).startsWith("/api/p/"))
          return;
        this.close();
        window.addEventListener("fixture-change", () => this.dispatchEvent(new Event("changed")));
      }
    };
  });
  await serveWorkspace(page, responses, secure);
  return { errors, copied, diagnostics, failed, worker, workerEvents, coord };
}

async function fits(page: Page, state: string) {
  const metrics = await page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    const localScroll = "pre, .md-table-scroll, .d2h-file-diff";
    const outside = [...document.querySelectorAll("body *")].flatMap((element) => {
      // These descendants can intentionally extend into their local scrollport.
      const local = element.parentElement?.closest(localScroll);
      if (local && ["auto", "scroll"].includes(getComputedStyle(local).overflowX)) return [];
      if (element instanceof HTMLOptionElement) return []; // The native select popup has its own window.
      const rect = element.getBoundingClientRect();
      if (!rect.width || !rect.height || !element.checkVisibility()) return [];
      const pane = element.closest(".pane")?.getBoundingClientRect();
      if (
        rect.right <= Math.min(width, pane?.right ?? width) &&
        rect.left >= Math.max(0, pane?.left ?? 0)
      )
        return [];
      return [
        element.tagName +
          "." +
          (element.getAttribute("class") ?? "") +
          " (" +
          rect.left +
          ", " +
          rect.right +
          ")",
      ];
    });
    const panes = [
      ...document.querySelectorAll(
        "html, body, #root, #main, .topbar, .workspace, .ws-tabs, .ws-grid, .pane, .pane-scroll, .pane-head, .pane-foot, .delivery-banner, .system-actions, .library, .library-body, .library-list, .library-reader, .chat, .project-card, .composer",
      ),
    ]
      .filter((element) => element.checkVisibility() && element.clientWidth)
      .filter((element) => element.scrollWidth > element.clientWidth)
      .map(
        (element) =>
          (element.id || element.className || element.tagName) +
          " (" +
          element.scrollWidth +
          " > " +
          element.clientWidth +
          ")",
      );
    const scrolling = document.scrollingElement!;
    scrolling.scrollLeft = width;
    const pageScroll = scrolling.scrollLeft;
    scrolling.scrollLeft = 0;
    return { inner: window.innerWidth, outside, panes, pageScroll };
  });
  expect(metrics.inner, state).toBe(page.viewportSize()!.width);
  expect(metrics.pageScroll, state).toBe(0);
  expect(metrics.panes, state).toEqual([]);
  expect(metrics.outside, state).toEqual([]);
  await expect(page.locator("style, [style]")).toHaveCount(0);
}

async function horizontalScroll(locator: Locator) {
  await expect(locator).toBeVisible();
  expect(
    await locator.evaluate((element) => element.scrollWidth > element.clientWidth),
    locator.toString(),
  ).toBe(true);
  await locator.evaluate((element) => {
    element.scrollLeft = element.scrollWidth;
  });
  expect(await locator.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
  await locator.evaluate((element) => {
    element.scrollLeft = 0;
  });
}

async function capture(page: Page, name: string) {
  if (process.env.CASM_CAPTURE_MOBILE_SHOTS) {
    await page.screenshot({
      path: new URL(name + ".png", shots).pathname,
      animations: "disabled",
      caret: "initial",
    });
  }
}

for (const [width, height] of [
  [320, 740],
  [430, 932],
  [360, 800],
  [375, 812],
  [390, 844],
] as const) {
  test(`mobile screens fit within ${width}×${height}`, async ({ page, isMobile }) => {
    await page.setViewportSize({ width, height });
    const { errors, copied } = await fixture(page);
    await page.goto(secure + "/enroll#fixture");
    await page.getByRole("textbox").fill(token);
    await fits(page, "端末の登録");
    await page.goto(secure + "/");
    const link = page.getByRole("link", { name: project, exact: true });
    const options = page.getByRole("button", { name: project + " のオプション" });
    const projectMenu = page.getByRole("dialog", { name: project + " のオプション" });
    await expect(link).toBeVisible();
    await expect(link).toContainText("自動取り込み待ち（取り込みの順番待ち）");
    await expect(link).not.toContainText("自動で入ります");
    await expect(link).toContainText("未納品");
    await expect(options).toBeVisible();
    await fits(page, "プロジェクト一覧");
    if (width === 320) await capture(page, "overflow-projects-320");
    await expect(page.getByText("プロジェクト管理", { exact: true })).toHaveCount(0);
    if (isMobile) await options.tap();
    else {
      await link.focus();
      await page.keyboard.press("Tab");
      await expect(options).toBeFocused();
      await page.keyboard.press("Enter");
    }
    await expect(options).toHaveAttribute("aria-expanded", "true");
    await fits(page, "プロジェクトのオプション");
    const archive = projectMenu.getByRole("button", { name: "アーカイブ" });
    if (isMobile) {
      await expect(archive).toBeVisible();
      await options.tap();
    } else {
      await page.keyboard.press("Tab");
      await expect(archive).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(options).toBeFocused();
    }
    await expect(options).toHaveAttribute("aria-expanded", "false");
    await options.tap();
    await page.getByRole("heading", { name: "プロジェクト", exact: true }).tap();
    await expect(projectMenu).toBeHidden();
    await expect(page).toHaveURL(secure + "/");
    const archived = page.getByRole("region", { name: "アーカイブ済み" });
    await archived.getByRole("button", { name: /のオプション/ }).click();
    await fits(page, "アーカイブ済みのオプション");
    await page.getByRole("button", { name: "削除", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "プロジェクトを削除" })).toBeVisible();
    await fits(page, "削除の確認");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "プロジェクトを削除" })).toBeHidden();
    await page.getByRole("button", { name: "新しいプロジェクト" }).click();
    await expect(page.locator('select[name="repo"]')).toContainText(plan.repo);
    await fits(page, "新しいプロジェクト");
    await page.getByRole("button", { name: "キャンセル" }).click();

    await link.click();
    const tabs = page.getByRole("tablist", { name: "表示する欄" });
    const main = page.locator(".pane-main");
    const banner = main.getByRole("region", { name: "状態と届け待ち" });
    await expect(banner).toContainText(waiting);
    await expect(banner).toContainText(
      "端末で鍵を解錠すると自動で動き出します（画面での再操作は不要です）",
    );
    await expect(banner).toContainText("SSH 鍵の解錠待ち");
    await main.locator(".coord-model > summary").click();
    await expect(main.locator(".coord-model-form")).toBeVisible();
    await fits(page, "調整役のモデル選択");
    await main.locator(".coord-model > summary").click();
    const copy = banner.getByRole("button", { name: "SSH 解錠コマンドをコピー" });
    await copy.click();
    await expect.poll(() => copied).toEqual([command]);
    const content = main.locator(".msg-bubble").filter({ hasText: "長い URL・コード・表の表示例" });
    await expect(content.getByRole("link", { name: url })).toBeVisible();
    await horizontalScroll(content.locator("pre"));
    await horizontalScroll(content.locator(".md-table-scroll"));
    await fits(page, "調整役の Markdown と SSH 待機");
    await main.locator(".quote-link").click();
    await main.locator(".reply-action").last().click();
    await expect(main.locator(".reply-preview")).toBeVisible();
    await main.locator(".composer textarea").fill(path);
    await fits(page, "引用返信の入力欄");
    await main.getByRole("button", { name: "返信を解除" }).click();
    await main.getByRole("button", { name: "未回答の質問 1 件へ移動" }).click();
    await expect(main.getByRole("button", { name: /こちらを確認する/ })).toContainText(url);
    await main.locator(".delivery-notice > summary").click();
    await expect(main.locator(".delivery-list")).toBeVisible();
    await fits(page, "質問カードと未納品一覧");

    const menu = page.locator(".system-trigger");
    const popup = page.getByRole("dialog", { name: "システムと表示設定" });
    await menu.click();
    await expect(popup).toBeVisible();
    await fits(page, "システムメニュー");
    await page.keyboard.press("Escape");
    await expect(popup).toBeHidden();

    await tabs.getByRole("tab", { name: /スレッド一覧/ }).click();
    const list = page.locator(".pane-list");
    await expect(list.getByText("統合処理中…（納品中）", { exact: true })).toBeVisible();
    await fits(page, "スレッド一覧");
    if (width === 360) await capture(page, "overflow-threads-360");
    const library = page.getByRole("dialog", { name: "記憶とファイル" });
    for (const name of ["記憶", "ファイル一覧"]) {
      await list.getByRole("button", { name: new RegExp(name) }).click();
      const group = library.locator(".library-group-head");
      if (name === "ファイル一覧") await group.click();
      const item = library.locator(".library-item");
      await expect(item).toBeVisible();
      await fits(page, name + "の一覧");
      await item.click();
      const slides = page.getByRole("dialog", { name: "保存済みのファイル" });
      const body = name === "ファイル一覧" ? slides : library.locator(".library-reader-body");
      await expect(body).toContainText(path);
      await fits(page, name + "の本文");
      if (name === "ファイル一覧") await slides.getByRole("button", { name: "閉じる" }).click();
      await library.getByRole("button", { name: "閉じる" }).click();
    }
    await list.getByRole("link", { name: /長い題のスレッド/ }).click();
    const sub = page.locator(".pane-sub");
    await expect(sub.locator(".thread-processing")).toContainText("統合処理中…（納品中）");
    await expect(sub.locator(".delivery-banner")).toContainText(waiting);
    await expect(sub.locator(".composer textarea")).toBeDisabled();
    await fits(page, "納品中のスレッド詳細");

    await tabs.getByRole("tab", { name: /スレッド一覧/ }).click();
    await list.getByRole("link", { name: /モバイル表示の修正/ }).click();
    await expect(sub.locator(".composer textarea")).toBeEnabled();
    await fits(page, "失敗スレッドの会話");
    await sub.getByRole("tab", { name: /^差分/ }).click();
    await expect(sub.locator(".diff-file-name")).toHaveText(path);
    await horizontalScroll(sub.locator(".d2h-file-diff"));
    await fits(page, "長いパスと差分");
    if (width === 390 && process.env.CASM_CAPTURE_MOBILE_SHOTS) {
      await sub.locator(".diff-file-block").scrollIntoViewIfNeeded();
      await capture(page, "overflow-diff-390");
    }

    const preview = Promise.withResolvers<void>();
    await page.route("**/close-challenge", async (route) => {
      await preview.promise;
      await route.fulfill({ json: { plan } });
    });
    await sub.getByRole("button", { name: "納品案を確認", exact: true }).click();
    try {
      const pending = sub.getByRole("button", { name: "確認中…" });
      await expect(pending).toHaveAttribute("aria-busy", "true");
      await expect(pending).toBeDisabled();
      await fits(page, "納品案取得中");
    } finally {
      preview.resolve();
    }
    const deliveryPlan = sub.getByRole("region", { name: "納品案" });
    await expect(deliveryPlan.getByText(branch, { exact: true })).not.toHaveCount(0);
    await deliveryPlan.getByText("全文をテキストで見る").click();
    await expect(deliveryPlan.locator("pre")).toContainText(sha);
    await fits(page, "納品案の SHA・パス");
    await sub.getByRole("tab", { name: "採否・終了", exact: true }).click();
    await expect(sub.getByRole("heading", { name: "取り込まずに閉じる" })).toBeVisible();
    await fits(page, "閉じるタブ");
    expect(errors).toEqual([]);
  });
}

for (const [width, height] of [
  [360, 800],
  [375, 812],
  [390, 844],
] as const) {
  test(`SSH unlock and failed-turn resume at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const { errors, copied, diagnostics, failed, worker, workerEvents } = await fixture(page);
    const locked = diagnostics.coordinator.block!;
    expect(locked.kind).toBe("ssh_locked");
    // The pending request still explains the lock when the coordinator has no SSH block.
    diagnostics.coordinator.block = null;
    const resume = failed.block!;
    failed.block = locked;
    await page.goto(workspace);
    const banner = page.locator(".pane-main .delivery-banner");
    await expect(banner).toHaveAttribute("data-attention", "human");
    await expect(banner).toContainText(waiting);
    await banner.getByRole("button", { name: "SSH 解錠コマンドをコピー" }).click();
    await expect.poll(() => copied).toEqual([command]);

    await page.goto(workspace + "/t/" + workerId);
    const sub = page.locator(".pane-sub");
    const input = sub.getByRole("textbox", { name: "スレッドへの発言" });
    await expect(input).toBeEnabled();
    await expect(sub.locator(".delivery-banner")).toContainText(waiting);
    await fits(page, "SSH 待機中の失敗スレッド");

    failed.block = resume;
    diagnostics.hub.ssh = null;
    await page.evaluate(() => window.dispatchEvent(new Event("fixture-change")));
    await expect(sub.locator(".delivery-banner")).not.toContainText(waiting);
    await sub.getByRole("button", { name: "メッセージを入力して再開" }).click();
    await expect(input).toBeFocused();
    const draft = "残っている差分から再開してください。";
    const sends: unknown[] = [];
    let reject = true;
    await page.route("**/threads/" + workerId + "/send", async (route) => {
      const body = route.request().postDataJSON();
      sends.push(body);
      if (reject) {
        await route.fulfill({
          status: 400,
          json: { error: "Thread is failed: 再開できるセッションがありません " + path },
        });
      } else {
        workerEvents.push(
          event(6, "message", { thread: workerId, origin: "human", text: body.text }),
        );
        worker.state = "working";
        failed.block = null;
        await route.fulfill({ json: { seq: 6 } });
      }
    });
    const send = sub.getByRole("button", { name: "スレッドに送る" });
    await input.fill(draft);
    await send.click();
    await expect(page.locator("#status")).toContainText(
      "スレッドを再開できませんでした。再開できるセッションがありません",
    );
    await expect(input).toHaveValue(draft);
    await fits(page, "再開不可のトーストと下書き");
    reject = false;
    await send.click();
    await expect(input).toHaveValue("");
    await expect(sub.locator(".chat")).toContainText(draft);
    expect(sends).toEqual([{ text: draft }, { text: draft }]);

    worker.state = "failed";
    failed.block = { ...resume, kind: "failed", action: "close_or_redo", error: worker.reason };
    await page.reload();
    await expect(sub.getByRole("button", { name: "調整役にやり直しを頼む" })).toBeVisible();
    await expect(input).toHaveCount(0);
    expect(errors).toEqual([]);
  });
}

for (const width of [760, 900, 1099, 1440]) {
  test(`workspace layout at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await fixture(page);
    await page.goto(workspace + "/t/" + workerId);
    await expect(page.locator(".pane-sub .composer textarea")).toBeVisible();
    await expect(page.locator(".pane-main .composer textarea")).toBeVisible();
    const left = page.locator(".pane-list");
    if (width === 1440) await expect(left).toBeVisible();
    else await expect(left).toBeHidden();
    await fits(page, "タブレットと PC のペイン");
    await page.locator(".pane-sub").getByRole("tab", { name: /^差分/ }).click();
    await horizontalScroll(page.locator(".d2h-file-diff"));
    await fits(page, "複数ペインの差分");
    await page.locator(".pane-sub").getByRole("tab", { name: "採否・終了", exact: true }).click();
    await fits(page, "複数ペインの閉じるタブ");
    if (width < 1100) await page.getByRole("tab", { name: /スレッド一覧/ }).click();
    await expect(left).toBeVisible();
    await fits(page, "複数ペインのスレッド一覧");
  });
}

for (const width of [320, 390, 900]) {
  test(`expanded live work log and Markdown at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const { coord, diagnostics } = await fixture(page);
    coord.state = "working";
    coord.model = "codex-long-context-preview";
    diagnostics.coordinator.pendingRequests = [];
    diagnostics.coordinator.block = null;
    diagnostics.hub.ssh = null;
    const text = [
      "### 変更内容",
      "対象のファイルは `" + path + "` です。",
      "\x60\x60\x60ts",
      'const address = "' + url + '";',
      "\x60\x60\x60",
      "| 対象 | リビジョン | 参照先 |",
      "| --- | --- | --- |",
      "| WebUI | " + sha + " | " + url + " |",
    ].join("\n");
    const snapshot = {
      running: true,
      text,
      truncated: false,
      steps: [{ id: "1", state: "done", kind: "command", label: path, detail: url }],
    };
    await page.route("**/threads/coord/live", (route) =>
      route.fulfill({
        contentType: "text/event-stream",
        body: "retry: 600000\n\nevent: live\ndata: " + JSON.stringify(snapshot) + "\n\n",
      }),
    );
    await page.goto(workspace);
    const live = page.locator(".pane-main .live-progress");
    await expect(live.getByRole("heading", { name: "変更内容" })).toBeVisible();
    await horizontalScroll(live.locator("pre").first());
    await horizontalScroll(live.locator(".md-table-scroll"));
    await fits(page, "ライブログ内の Markdown");
    if (width === 390 && process.env.CASM_CAPTURE_MOBILE_SHOTS) {
      await live.locator(".msg-bubble").scrollIntoViewIfNeeded();
      await capture(page, "overflow-chat-390");
    }
    await page.locator(".pane-main .working-toggle").click();
    await expect(page.locator(".pane-main .working-panel pre")).toHaveText(url);
    await fits(page, "展開した作業ログ");
  });
}

async function delayedUpdate(page: Page) {
  const updateReady = Promise.withResolvers<void>();
  await page.route(
    "**/api/events",
    async (route) => {
      await updateReady.promise;
      await route.fulfill({
        contentType: "text/event-stream",
        body: 'retry: 600000\n\nevent: system\ndata: {"staticHash":"new-version","hub":{},"web":{}}\n\n',
      });
    },
    { times: 1 },
  );
  return updateReady.resolve;
}

test("a newer first system event waits for form edits and restores a mobile draft", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 740 });
  await fixture(page);
  const update = await delayedUpdate(page);
  await page.goto(workspace);
  const input = page.locator(".pane-main .composer textarea");
  await input.fill(path);
  await page.locator(".coord-model > summary").click();
  const agent = page.locator(".coord-model-form select").first();
  await agent.selectOption("claude");
  update();
  const button = page.getByRole("button", { name: "新しい画面を読み込む（静的更新）" });
  await expect(button).toBeDisabled();
  await fits(page, "静的更新を検知したヘッダー");
  const loaded = page.waitForEvent("load");
  await agent.selectOption("codex");
  await loaded;
  await expect(input).toHaveValue(path);
  await expect(button).toHaveCount(0);
});

test("a failed draft save leaves the visible conversation open for a manual retry", async ({
  page,
}) => {
  await fixture(page);
  const update = await delayedUpdate(page);
  await page.goto(workspace);
  const input = page.locator(".pane-main .composer textarea");
  await input.fill("未送信の下書き");
  await page.evaluate(() => {
    const save = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith("casm.reloadDraft.")) {
        Storage.prototype.setItem = save;
        throw new DOMException("full", "QuotaExceededError");
      }
      save.call(this, key, value);
    };
  });
  update();
  await expect(page.getByText("下書きを退避できませんでした")).toBeVisible();
  await page.waitForTimeout(650);
  await expect(input).toHaveValue("未送信の下書き");
  const loaded = page.waitForEvent("load");
  await page.getByRole("button", { name: "新しい画面を読み込む（静的更新）" }).click();
  await loaded;
  await expect(input).toHaveValue("未送信の下書き");
});
