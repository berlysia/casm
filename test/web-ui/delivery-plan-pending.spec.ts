import { expect, test, type Locator, type Page } from "@playwright/test";
import { diagnoseProject } from "../../src/project/diagnostics.ts";
import type {
  DecisionsResponse,
  DeliveryPlan,
  DeliveryStatus,
  VerifyView,
} from "../../src/project/types.ts";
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

const secure = origin.replace("http:", "https:");
const id = "t-00000001";
const otherId = "t-00000002";
const workspace = `${secure}/#/p/${project}/t/${id}`;
const threadPath = base + "/threads/" + id;
const endpoint = "**" + threadPath + "/close-challenge";
const confirm = "納品案を確認";
const checking = "納品案を確認中…";
const refresh = "納品案を更新";
const merge = "main に納品して枝を消す";
const review: DeliveryStatus = {
  stage: "review",
  review: {
    head: "44beff84884717fdd7536863b78d69960e90cc071",
    at: "2026-12-08T10:42:00+09:00",
    checks: "報告とテストを確認",
  },
  owner: "人",
  label: "未納品（承認待ち）",
  next: "納品案を確認する",
  reason: null,
};
const updating: DeliveryStatus = {
  stage: "updating",
  owner: "hub",
  label: "未納品（既定の枝を取り込み中）",
  next: "取り込み後に再検査する",
  reason: null,
};
const plan: DeliveryPlan = {
  message: {
    subject: "fix(palette): 選択した色を再読み込み後も保つ",
    body: "intent: 編集を再開したときに色を選び直す手間を省く\n\nCasm-Thread: t-00000001",
    description:
      "再読み込みすると選択が初期色に戻っていました。最後に選んだ色で編集を再開できます。\n\n## 見立てと確認\n\nブラウザで再読み込み後も選択が残ることを確認しました。",
  },
  id: "a03ac2f02a8cb962",
  repo: "/work/project",
  branch: "casm/palette",
  localBranch: "casm/palette",
  target: "main",
  defaultBranch: "main",
  head: "44beff84884717fdd7536863b78d69960e90cc071",
  remote: "origin",
  remoteId: "example/project",
  remoteBranch: "casm/palette",
  previousRemoteHead: null,
  worktree: "/work/palette",
  cloudSource: null,
  intermediate: false,
  method: "merge commit",
};
const challenge = { challenge: "AQ", rpId: "casm.local", allowCredentials: [], plan };
const diff = {
  branch: plan.branch,
  files: " palette.txt | 86 +",
  patch: [
    "diff --git a/palette.txt b/palette.txt",
    "--- /dev/null",
    "+++ b/palette.txt",
    "@@ -0,0 +1,86 @@",
    ...Array.from({ length: 86 }, (_, index) => `+color ${index + 1}`),
  ].join("\n"),
  truncated: false,
};

async function fixture(page: Page, hubRunning = true) {
  const coord = thread("coord", "調整役", "idle");
  const subject = {
    ...thread(id, "配色の変更", "review_ready"),
    branch: plan.branch,
    handle: "codex:palette",
    targetRef: "refs/heads/main",
  };
  const other = thread(otherId, "別のスレッド", "idle");
  const service = { running: true, generation: "a", updateAvailable: false };
  const hub = { ...service, running: hubRunning };
  const responses: Record<string, unknown> = {
    "/api/projects": [{ name: project, cards: 0, open: 2, threads: 2 }],
    "/api/system": { staticHash, web: service, hub },
    "/api/models": { agents: [] },
    [base + "/memory"]: { topics: [] },
    [base + "/files"]: { files: [] },
    [base + "/threads/coord"]: response(coord, []),
    [base + "/threads/" + otherId]: response(other, []),
  };
  function setAutomatic(mode: "auto" | "manual", gate?: string) {
    responses[base + "/policy"] = { delivery: { mode } };
    const items: DecisionsResponse["items"] = gate
      ? [
          {
            kind: "delivery",
            id: "delivery:" + id,
            thread: id,
            title: subject.title,
            stage: "review",
            reason: gate,
          },
        ]
      : [];
    responses[base + "/decisions"] = {
      items,
      counts: { delivery: items.length, ask: 0, stop: 0, total: items.length },
      cursor: 1,
    } satisfies DecisionsResponse;
  }
  function setState(delivery: DeliveryStatus, verify?: VerifyView["state"], showDiff = true) {
    const view = { ...subject, delivery };
    const threads = [coord, view, other];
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
      [],
      threads,
      { running: hubRunning, ssh: null, maxConcurrent: null, activeCount: 0, activeWorkers: [] },
    );
    diagnostics.threads[id]!.verifyState = verify ?? null;
    responses[base + "/diagnostics"] = diagnostics;
    const count = delivery.automation?.state === "waiting" || delivery.owner === "hub" ? 0 : 1;
    responses[base + "/decisions/summary"] = {
      counts: { total: count, ask: 0, stop: 0, delivery: count },
      cursor: 1,
    };
    responses[base + "/inbox"] = {
      hub,
      threads,
      replies: [],
      coordinator: { agent: "codex", model: null, effort: null },
    };
    responses[threadPath] = { ...response(view, []), diff: showDiff ? diff : null };
  }
  setState(review);
  setAutomatic("manual");
  await page.addInitScript((path) => {
    class FixtureEventSource extends EventSource {
      constructor(url: string | URL, options?: EventSourceInit) {
        super(url, options);
        if (new URL(url, location.href).pathname === path) {
          window.addEventListener("fixture-project-changed", () => {
            this.dispatchEvent(new MessageEvent("changed"));
          });
        }
      }
    }
    window.EventSource = FixtureEventSource;
  }, base + "/events");
  await serveWorkspace(page, responses, secure);
  const pane = page.getByRole("region", { name: "スレッドの会話" });
  const card = page.locator(`[data-card="delivery:${id}"]`);
  const diffTab = pane.getByRole("tab", { name: /^差分/ });
  const closeTab = pane.getByRole("tab", { name: "採否・終了", exact: true });
  return { pane, card, diffTab, closeTab, setState, setAutomatic };
}

