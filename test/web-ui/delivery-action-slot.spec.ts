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

test.use({
  browserName: "firefox",
  launchOptions: process.env.FIREFOX_BIN ? { executablePath: process.env.FIREFOX_BIN } : {},
  colorScheme: "light",
});

const secure = origin.replace("http:", "https:");
const id = "t-00000001";
const path = base + "/threads/" + id;
const confirm = "納品案を確認";
const checking = "納品案を確認中…";
const approve = "main に納品して枝を消す";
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

async function fixture(page: Page, diffKind: "long" | "short" | "none") {
  const delivery: DeliveryStatus = {
    stage: "review",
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
  await serveWorkspace(
    page,
    {
      "/api/projects": [{ name: project, cards: 0, open: 1, threads: 1 }],
      "/api/system": { staticHash, web: service, hub: service },
      "/api/models": { agents: [] },
      [base + "/diagnostics"]: null,
      [base + "/inbox"]: inbox,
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

async function capture(page: Page, state: string) {
  await page.screenshot({
    animations: "disabled",
    path: new URL(`delivery-slot-${state}-390.png`, shots).pathname,
  });
}

for (const width of [360, 390, 1440]) {
  for (const entry of ["card", "close", "short diff", "long diff top", "long diff bottom"]) {
    test(`${entry} keeps the delivery button in place at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: width > 390 ? 900 : 844 });
      const inbox = await fixture(page, entry.startsWith("long") ? "long" : "short");
      const workspace = `${secure}/#/p/${project}`;
      await page.goto(entry === "card" ? workspace : workspace + "/t/" + id);
      const pane = page.getByRole("region", {
        name: entry === "card" ? "調整役との会話" : "スレッドの会話",
      });
      if (entry !== "card") {
        await pane.getByRole("tab", { name: entry === "close" ? /^閉じる$/ : /^差分/ }).click();
      }
      const area =
        entry === "card"
          ? pane.locator(`[data-card="delivery:${id}"]`)
          : pane.locator(".merge-box").nth(entry === "long diff bottom" ? 1 : 0);
      const button = area.getByRole("button", { name: confirm, exact: true });
      await button.scrollIntoViewIfNeeded();
      await expect(button).toBeInViewport();
      const before = await rect(button);
      const screenshot =
        entry === "close" && width === 390 && process.env.CASM_CAPTURE_DELIVERY_SLOT_SHOTS;
      if (screenshot) await capture(page, "idle");

      const target =
        entry === "long diff bottom" ? "release/" + "mobile-review-".repeat(8) : "main";
      const approvalLabel = target + " に納品して枝を消す";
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
        await busy.evaluate((el) => (el as HTMLButtonElement).click());
        if (screenshot) await capture(page, "busy");
        const refetch = page.waitForRequest("**" + base + "/inbox");
        challenge.resolve();
        await refetch;
        await expect(busy).toBeDisabled();
        await expect(area.getByRole("button", { name: approvalLabel, exact: true })).toHaveCount(0);
        refreshed.resolve();
        const ready = area.getByRole("button", { name: approvalLabel, exact: true });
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
        await ready.click({ trial: true });
        await expect(area.locator(entry === "card" ? ".delivery-plan" : ".plan")).toBeVisible();
        expect(await observation.evaluate((result) => result.failures)).toEqual([]);
        expect(requests).toBe(1);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(
          0,
        );
        if (screenshot) await capture(page, "ready");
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
    await pane.getByRole("tab", { name: /^閉じる$/ }).click();
    await pane.getByRole("button", { name: confirm, exact: true }).click();
    await pane.getByRole("tab", { name: /^差分/ }).click();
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
