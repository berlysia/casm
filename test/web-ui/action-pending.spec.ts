import { expect, test, type Locator, type Page } from "@playwright/test";
import type { DeliveryPlan, DeliveryStatus } from "../../src/project/types.ts";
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
} from "./shot-fixture.ts";

const secure = origin.replace("http:", "https:");
const workspace = secure + "/#/p/" + project;
const id = "t-00000001";
const other = "t-00000002";
const threadPath = base + "/threads/" + id;
const integrating = "統合処理中…";
const delivering = "統合処理中…（納品中）";
const review = {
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
const updating = {
  stage: "updating",
  owner: "hub",
  label: "未納品（既定の枝を取り込み中）",
  next: "取り込み後に再検査する",
  reason: null,
};
const integrated = {
  stage: "integrated",
  review: review.review,
  owner: "人",
  label: "未納品（中間統合済み）",
  next: "既定の枝への納品案を確認する",
  reason: null,
};
const pendingPr = {
  stage: "pushed",
  owner: "hub",
  label: "未納品（PR 待ち）",
  next: "PR を作成または再利用する",
  reason: null,
};
const plan: DeliveryPlan = {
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
const options = {
  challenge: "AQ",
  rpId: new URL(secure).hostname,
  allowCredentials: [{ id: "AQ", type: "public-key" }],
};
const service = { running: true, generation: "a", updateAvailable: false };
const system = { staticHash, web: service, hub: service };
const diff = {
  branch: plan.branch,
  files: " palette.txt | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)",
  patch:
    "diff --git a/palette.txt b/palette.txt\n--- a/palette.txt\n+++ b/palette.txt\n@@ -1 +1 @@\n-blue\n+ocean blue\n",
  truncated: false,
};

async function fixture(page: Page, initialDelivery: DeliveryStatus = review) {
  const coord = thread("coord", "調整役", "idle");
  const subject = {
    ...thread(id, "配色の変更", "review_ready"),
    branch: plan.branch,
    targetRef: "refs/heads/main",
    createdSeq: 2,
  };
  const question = thread(other, "別のスレッド", "blocked");
  question.cards = [
    {
      card: "c-4",
      seq: 4,
      thread: other,
      origin: "agent",
      question: "どちらの案で進めますか",
      options: [
        { label: "青", consequence: "青を使う" },
        { label: "赤", consequence: "赤を使う" },
      ],
      recommended: 0,
      cardSha256: "fixture",
      about: null,
      irreversible: true,
      proceeding: false,
      tainted: false,
      answered: null,
      withdrawn: null,
    },
  ];
  const coordEvents = [event(3, "report", { origin: "hub", about: id, state: "review_ready" })];
  const responses: Record<string, unknown> = {
    "/api/projects": [{ name: project, cards: 1, open: 2, threads: 2 }],
    "/api/system": system,
    "/api/models": { agents: [] },
    [base + "/diagnostics"]: null,
    [base + "/memory"]: { topics: [] },
    [base + "/files"]: { files: [] },
    [base + "/threads/coord"]: response(coord, coordEvents),
    [base + "/threads/" + other]: response(question, [event(4, "ask", { thread: other })]),
    [threadPath + "/close-challenge"]: { ...options, plan },
  };
  function setDelivery(delivery: DeliveryStatus) {
    const view = { ...subject, delivery };
    responses[base + "/inbox"] = {
      hub: { running: true },
      threads: [coord, view, question],
      replies: [],
      coordinator: { agent: "codex", model: null, effort: null },
    };
    responses[threadPath] = { ...response(view, []), diff };
  }
  setDelivery(initialDelivery);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.exposeFunction("reportPendingCspViolation", (message: string) => errors.push(message));
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (violation) => {
      const report = Reflect.get(window, "reportPendingCspViolation");
      void report(violation.effectiveDirective + ": " + violation.blockedURI);
    });
    // Firefox exercises the UI with a fixture assertion. No device passkey is required.
    Object.defineProperty(navigator.credentials, "get", {
      value: async () => {
        const bytes = new Uint8Array([1]).buffer;
        const assertion = Object.create(AuthenticatorAssertionResponse.prototype, {
          clientDataJSON: { value: bytes },
          authenticatorData: { value: bytes },
          signature: { value: bytes },
        });
        return Object.create(PublicKeyCredential.prototype, {
          id: { value: "AQ" },
          response: { value: assertion },
        });
      },
    });
  });
  await serveWorkspace(page, responses, secure);
  return { responses, setDelivery, errors };
}