function button(area: Page | Locator, name: string) {
  return area.getByRole("button", { name, exact: true });
}

async function expectBusy(buttons: Locator, count = 1) {
  await expect(buttons).toHaveCount(count);
  for (const control of await buttons.all()) {
    await expect(control).toBeDisabled();
    await expect(control).toHaveAttribute("aria-busy", "true");
    await expect(control.locator(".pending-spinner svg")).toBeVisible();
    await expect(control).toHaveCSS("cursor", "wait");
    await expect(control).toHaveCSS("opacity", "0.85");
  }
}

async function changed(page: Page) {
  const refreshed = page.waitForResponse((res) => new URL(res.url()).pathname === base + "/inbox");
  await page.evaluate(() => window.dispatchEvent(new Event("fixture-project-changed")));
  await refreshed;
}

async function capture(page: Page, state: "idle" | "busy") {
  if (process.env.CASM_CAPTURE_DELIVERY_PLAN_SHOTS) {
    await page.screenshot({ path: new URL(`delivery-plan-${state}.png`, shots).pathname });
  }
}

test("inbox automation controls the card and thread even before policy and decisions refresh", async ({
  page,
}) => {
  const { pane, card, closeTab, setState } = await fixture(page);
  setState({ ...review, automation: { state: "waiting" } });
  await page.goto(workspace);
  await closeTab.click();
  await expect(pane).toContainText("自動統合は有効・取り込み待ち");
  await expectBusy(button(pane, "自動取り込み待ち…"));
  // The hub takes it in by itself, so the coordinator's card shrinks to one line without buttons.
  await expect(card).toContainText("自動統合は有効・取り込み待ち");
  await expect(card).toHaveClass(/delivery-auto/);
  await expect(card.getByRole("button", { name: /自動取り込み待ち|納品案/ })).toHaveCount(0);
  expect((await card.boundingBox())!.height).toBeLessThanOrEqual(48);
  const reason = "保護パスに変更があります";
  for (const [state, label] of [
    ["running", "自動統合中"],
    ["excluded", "自動統合は有効・この案件は対象外"],
    ["manual", "自動統合は無効"],
  ] as const) {
    setState(
      state === "running"
        ? { ...updating, stage: "merging", label: "未納品（マージ待ち）", automation: { state } }
        : { ...review, automation: state === "excluded" ? { state, reason } : { state } },
    );
    await changed(page);
    for (const area of [card, pane]) {
      await expect(area).toContainText(label);
      if (state === "running" && area === card)
        await expect(card.getByRole("button", { name: /統合中…|納品案/ })).toHaveCount(0);
      else if (state === "running") await expectBusy(button(area, "統合中…"));
      else await expect(button(area, confirm)).toBeEnabled();
      if (state === "excluded") await expect(area).toContainText(reason);
      else await expect(area).not.toContainText(reason);
    }
    if (process.env.CASM_CAPTURE_INTEGRATION) {
      await expect(page.getByText(/fixture does not define/)).toHaveCount(0);
      await page.screenshot({
        path: new URL(`integration-${state}.png`, shots).pathname,
        animations: "disabled",
      });
    }
  }
});

