// Exercise the same open preview across a project refresh. No passkey or publication.
import { expect, type Browser, type Page } from "@playwright/test";
import { deliveryState } from "../../src/project/delivery-state.ts";
import { decisionsOf } from "../../src/project/derive.ts";
import type { DeliveryPlan } from "../../src/project/types.ts";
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
const id = "t-12ac34ef";
const branch = "casm/12ac34ef";
const plan: DeliveryPlan = {
  id: "d8c13b02".repeat(8),
  repo: "/work/search",
  remote: "origin",
  remoteId: "team/search",
  branch,
  head: "bc6a351f".repeat(5),
  defaultBranch: "main",
  target: "main",
  method: "merge commit",
  worktree: "/work/results",
  localBranch: branch,
  remoteBranch: branch,
  previousRemoteHead: null,
  cloudSource: null,
  intermediate: false,
  message: {
    subject: "fix(search): 検索結果の選択色を見やすくする",
    body: "intent: 選択中の行をキーボード操作でも見分けられるようにする",
    description: "検索結果の選択色を濃い青に変更しました。",
  },
};
const synced = "ed914cab".repeat(5);
const screens = { decisions: "判断一覧", thread: "採否・終了" } as const;
export const widths = [1440, 390] as const;

export async function showInheritedPreview(page: Page, screen: keyof typeof screens) {
  const coord = thread("coord", "調整役", "idle");
  const worker = thread(id, "検索結果の選択色を見やすくする", "review_ready");
  worker.branch = branch;
  worker.handle = "codex:search";
  worker.targetRef = "refs/heads/main";
  const service = { running: true, generation: "a", updateAvailable: false };
  const path = base + "/threads/" + id;
  const responses: Record<string, unknown> = {
    "/api/system": { staticHash, web: service, hub: service },
    "/api/models": { agents: [] },
    [base + "/diagnostics"]: null,
    [base + "/files"]: { files: [] },
    [base + "/memory"]: { topics: [] },
    [base + "/inbox"]: {
      threads: [coord, worker],
      hub: service,
      replies: [],
      coordinator: { agent: "codex", model: null, effort: null },
    },
    [base + "/threads/coord"]: response(coord, []),
    [path + "/close-challenge"]: {
      challenge: "AQ",
      rpId: "casm.local",
      allowCredentials: [],
      plan,
    },
  };
  const events = [
    event(1, "thread.reviewed", {
      thread: id,
      from: "coord",
      head: plan.head,
      checks: "検索結果の選択色とキーボード操作を確認しました。",
    }),
  ];
  function update(head: string) {
    worker.delivery = deliveryState(
      events,
      { worktree: { head } } as SessionRecord,
      worker.state,
      false,
    );
    worker.delivery!.automation = { state: "manual" };
    responses[path] = response(worker, events);
    const queue = decisionsOf(events, [worker], {
      delivery: { mode: "manual" },
      spawnPolicy: "auto",
      autonomousSpawnLimit: 8,
      coordinatorTurns: 10,
    });
    responses[base + "/decisions"] = queue;
    responses[base + "/decisions/summary"] = { counts: queue.counts, cursor: queue.cursor };
  }
  update(plan.head);
  await serveWorkspace(page, responses, secure);
  const list = screen === "decisions";
  await page.goto(secure + "/#/p/" + project + (list ? "/decisions" : "/t/" + id));
  if (!list) await page.locator(".pane-sub").getByRole("tab", { name: "採否・終了" }).click();
  const area = page.locator(list ? ".decision-list" : ".pane-sub .merge-box");
  // The open card's summary button can carry the same words, so match the button exactly.
  await area.getByRole("button", { name: "納品案を確認", exact: true }).click();
  const approve = area.getByRole("button", { name: "main に納品して枝を消す" }).first();
  await expect(approve).toBeEnabled();
  events.push(
    event(2, "delivery.progress", {
      thread: id,
      origin: "hub",
      stage: "review",
      mechanicalSync: true,
      syncedFrom: plan.head,
      syncedHead: synced,
      base: "a".repeat(40),
    }),
  );
  update(synced);
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(area.locator('code[title="' + synced + '"]')).toBeVisible();
  await expect(area.locator(list ? ".decision-plan" : ".plan")).toContainText(
    plan.message!.subject,
  );
  await expect(approve).toBeEnabled();
  await approve.scrollIntoViewIfNeeded();
  await expect(approve).toBeInViewport();
}

export async function sceneSheet(browser: Browser): Promise<Buffer> {
  const figures: string[] = [];
  for (const screen of ["decisions", "thread"] as const) {
    for (const width of widths) {
      const page = await browser.newPage({
        viewport: { width, height: 844 },
        locale: "ja-JP",
        colorScheme: "light",
      });
      try {
        await showInheritedPreview(page, screen);
        const png = await page.screenshot({ animations: "disabled" });
        figures.push(
          `<figure><figcaption>${screens[screen]}　${width}px　main 取り込み後の納品案</figcaption><img src="data:image/png;base64,${png.toString("base64")}"></figure>`,
        );
      } finally {
        await page.close();
      }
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