async function checkBusy(button: Locator) {
  await expect(button).toBeVisible();
  await expect(button).toBeDisabled();
  await expect(button).toHaveAttribute("aria-busy", "true");
  const spinner = button.locator(".pending-spinner");
  await expect(spinner.locator("svg")).toBeVisible();
  await expect(spinner).toHaveCSS("animation-name", "pending-spin");
}

async function capture(page: Page, name: string) {
  if (process.env.CASM_CAPTURE_PENDING_SHOTS) {
    const toast = page.locator("#status-close");
    if (await toast.isVisible()) await toast.click();
    await page.screenshot({ path: new URL(name + ".png", shots).pathname });
  }
}

test("approval stays locked across threads and sections until Hub finishes the delivery", async ({
  page,
  context,
}) => {
  const { setDelivery, errors } = await fixture(page);
  const preview = Promise.withResolvers<void>();
  const close = Promise.withResolvers<void>();
  let approvals = 0;
  await page.route("**" + threadPath + "/close-challenge", async (route) => {
    if (!route.request().postDataJSON().planId) await preview.promise;
    await route.fulfill({ json: { ...options, plan } });
  });
  await page.route("**" + threadPath + "/close", async (route) => {
    ++approvals;
    await close.promise;
    setDelivery(pendingPr);
    await route.fulfill({ json: { seq: 10, planId: plan.id } });
  });
  const pane = page.getByRole("region", { name: "スレッドの会話" });
  const left = page.getByRole("region", { name: "スレッド一覧" });
  const main = page.getByRole("region", { name: "調整役との会話" });
  const card = main.locator(`[data-card="delivery:${id}"]`);
  const row = left.getByRole("link", { name: /配色の変更/ });
  const header = pane.locator(".sub-head .thread-processing");
  const guide = pane.locator(".sub-guide [role=status]");
  const nav = page.getByRole("tablist", { name: "表示する欄" });
  try {
    await page.goto(workspace + "/t/" + id);
    await main.getByText("未納品 1 件", { exact: false }).click();
    await pane.getByRole("tab", { name: "採否・終了", exact: true }).click();
    await pane.getByRole("button", { name: "納品案を確認", exact: true }).click();
    await checkBusy(pane.getByRole("button", { name: "納品案を確認中…" }));
    preview.resolve();
    await pane.getByRole("button", { name: "main への取り込みを承認" }).click();
    const merging = pane.getByRole("button", { name: "統合中…" });
    await checkBusy(merging);
    await expect(pane.locator(".chat")).toHaveCount(0);
    await expect(page.locator("[style]")).toHaveCount(0);
    await expect(row).toContainText(integrating);
    await expect(header).toHaveText(integrating);
    await expect(guide).toContainText(integrating);
    await expect(card).toContainText(integrating);
    await expect(main.locator(".delivery-item")).toContainText(integrating);
    await expect(pane.getByRole("button", { name: /破棄/ })).toBeDisabled();
    await expect(pane.getByRole("button", { name: "中間統合先を変更" })).toBeDisabled();
    await capture(page, "action-pending-state");

    await left.getByRole("link", { name: /別のスレッド/ }).click();
    await expect(pane.getByRole("heading", { name: "別のスレッド" })).toBeVisible();
    await expect(pane.getByRole("textbox", { name: "スレッドへの発言", exact: true })).toBeEnabled();
    await expect(row).toContainText(integrating);
    await card.getByRole("button", { name: "スレッドを開く" }).click();
    await expect(header).toHaveText(integrating);
    await expect(pane.getByRole("textbox", { name: "スレッドへの発言", exact: true })).toBeDisabled();
    await pane.getByRole("tab", { name: /差分/ }).click();
    await checkBusy(merging);
    await expect(pane.locator(".chat")).toHaveCount(0);
    await expect(guide).toContainText(integrating);

    await page.setViewportSize({ width: 390, height: 844 });
    await nav.getByRole("tab", { name: /スレッド一覧/ }).click();
    await expect(row).toBeVisible();
    await expect(row).toContainText(integrating);
    await nav.getByRole("tab", { name: /配色の変更/ }).click();
    await expect(header).toBeVisible();
    await expect(header).toHaveText(integrating);
    const closeTab = pane.getByRole("tab", { name: "採否・終了", exact: true });
    await closeTab.click();
    await expect(closeTab).toHaveAttribute("aria-selected", "true");
    await expect(pane.getByRole("button", { name: /破棄/ })).toBeVisible();
    await checkBusy(merging);
    await capture(page, "action-pending-mobile");
    expect(approvals).toBe(1);

    close.resolve();
    await expect(header).toHaveText(delivering);
    await checkBusy(merging);
    await page.setViewportSize({ width: 1440, height: 900 });

    const separate = await context.newPage();
    try {
      const server = await fixture(separate, updating);
      await separate.goto(workspace + "/t/" + id);
      const right = separate.getByRole("region", { name: "スレッドの会話" });
      await expect(separate.locator(".thread-row", { hasText: "配色の変更" })).toContainText(
        delivering,
      );
      await expect(right.locator(".sub-head")).toContainText(delivering);
      await expect(right.locator(".sub-guide")).toContainText("未納品（デフォルトブランチを取り込み中）");
      await right.getByRole("tab", { name: /差分/ }).click();
      await checkBusy(right.getByRole("button", { name: "統合中…" }));
      await expect(right.locator(".chat")).toHaveCount(0);
      await capture(separate, "action-pending-delivery");
      await right.getByRole("tab", { name: "採否・終了", exact: true }).click();
      await checkBusy(right.getByRole("button", { name: "統合中…" }));
      await expect(right.locator(".sub-guide")).toContainText(delivering);
      await separate.reload();
      await expect(right.locator(".sub-head")).toContainText(delivering);
      server.setDelivery(integrated);
      await separate.getByRole("button", { name: "最新状態を再取得" }).click();
      await expect(right.locator(".sub-head .thread-processing")).toHaveCount(0);
      await right.getByRole("tab", { name: "採否・終了", exact: true }).click();
      await expect(right.getByRole("button", { name: "納品案を確認", exact: true })).toBeEnabled();
      expect(server.errors).toEqual([]);
    } finally {
      await separate.close();
    }
    expect(errors).toEqual([]);
  } finally {
    preview.resolve();
    close.resolve();
  }
});

