// An approval that cannot be given right now keeps its place and says why: in the decision
// list and the conversation card after a main sync sent it back to the coordinator, and beside
// the thread's button while the session is busy. Fixture data only; no passkey, no hub.
import { expect, type Browser, type Locator, type Page } from "@playwright/test";
import { deliveryState } from "../../src/project/delivery-state.ts";
import { decisionsOf } from "../../src/project/derive.ts";
import type { DeliveryPlan, Event } from "../../src/project/types.ts";
import type { SessionRecord } from "../../src/state.ts";
import {
  base,
  event,
  origin,
  project,
  response,
  serveWorkspace,
  staticHash,
  thread,
} from "./shot-fixture.ts";

const secure = origin.replace("http:", "https:");
const service = { running: true, generation: "a", updateAvailable: false };
const reviewed = "bc6a351f".repeat(5);
const synced = "ed914cab".repeat(5);
const outlook = "調整役が確認中です。調整役の確認が終わると、承認できるかが決まります";
export const recheckText = "main を取り込んだため、" + outlook;
export const busyText = "担当が作業中のため、まだ納品案を出せません。終わると押せます";
export const widths = [1440, 390] as const;
const moved = "t-12ac34ef";
const ready = "t-5157aa01";
const titles: Record<string, string> = {
  [moved]: "検索結果の選択色を見やすくする",
  [ready]: "会話の画面で作業中の表示を固定する",
};
const plan: DeliveryPlan = {
  id: "d8c13b02".repeat(8),
  repo: "/work/search",
  remote: "origin",
  remoteId: "team/search",
  branch: "casm/12ac34ef",
  head: synced,
  defaultBranch: "main",
  target: "main",
  method: "merge commit",
  worktree: "/work/results",
  localBranch: "casm/12ac34ef",
  remoteBranch: "casm/12ac34ef",
  previousRemoteHead: null,
  cloudSource: null,
  intermediate: false,
};

function reviewOf(id: string, seq: number, head = reviewed): Event {
  return event(seq, "thread.reviewed", {
    thread: id,
    from: "coord",
    head,
    checks: "差分とテストの結果を確認しました。",
  });
}
// hub merged main into the reviewed branch, and the merge was not a plain sync.
const sync = [
  event(3, "delivery.progress", {
    thread: moved,
    origin: "hub",
    stage: "updating",
    plan: { defaultBranch: "main" },
  }),
  event(4, "delivery.progress", {
    thread: moved,
    origin: "hub",
    stage: "review",
    mechanicalSync: false,
    syncedFrom: reviewed,
    syncedHead: synced,
  }),
];

// Serves the two threads; update() swaps in another ledger, as the hub would.
async function serve(page: Page, ids: string[], events: Event[], heads: Record<string, string>) {
  const coord = thread("coord", "調整役", "idle");
  const responses: Record<string, unknown> = {
    "/api/system": { staticHash, web: service, hub: service },
    "/api/models": { agents: [] },
    [base + "/diagnostics"]: null,
    [base + "/files"]: { files: [] },
    [base + "/memory"]: { topics: [] },
    [base + "/threads/coord"]: response(coord, []),
  };
  function update(ledger: Event[], at: Record<string, string>) {
    const views = ids.map((id) => {
      const view = thread(id, titles[id]!, "review_ready");
      view.branch = "casm/" + id.slice(2);
      view.handle = "codex:" + id;
      view.targetRef = "refs/heads/main";
      const mine = ledger.filter((e) => e.thread === id);
      view.delivery = deliveryState(
        mine,
        { worktree: { head: at[id]! } } as SessionRecord,
        view.state,
        false,
      );
      view.delivery!.automation = { state: "manual" };
      responses[base + "/threads/" + id] = response(view, mine);
      return view;
    });
    const queue = decisionsOf(ledger, views, {
      delivery: { mode: "manual" },
      spawnPolicy: "auto",
      autonomousSpawnLimit: 8,
      coordinatorTurns: 10,
    });
    responses[base + "/inbox"] = {
      threads: [coord, ...views],
      hub: service,
      replies: [],
      coordinator: { agent: "codex", model: null, effort: null },
    };
    responses[base + "/decisions"] = queue;
    responses[base + "/decisions/summary"] = { counts: queue.counts, cursor: queue.cursor };
  }
  update(events, heads);
  await serveWorkspace(page, responses, secure);
  return async (ledger: Event[], at: Record<string, string>) => {
    update(ledger, at);
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  };
}

// The decision list after the sync: the item keeps its row, says why, and leaves the count.
export async function showRecheck(page: Page): Promise<Locator> {
  await serve(page, [moved, ready], [reviewOf(moved, 1), reviewOf(ready, 2), ...sync], {
    [moved]: synced,
    [ready]: reviewed,
  });
  await page.goto(secure + "/#/p/" + project + "/decisions");
  const item = page.locator(".decision-list li").first();
  await expect(item).toContainText("確認待ち");
  await expect(item.getByRole("status").filter({ hasText: recheckText })).toBeVisible();
  await expect(item.getByRole("button", { name: "納品案を確認", exact: true })).toBeDisabled();
  await expect(page.locator(".decision-total")).toContainText("未判断 1 件");
  await expect(page.locator(".decision-total")).toContainText("調整役の確認待ち 1 件");
  return page.locator(".decision-page");
}