test("automatic delivery locks approval until the hub hands the work back", async ({ page }) => {
  const { pane, card, diffTab, closeTab, setState, setAutomatic } = await fixture(page);
  const waiting = "自動取り込み待ち…";
  const checkingAuto = "自動取り込みの検査中…";
  const discard = "破棄（discarded）";
  let requests = 0;
  await page.route(endpoint, async (route) => {
    requests++;
    await route.fulfill({ json: challenge });
  });
  await page.goto(workspace);
  await closeTab.click();
  await expect(button(card, confirm)).toBeEnabled();
  await expect(button(pane, confirm)).toBeEnabled();
  if (process.env.CASM_CAPTURE_AUTO_DELIVERY_SHOTS)
    await page.screenshot({ path: new URL("auto-delivery-manual-approval.png", shots).pathname });
  await button(card, confirm).click();
  await expect(button(pane, merge)).toBeEnabled();

  setAutomatic("auto");
  await changed(page);
  await expectBusy(button(card, waiting));
  await expectBusy(button(pane, waiting));
  await expect(button(pane, discard)).toBeDisabled();
  await expect(button(pane, refresh)).toHaveCount(0);
  await button(pane, waiting).click({ force: true });
  expect(requests).toBe(1);
  if (process.env.CASM_CAPTURE_AUTO_DELIVERY_SHOTS)
    await page.screenshot({ path: new URL("auto-delivery-waiting.png", shots).pathname });

  setState(review, "running");
  await changed(page);
  await diffTab.click();
  await expectBusy(button(pane, checkingAuto), 2);
  await expectBusy(button(card, checkingAuto));

  await page.getByRole("link", { name: /別のスレッド/ }).click();
  await expect(pane.getByRole("heading", { name: "別のスレッド" })).toBeVisible();
  await expectBusy(button(card, checkingAuto));
  await button(card, "スレッドを開く").click();
  await closeTab.click();
  await expectBusy(button(pane, checkingAuto));

  for (const [stage, label] of [
    ["checks", "チェック待ち"],
    ["merging", "マージ待ち"],
  ] as const) {
    setState({ stage, owner: "hub", label: `未納品（${label}）`, next: label, reason: null });
    await changed(page);
    await expectBusy(button(pane, "統合中…"));
    await expect(pane.locator(".sub-guide")).toContainText(`未納品（${label}）`);
  }
  await page.reload();
  await closeTab.click();
  await expectBusy(button(pane, "統合中…"));

  setAutomatic("auto", "最新コミットの verify が通過していません");
  setState(review, "failed");
  await changed(page);
  await expect(button(pane, confirm)).toBeEnabled();
  await expect(button(card, confirm)).toBeEnabled();
  await expect(button(pane, discard)).toBeEnabled();
  await expect(button(pane, merge)).toHaveCount(0);

  setAutomatic("auto");
  setState({ ...review, stage: "stopped", reason: "衝突を確認して納品案を見直してください" });
  await changed(page);
  await expect(pane.locator(".thread-processing")).toHaveCount(0);
  await expect(card).toContainText("衝突を確認して納品案を見直してください");
  await expect(button(pane, confirm)).toBeEnabled();
});

test("one preview stays pending across the card, both diff buttons, and tab changes", async ({
  page,
}) => {
  const { pane, card, diffTab, closeTab, setState } = await fixture(page);
  const held = Promise.withResolvers<void>();
  let requests = 0;
  await page.route(endpoint, async (route) => {
    requests++;
    await held.promise;
    await route.fulfill({ json: challenge });
  });
  try {
    await page.goto(workspace);
    await closeTab.click();
    const idle = button(pane, confirm);
    await expect(idle).toBeEnabled();
    await expect(button(card, confirm)).toBeEnabled();
    await capture(page, "idle");
    await idle.dblclick();
    const busy = button(pane, checking);
    await expectBusy(busy);
    await expectBusy(button(card, checking));
    const background = await busy.evaluate((element) => getComputedStyle(element).backgroundColor);
    await busy.hover();
    await expect(busy).toHaveCSS("background-color", background);
    await expect(busy.locator(".pending-spinner")).toHaveCSS("animation-name", "pending-spin");
    await capture(page, "busy");

    setState(updating);
    await changed(page);
    await expect(pane.locator(".sub-guide")).toContainText(updating.label);
    await diffTab.click();
    await expectBusy(button(pane, checking), 2);
    await expectBusy(button(card, checking));
    await button(card, checking).click({ force: true });
    await expect.poll(() => requests).toBe(1);

    setState(review, undefined, false);
    await changed(page);
    await expect(pane.getByText("変更差分なし", { exact: true })).toBeVisible();
    await expectBusy(button(pane, checking));
    await page.getByRole("link", { name: /別のスレッド/ }).click();
    await expect(pane.getByRole("heading", { name: "別のスレッド" })).toBeVisible();
    await expectBusy(button(card, checking));

    setState(review);
    held.resolve();
    await expect(button(card, merge)).toBeEnabled();
    await button(card, "スレッドを開く").click();
    await closeTab.click();
    await expect(pane.getByRole("region", { name: "納品案" })).toBeVisible();
    await expect(button(pane, merge)).toBeEnabled();
    await expect(button(page, confirm)).toHaveCount(0);
    expect(requests).toBe(1);
  } finally {
    held.resolve();
  }
});