test("the pressed guide button shows the lazy diff loading state", async ({ page }) => {
  const { errors } = await fixture(page);
  const release = Promise.withResolvers<void>();
  const requested = Promise.withResolvers<void>();
  await page.route(/\/assets\/diff2html-[\w-]+\.js$/, async (route) => {
    requested.resolve();
    await release.promise;
    await route.fallback();
  });
  const pane = page.getByRole("region", { name: "スレッドの会話" });
  try {
    await page.goto(workspace + "/t/" + id);
    await pane.locator(".sub-guide").getByRole("button", { name: "変更差分を見る" }).click();
    await requested.promise;
    await checkBusy(pane.locator(".sub-guide").getByRole("button", { name: "読み込み中…" }));
    await expect(pane.getByRole("tab", { name: "会話" })).toHaveAttribute("aria-selected", "true");
    await expect(pane).toHaveAttribute("aria-busy", "true");
    await capture(page, "action-pending-diff");
  } finally {
    release.resolve();
  }
  await expect(pane.getByRole("tab", { name: /差分/ })).toHaveAttribute("aria-selected", "true");
  await expect(pane.getByText("ocean blue", { exact: true })).toBeVisible();
  await expect(pane.locator(".chat")).toHaveCount(0);
  await expect(pane).not.toHaveAttribute("aria-busy", "true");
  expect(errors).toEqual([]);
});