// Pressed before the list knew: the server's reason shows; once the coordinator reviews the
// new head, neither that note nor the old plan stays, and the button works again.
export async function showRecheckCleared(page: Page) {
  const update = await serve(page, [moved], [reviewOf(moved, 1)], { [moved]: reviewed });
  await page.route("**" + base + "/threads/" + moved + "/close-challenge", (route) =>
    route.fulfill({
      json: {
        challenge: "AQ",
        rpId: "casm.local",
        allowCredentials: [],
        plan,
        recheck: recheckText,
      },
    }),
  );
  await page.goto(secure + "/#/p/" + project + "/decisions");
  const item = page.locator(".decision-list li").first();
  const confirm = item.getByRole("button", { name: "納品案を確認", exact: true });
  await confirm.click();
  await expect(item.locator(".plan-problem")).toContainText(recheckText);
  await expect(item.locator(".decision-plan")).toHaveCount(0);

  await update([reviewOf(moved, 1), ...sync], { [moved]: synced });
  await expect(item).toContainText("確認待ち");
  await expect(confirm).toBeDisabled();

  await update([reviewOf(moved, 1), ...sync, reviewOf(moved, 5, synced)], { [moved]: synced });
  await expect(item.getByText("確認待ち", { exact: true })).toHaveCount(0);
  await expect(item.locator(".plan-problem")).toHaveCount(0);
  await expect(item.locator(".decision-plan")).toHaveCount(0);
  await expect(confirm).toBeEnabled();
}

// The same recheck on the approval card in the coordinator's conversation.
export async function showRecheckCard(page: Page): Promise<Locator> {
  await serve(page, [moved], [reviewOf(moved, 1), ...sync], { [moved]: synced });
  await page.goto(secure + "/#/p/" + project);
  if ((page.viewportSize()?.width ?? 0) < 600) await page.locator(".ws-tab-coord").click();
  const card = page.locator('[data-card="delivery:' + moved + '"]');
  await expect(card).toContainText("確認待ち");
  await expect(card.getByRole("status").filter({ hasText: recheckText })).toBeVisible();
  await expect(card.getByRole("button", { name: "納品案を確認", exact: true })).toBeDisabled();
  await card.scrollIntoViewIfNeeded();
  return card;
}

// The thread's tab when the session stays busy through the retries.
export async function showBusyPreview(page: Page): Promise<Locator> {
  await serve(page, [ready], [reviewOf(ready, 1)], { [ready]: reviewed });
  let requests = 0;
  await page.route("**" + base + "/threads/" + ready + "/close-challenge", (route) => {
    requests++;
    return route.fulfill({
      status: 409,
      json: { error: "Session locked: codex:casm-5157aa01-0000", wait: "busy" },
    });
  });
  await page.clock.install();
  await page.goto(secure + "/#/p/" + project + "/t/" + ready);
  const pane = page.locator(".pane-sub");
  await pane.getByRole("tab", { name: "採否・終了" }).click();
  const box = pane.locator(".merge-box");
  await box.getByRole("button", { name: "納品案を確認", exact: true }).click();
  await expect(box.getByRole("button", { name: "準備中…" })).toBeVisible();
  // Each retry waits for the answer before its timer starts.
  for (let tried = 1; tried < 4; tried++) {
    await expect.poll(() => requests).toBe(tried);
    await page.clock.runFor(2_000);
  }
  const note = box.locator(".plan-problem");
  await expect(note).toContainText(busyText);
  expect(requests).toBe(4);
  // The handle and the English stay behind 詳細, and nothing pops up as a toast.
  await expect(page.getByText(/Session locked/).filter({ visible: true })).toHaveCount(0);
  await expect(note.locator("details")).toContainText("Session locked");
  await expect(box.getByRole("button", { name: "納品案を確認", exact: true })).toBeEnabled();
  return box;
}

// Each scene cropped to the part that says why, one row per scene, so it reads at full size.
export async function sceneSheet(browser: Browser): Promise<Buffer> {
  const figures: string[] = [];
  const scenes = [
    ["判断一覧　調整役の確認待ち", showRecheck],
    ["会話のカード　調整役の確認待ち", showRecheckCard],
    ["採否・終了　担当が作業中", showBusyPreview],
  ] as const;
  for (const [caption, show] of scenes)
    for (const width of widths) {
      const page = await browser.newPage({
        viewport: { width, height: 844 },
        locale: "ja-JP",
        colorScheme: "light",
      });
      try {
        const png = await (await show(page)).screenshot({ animations: "disabled" });
        figures.push(
          `<figure><figcaption>${caption}　${width}px</figcaption><img src="data:image/png;base64,${png.toString("base64")}"></figure>`,
        );
      } finally {
        await page.close();
      }
    }
  const sheet = await browser.newPage({ viewport: { width: 1500, height: 900 } });
  try {
    await sheet.setContent(`<!doctype html><style>
      body {display:grid;grid-template-columns:max-content max-content;gap:16px;margin:16px;background:#555;align-items:start}
      figure {margin:0} figcaption {color:white;font:600 14px sans-serif;margin-bottom:4px} img {display:block;max-width:1000px}
    </style>${figures.join("")}`);
    await sheet
      .locator("img")
      .evaluateAll((images) =>
        Promise.all(images.map((image) => (image as HTMLImageElement).decode())),
      );
    return await sheet.screenshot({ fullPage: true });
  } finally {
    await sheet.close();
  }
}
