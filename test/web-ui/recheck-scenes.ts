// An approval that cannot be given right now keeps its place and says why: in the decision
// list after a main sync sent it back to the coordinator, and beside the thread's button while
// the session is busy. Fixture data only; no passkey, no hub.
import { expect, type Browser, type Page } from "@playwright/test";
import { deliveryState } from "../../src/project/delivery-state.ts";
import { decisionsOf } from "../../src/project/derive.ts";
import type { Event, ThreadView } from "../../src/project/types.ts";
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
export const recheckText = "main を取り込んだため、調整役が確認中です。終わったら承認できます";
export const busyText = "担当が作業中のため、まだ納品案を出せません。終わると押せます";
export const widths = [1440, 390] as const;

function worker(id: string, title: string, events: Event[], head: string): ThreadView {
  const view = thread(id, title, "review_ready");
  view.branch = "casm/" + id.slice(2);
  view.handle = "codex:" + id;
  view.targetRef = "refs/heads/main";
  view.delivery = deliveryState(events, { worktree: { head } } as SessionRecord, view.state, false);
  view.delivery!.automation = { state: "manual" };
  return view;
}
function reviewOf(id: string, seq: number): Event {
  return event(seq, "thread.reviewed", {
    thread: id,
    from: "coord",
    head: reviewed,
    checks: "差分とテストの結果を確認しました。",
  });
}

async function serve(page: Page, views: ThreadView[], events: Event[]) {
  const coord = thread("coord", "調整役", "idle");
  const queue = decisionsOf(events, views, {
    delivery: { mode: "manual" },
    spawnPolicy: "auto",
    autonomousSpawnLimit: 8,
    coordinatorTurns: 10,
  });
  const responses: Record<string, unknown> = {
    "/api/system": { staticHash, web: service, hub: service },
    "/api/models": { agents: [] },
    [base + "/diagnostics"]: null,
    [base + "/files"]: { files: [] },
    [base + "/memory"]: { topics: [] },
    [base + "/inbox"]: {
      threads: [coord, ...views],
      hub: service,
      replies: [],
      coordinator: { agent: "codex", model: null, effort: null },
    },
    [base + "/threads/coord"]: response(coord, []),
    [base + "/decisions"]: queue,
    [base + "/decisions/summary"]: { counts: queue.counts, cursor: queue.cursor },
  };
  for (const view of views)
    responses[base + "/threads/" + view.thread] = response(
      view,
      events.filter((e) => e.thread === view.thread),
    );
  await serveWorkspace(page, responses, secure);
}

// The decision list after hub merged main into a reviewed branch that was not a plain sync.
export async function showRecheck(page: Page) {
  const moved = "t-12ac34ef";
  const ready = "t-5157aa01";
  const events = [
    reviewOf(moved, 1),
    reviewOf(ready, 2),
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
  await serve(
    page,
    [
      worker(moved, "検索結果の選択色を見やすくする", events, synced),
      worker(ready, "会話の画面で作業中の表示を固定する", events, reviewed),
    ],
    events,
  );
  await page.goto(secure + "/#/p/" + project + "/decisions");
  const list = page.locator(".decision-list");
  const item = list.locator("li").first();
  await expect(item).toContainText("確認待ち");
  await expect(item.getByRole("status").filter({ hasText: recheckText })).toBeVisible();
  await expect(item.getByRole("button", { name: "納品案を確認", exact: true })).toBeDisabled();
  await expect(page.locator(".decision-total")).toContainText("未判断 1 件");
  await expect(page.locator(".decision-total")).toContainText("調整役の確認待ち 1 件");
}

// The thread's tab when the session stays busy through the retries.
export async function showBusyPreview(page: Page) {
  const id = "t-5288b2b5";
  const events = [reviewOf(id, 1)];
  await serve(page, [worker(id, "納品案の表示を待てるようにする", events, reviewed)], events);
  let requests = 0;
  await page.route("**" + base + "/threads/" + id + "/close-challenge", (route) => {
    requests++;
    return route.fulfill({
      status: 409,
      json: { error: "Session locked: codex:casm-5288b2b5-0000", wait: "busy" },
    });
  });
  await page.clock.install();
  await page.goto(secure + "/#/p/" + project + "/t/" + id);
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
}

export async function sceneSheet(browser: Browser): Promise<Buffer> {
  const figures: string[] = [];
  const scenes = [
    ["判断一覧　調整役の確認待ち", showRecheck],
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
        await show(page);
        const png = await page.screenshot({ animations: "disabled" });
        figures.push(
          `<figure><figcaption>${caption}　${width}px</figcaption><img src="data:image/png;base64,${png.toString("base64")}"></figure>`,
        );
      } finally {
        await page.close();
      }
    }
  const sheet = await browser.newPage({ viewport: { width: 1878, height: 900 } });
  try {
    await sheet.setContent(`<!doctype html><style>
      body {display:grid;grid-template-columns:1440px 390px;gap:16px;margin:16px;background:#555}
      figure {margin:0} figcaption {color:white;font:600 14px sans-serif;margin-bottom:4px} img {display:block}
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