test("answering, closing, and changing the target show progress and release their locks", async ({
  page,
}) => {
  const { errors } = await fixture(page);
  const answer = Promise.withResolvers<void>();
  const close = Promise.withResolvers<void>();
  const target = Promise.withResolvers<void>();
  await page.route("**" + base + "/cards/c-4/challenge", (route) =>
    route.fulfill({ json: options }),
  );
  await page.route("**" + base + "/cards/c-4/answer", async (route) => {
    await answer.promise;
    await route.fulfill({ status: 409, json: { error: "回答を確認できませんでした" } });
  });
  await page.route("**" + threadPath + "/close", async (route) => {
    await close.promise;
    await route.fulfill({ status: 409, json: { error: "終了を確認できませんでした" } });
  });
  await page.route("**" + threadPath + "/target", async (route) => {
    await target.promise;
    await route.fulfill({ json: {} });
  });
  const pane = page.getByRole("region", { name: "スレッドの会話" });
  try {
    await page.goto(workspace + "/t/" + other);
    await pane.getByRole("button", { name: "1. 青（推奨）" }).click();
    await checkBusy(pane.getByRole("button", { name: "回答中…" }));
    await expect(pane.getByRole("button", { name: "2. 赤" })).toBeDisabled();
    await expect(pane.getByRole("button", { name: "2. 赤" })).not.toHaveAttribute(
      "aria-busy",
      "true",
    );
    answer.resolve();
    await expect(pane.getByRole("button", { name: "1. 青（推奨）" })).toBeEnabled();
    await page.getByRole("link", { name: /配色の変更/ }).click();
    await pane.getByRole("tab", { name: "採否・終了", exact: true }).click();
    await pane.getByRole("button", { name: /破棄/ }).click();
    await checkBusy(pane.getByRole("button", { name: "処理中…" }));
    await expect(pane.locator(".sub-head")).toContainText("終了処理中…");
    close.resolve();
    await expect(pane.getByRole("button", { name: /破棄/ })).toBeEnabled();
    await expect(pane.locator(".sub-head .thread-processing")).toHaveCount(0);
    await pane.getByRole("textbox", { name: "中間統合先" }).fill("refs/heads/review");
    await pane.getByRole("button", { name: "中間統合先を変更" }).click();
    await checkBusy(pane.getByRole("button", { name: "変更中…" }));
    await expect(pane.getByRole("button", { name: /破棄/ })).toBeDisabled();
    target.resolve();
    await expect(pane.getByRole("button", { name: "中間統合先を変更" })).toBeEnabled();
    expect(errors).toEqual([]);
  } finally {
    answer.resolve();
    close.resolve();
    target.resolve();
  }
});

test("management and system actions report progress on the submitted button", async ({ page }) => {
  const { responses, errors } = await fixture(page);
  const archiving = Promise.withResolvers<void>();
  const restarting = Promise.withResolvers<void>();
  const managed = { name: project, projectId: "sample", revision: 3, archivedAt: null };
  responses["/api/projects/manage"] = {
    active: [managed],
    archived: [],
    proposals: [],
    repos: [plan.repo],
  };
  responses[base + "/archive-challenge"] = options;
  responses["/api/system/restart-challenge"] = { ...options, opId: "op-1" };
  await page.route("**" + base + "/archive", async (route) => {
    await archiving.promise;
    responses["/api/projects"] = [];
    responses["/api/projects/manage"] = {
      active: [],
      archived: [{ ...managed, revision: 4, archivedAt: "2026-12-08" }],
      proposals: [],
      repos: [plan.repo],
    };
    await route.fulfill({ json: {} });
  });
  await page.route("**/api/system/restart", async (route) => {
    await restarting.promise;
    responses["/api/system"] = { ...system, hub: { ...service, generation: "b" } };
    await route.fulfill({ json: {} });
  });

  try {
    await page.goto(secure + "/#/");
    const projectOptions = page.getByRole("button", { name: project + " のオプション" });
    await projectOptions.click();
    await page.getByRole("button", { name: "アーカイブ", exact: true }).click();
    await page.getByRole("button", { name: "アーカイブ（passkey）" }).click();
    await checkBusy(page.getByRole("button", { name: "アーカイブ中…" }));
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "プロジェクトをアーカイブ" })).toBeVisible();
    archiving.resolve();
    await projectOptions.click();
    await expect(page.getByRole("button", { name: "復元", exact: true })).toBeEnabled();

    await page.getByRole("button", { name: "システム", exact: true }).click();
    await page.getByRole("button", { name: "Hub 再起動" }).click();
    await checkBusy(page.getByRole("button", { name: "再起動中…" }));
    const webRestart = page.getByRole("button", { name: "Web 再起動" });
    await expect(webRestart).toBeDisabled();
    await expect(webRestart).not.toHaveAttribute("aria-busy", "true");
    restarting.resolve();
    await expect(page.getByRole("button", { name: "Hub 再起動" })).toBeEnabled();
    expect(errors).toEqual([]);
  } finally {
    archiving.resolve();
    restarting.resolve();
  }
});
