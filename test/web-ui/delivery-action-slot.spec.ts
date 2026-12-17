// CASM_TEST_CHROMIUM: included in the worktree host check (docs/verify-ui.md).
import { expect, test, type Locator, type Page } from "@playwright/test";
import { diagnoseProject } from "../../src/project/diagnostics.ts";
import { expectPageFits } from "./page-width.ts";
import { describeWebPlan } from "../../src/project/web/client/model/delivery.ts";
import type { DeliveryPlan, DeliveryStatus } from "../../src/project/types.ts";
import {
  at,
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

test.use({
  colorScheme: "light",
});

const secure = origin.replace("http:", "https:");
const id = "t-00000001";
const path = base + "/threads/" + id;
const confirm = "納品案を確認";
const checking = "納品案を確認中…";
const approve = "main への取り込みを承認";
const plan: DeliveryPlan = {
  id: "759ad1375a8c1556",
  repo: "/work/project",
  branch: "casm/palette",
  localBranch: "casm/palette",
  target: "main",
  defaultBranch: "main",
  head: "a".repeat(40),
  remote: "origin",
  remoteId: "example/project",
  remoteBranch: "casm/palette",
  previousRemoteHead: null,
  worktree: "/work/palette",
  cloudSource: null,
  intermediate: false,
  method: "merge commit",
};

async function fixture(page: Page, diffKind: "long" | "short" | "none", verified = false) {
  const delivery: DeliveryStatus = {
    stage: "review",
    review: { head: "a".repeat(40), at: "2026-12-08T10:42:00+09:00", checks: "報告とテストを確認" },
    owner: "人",
    label: "未納品（承認待ち）",
    next: "納品案を確認する",
    reason: null,
  };
  const worker = { ...thread(id, "配色の変更", "review_ready"), branch: plan.branch, delivery };
  const coord = thread("coord", "調整役", "idle");
  const events = Array.from({ length: 20 }, (_, i) =>
    event(i + 1, "post", { text: "作業の進捗を確認しました。" }),
  );
  const lines = diffKind === "long" ? 90 : 1;
  const diff = {
    branch: plan.branch,
    files: " palette.txt | 1 +",
    patch: [
      "diff --git a/palette.txt b/palette.txt",
      "--- /dev/null",
      "+++ b/palette.txt",
      `@@ -0,0 +1,${lines} @@`,
      ...Array.from({ length: lines }, (_, i) => "+color " + i),
    ].join("\n"),
    truncated: false,
  };
  const service = { running: true, generation: "a", updateAvailable: false };
  const inbox = {
    hub: service,
    threads: [coord, worker],
    replies: [],
    coordinator: { agent: "codex", model: null, effort: null },
  };
  const summary = { counts: { total: 1, ask: 0, stop: 0, delivery: 1 }, cursor: 1 };
  const diagnostics = verified
    ? diagnoseProject(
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
        inbox.threads,
        { running: true, ssh: null, maxConcurrent: null, activeCount: 0, activeWorkers: [] },
      )
    : null;
  if (diagnostics) diagnostics.threads[id]!.verifyState = "passed";
  await serveWorkspace(
    page,
    {
      "/api/projects": [{ name: project, cards: 0, open: 1, threads: 1 }],
      "/api/system": { staticHash, web: service, hub: service },
      "/api/models": { agents: [] },
      [base + "/diagnostics"]: diagnostics,
      [base + "/inbox"]: inbox,
      [base + "/decisions"]: {
        items: [
          {
            id: "delivery:" + id,
            kind: "delivery",
            thread: id,
            title: worker.title,
            stage: "review",
            reason: delivery.label,
          },
        ],
        ...summary,
      },
      [base + "/decisions/summary"]: summary,
      [base + "/files"]: { files: [] },
      [base + "/memory"]: { topics: [] },
      [base + "/threads/coord"]: response(coord, events),
      [path]: { ...response(worker, []), diff: diffKind === "none" ? null : diff },
    },
    secure,
  );
  return inbox;
}

function rect(control: Locator) {
  return control.evaluate((el) => {
    const { x, y, width, height } = el.getBoundingClientRect();
    return { x, y, width, height };
  });
}

async function capture(page: Page, entry: string, state: string) {
  await page.screenshot({
    animations: "disabled",
    fullPage: entry === "decisions" && state === "ready",
    path: new URL(
      `${entry === "decisions" ? "decision-delivery" : "delivery-slot"}-${state}-390.png`,
      shots,
    ).pathname,
  });
}

for (const width of [320, 360, 390, 1440]) {
  for (const entry of [
    "card",
    ...(width === 390 ? ["verified card"] : []),
    "banner",
    "decisions",
    "close",
    "short diff",
    "long diff top",
    "long diff bottom",
  ]) {
    const card = entry === "card" || entry === "verified card";
    if (width === 320 && !card) continue;
    test(`${entry} keeps the delivery button in place at ${width}px`, async ({ page }) => {
      // At the shorter heights the expanded decision makes the document scrollable.
      const height = entry === "decisions" && width !== 390 ? 540 : width > 390 ? 900 : 844;
      await page.setViewportSize({ width, height });
      const inbox = await fixture(
        page,
        entry.startsWith("long") ? "long" : "short",
        entry === "verified card",
      );
      const workspace = `${secure}/#/p/${project}`;
      const viaWorkspace = card || entry === "banner" || entry === "decisions";
      await page.goto(viaWorkspace ? workspace : workspace + "/t/" + id);
      if (entry === "banner") {
        const banner = page.locator(".coordinator-status");
        await banner.locator("summary").click();
        await banner.getByRole("button", { name: "配色の変更" }).click();
      }
      if (entry === "decisions") {
        await page.getByRole("link", { name: /判断集中ビュー/ }).click();
      }
      const pane = page.getByRole("region", {
        name: card ? "調整役との会話" : "スレッドの会話",
      });
      if (entry === "banner") {
        await pane.getByRole("button", { name: "スレッドを閉じる", exact: true }).click();
      } else if (!card && entry !== "decisions") {
        await pane
          .getByRole("tab", {
            name: entry === "close" ? /^採否・終了$/ : /^差分/,
          })
          .click();
      }
      const area = card
        ? pane.locator(`[data-card="delivery:${id}"]`)
        : entry === "decisions"
          ? page.locator(".decision-detail")
          : pane.locator(".merge-box").nth(entry === "long diff bottom" ? 1 : 0);
      const button = area.getByRole("button", { name: confirm, exact: true });
      const details = area.locator(".plan, .delivery-plan, .decision-plan");
      if (entry === "verified card") {
        await expect(area.getByText("検査 通過")).toBeVisible();
        expect((await rect(area)).height).toBeLessThanOrEqual(84);
      }
      if (card && width <= 390)
        await expect(pane.locator(".coordinator-status")).toHaveCSS("height", "42px");
      await button.scrollIntoViewIfNeeded();
      await expect(button).toBeInViewport();
      await expect(details).toHaveCount(0);
      await expectPageFits(page);
      const before = await rect(button);
      const screenshot =
        (entry === "decisions" || entry === "close") &&
        width === 390 &&
        process.env.CASM_CAPTURE_DELIVERY_SLOT_SHOTS;
      if (screenshot) await capture(page, entry, "idle");

      const target =
        entry === "long diff bottom" || (entry === "decisions" && width === 360)
          ? "release/" + "mobile-review-".repeat(8)
          : "main";
      const approvalLabel = target + " への取り込みを承認";
      const challenge = Promise.withResolvers<void>();
      const refreshed = Promise.withResolvers<void>();
      let requests = 0;
      await page.route("**" + path + "/close-challenge", async (route) => {
        requests++;
        await challenge.promise;
        await route.fulfill({ json: { plan: { ...plan, target, defaultBranch: target } } });
      });
      await page.route("**" + base + "/inbox", async (route) => {
        await refreshed.promise;
        await route.fulfill({ json: inbox });
      });
      // Observe the actual clicked node before React's event handler returns to the browser,
      // then at DOM updates and paint boundaries until the enabled approval replaces its label.
      const observation = await button.evaluateHandle(
        (el, labels) => {
          const control = el as HTMLButtonElement;
          const failures: string[] = [];
          let done = false;
          function check() {
            const label = control.textContent;
            if (label === labels.approve && !control.disabled) {
              done = true;
              observer.disconnect();
            } else if (
              !control.isConnected ||
              !control.disabled ||
              control.getAttribute("aria-busy") !== "true" ||
              label !== labels.checking ||
              !control.querySelector(".pending-spinner svg")
            ) {
              failures.push(label ?? "(detached)");
            }
          }
          const observer = new MutationObserver(check);
          const fetch = window.fetch;
          window.fetch = (...args) => {
            if (String(args[0]).endsWith("/close-challenge")) check();
            return fetch(...args);
          };
          document.addEventListener(
            "click",
            () => {
              check();
              observer.observe(control.parentElement!, {
                childList: true,
                subtree: true,
                attributes: true,
              });
              function frame() {
                if (done) return;
                check();
                if (!done) requestAnimationFrame(frame);
              }
              requestAnimationFrame(frame);
            },
            { once: true },
          );
          return { failures, finished: () => done };
        },
        { checking, approve: approvalLabel },
      );
      try {
        await button.click();
        const busy = area.getByRole("button", { name: checking });
        await expect(busy).toBeDisabled();
        await expect(busy).toHaveAttribute("aria-busy", "true");
        await expect(busy.locator(".pending-spinner svg")).toBeVisible();
        expect(await rect(busy)).toEqual(before);
        await expectPageFits(page);
        await expect(details).toHaveCount(0);
        await busy.evaluate((el) => (el as HTMLButtonElement).click());
        if (screenshot) await capture(page, entry, "busy");
        const refetch = page.waitForRequest("**" + base + "/inbox");
        challenge.resolve();
        await refetch;
        await expect(busy).toBeDisabled();
        await expect(area.getByRole("button", { name: approvalLabel, exact: true })).toHaveCount(0);
        await expect(details).toHaveCount(0);
        refreshed.resolve();
        const approvals = area.getByRole("button", { name: approvalLabel, exact: true });
        const ready = approvals.first();
        await expect(ready).toBeEnabled();
        await expect.poll(() => observation.evaluate((result) => result.finished())).toBe(true);
        // Include ResizeObserver and the chat's follow-the-latest scroll adjustment.
        await page.evaluate(
          () =>
            new Promise<void>((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
            ),
        );
        expect(await rect(ready)).toEqual(before);
        if (card) {
          const branch = ready.getByText(target, { exact: true });
          await expect(branch).toBeVisible();
          expect(await branch.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
        }
        await expect(details).toBeVisible();
        const fullText = area.locator("pre.delivery-plan, pre.decision-plan, .plan-raw pre");
        expect(await fullText.textContent()).toBe(
          describeWebPlan({ ...plan, target, defaultBranch: target }),
        );
        const detailRect = await rect(details);
        expect(detailRect.y).toBeGreaterThanOrEqual(before.y + before.height);
        await expect(approvals).toHaveCount(entry === "decisions" ? 2 : 1);
        await ready.click({ trial: true });
        expect(await observation.evaluate((result) => result.failures)).toEqual([]);
        expect(requests).toBe(1);
        await expectPageFits(page);
        if (entry === "verified card" && process.env.CASM_CAPTURE_DELIVERY_SLOT_SHOTS) {
          await ready.evaluate((el) => el.scrollIntoView({ block: "center" }));
          await page.screenshot({
            path: new URL("delivery-card-verified-390.png", shots).pathname,
            animations: "disabled",
          });
        }
        if (screenshot) await capture(page, entry, "ready");
        if (entry === "decisions") {
          const bottom = approvals.last();
          expect((await rect(bottom)).y).toBeGreaterThanOrEqual(detailRect.y + detailRect.height);
          const signing = Promise.withResolvers<void>();
          let signatures = 0;
          await page.route("**" + path + "/close-challenge", async (route) => {
            signatures++;
            expect(route.request().postDataJSON()).toEqual({
              verdict: "adopted",
              merge: true,
              planId: plan.id,
            });
            await signing.promise;
            await route.fulfill({ status: 409, json: { error: "納品案を再確認してください" } });
          });
          try {
            await (width === 360 ? bottom : ready).click();
            const approving = area.getByRole("button", { name: "承認中…" });
            await expect(approving).toHaveCount(2);
            for (const control of await approving.all()) {
              await expect(control).toBeDisabled();
              await expect(control).toHaveAttribute("aria-busy", "true");
              await expect(control.locator(".pending-spinner svg")).toBeVisible();
              await control.evaluate((el) => (el as HTMLButtonElement).click());
            }
          } finally {
            signing.resolve();
          }
          await expect(button).toBeEnabled();
          expect(signatures).toBe(1);
        }
        console.log({ entry, viewport: width, ...before });
      } finally {
        challenge.resolve();
        refreshed.resolve();
      }
    });
  }
}

test("a preview opened from Close remains available in a diff without a patch", async ({
  page,
}) => {
  await fixture(page, "none");
  const held = Promise.withResolvers<void>();
  await page.route("**" + path + "/close-challenge", async (route) => {
    await held.promise;
    await route.fulfill({ json: { plan } });
  });
  try {
    await page.goto(`${secure}/#/p/${project}/t/${id}`);
    const pane = page.getByRole("region", { name: "スレッドの会話" });
    await pane.getByRole("tab", { name: /^採否・終了$/ }).click();
    await pane.getByRole("button", { name: confirm, exact: true }).click();
    const diffTab = pane.getByRole("tab", { name: /^差分/ });
    await diffTab.click();
    await expect(diffTab).toHaveAttribute("aria-selected", "true");
    const busy = pane.getByRole("button", { name: checking });
    await expect(busy).toBeDisabled();
    const before = await rect(busy);
    held.resolve();
    const ready = pane.getByRole("button", { name: approve });
    await expect(ready).toBeEnabled();
    expect(await rect(ready)).toEqual(before);
  } finally {
    held.resolve();
  }
});