test("verification survives polling and a failed preview can be retried and refreshed", async ({
  page,
}) => {
  const { pane, card, closeTab, setState } = await fixture(page, false);
  const failed = Promise.withResolvers<void>();
  const refreshed = Promise.withResolvers<void>();
  let requests = 0;
  await page.route(endpoint, async (route) => {
    requests++;
    if (requests === 1) {
      await failed.promise;
      await route.fulfill({ status: 409, json: { error: "納品案の準備に失敗しました" } });
    } else {
      if (requests === 3) await refreshed.promise;
      await route.fulfill({ json: challenge });
    }
  });
  try {
    await page.clock.install();
    setState(review, "running");
    await page.goto(workspace);
    await closeTab.click();
    await expectBusy(button(pane, "検査中…"));
    await expectBusy(button(card, "検査中…"));
    expect(requests).toBe(0);

    setState(review, "passed");
    await page.clock.runFor(5_100);
    await expect(button(card, confirm)).toBeEnabled();
    await button(card, confirm).click();
    await expectBusy(button(pane, checking));
    setState(updating);
    failed.resolve();
    // Beside the button, not a toast; the server's words stay behind 詳細.
    const problem = pane.locator(".plan-problem");
    await expect(problem).toContainText("納品案を表示できません");
    await expect(problem.locator("details")).toContainText("納品案の準備に失敗しました");
    await expectBusy(button(pane, "統合中…"));
    await expectBusy(button(card, "統合中…"));
    setState(review);
    await page.clock.runFor(5_100);
    await expect(button(card, confirm)).toBeEnabled();
    await expect(button(pane, confirm)).toBeEnabled();
    await expect(button(pane, confirm)).not.toHaveAttribute("aria-busy", "true");

    await button(pane, confirm).click();
    await expect(button(card, refresh)).toBeEnabled();
    await button(card, refresh).click();
    await expectBusy(button(card, "納品案を更新中…"));
    await expectBusy(button(pane, "納品案を更新中…"));
    await expect(button(pane, merge)).toBeDisabled();
    refreshed.resolve();
    await expect(button(card, refresh)).toBeEnabled();
    await expect(button(pane, merge)).toBeEnabled();
    expect(requests).toBe(3);
  } finally {
    failed.resolve();
    refreshed.resolve();
  }
});

for (const direct of [true, false]) {
  test(
    "approval and plan show the signed delivery route " + (direct ? "direct" : "pr"),
    async ({ page }) => {
      const { pane, card, closeTab } = await fixture(page);
      await page.route(endpoint, (route) =>
        route.fulfill({
          json: { ...challenge, plan: direct ? { ...plan, route: "direct" } : plan },
        }),
      );
      await page.goto(workspace);
      await closeTab.click();
      await button(card, confirm).click();
      await expect(button(card, merge)).toBeEnabled();
      const detail = pane.getByRole("region", { name: "納品案" });
      await expect(detail).toBeVisible();
      await expect(detail.getByText(plan.message!.subject, { exact: true })).toBeVisible();
      if (direct) {
        await expect(detail.getByText("PR 概要")).toHaveCount(0);
        await expect(card.locator(".option-consequence")).toContainText("origin/main に直接 push");
        await expect(card.locator(".option-consequence")).not.toContainText("PR");
        await expect(detail.locator(".plan-rows")).not.toHaveCount(0);
        await expect(detail.locator(".plan-row").filter({ hasText: "直接 push" })).toContainText(
          "origin/main",
        );
        if (process.env.CASM_CAPTURE_ROUTE_SHOTS) {
          await card
            .locator(".card-delivery")
            .screenshot({ path: new URL("delivery-approval-direct.png", shots).pathname });
          await detail.screenshot({ path: new URL("delivery-plan-direct.png", shots).pathname });
        }
      } else {
        await expect(card.locator(".option-consequence")).toContainText("PR の必須チェック");
        await expect(detail.getByText("PR", { exact: true })).toBeVisible();
        await expect(detail.getByText(plan.message!.description, { exact: true })).toBeVisible();
        if (process.env.CASM_CAPTURE_COPY)
          await detail.screenshot({ path: new URL("delivery-copy.png", shots).pathname });
      }
    },
  );
}
