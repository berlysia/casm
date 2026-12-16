// A delivery waiting for the person's approval: its card with the shelf images, the zoomed view,
// the plan with the passkey approval inside the card, and the t- and c- ids of each row, for
// verify-shot.ts and
// decision-shots.spec.ts. The images are pictures of small fixture pages, so the scene needs no
// real project or file.
import { expect, type Browser, type Page } from "@playwright/test";
import type { Card, Decision, DeliveryPlan } from "../../src/project/types.ts";
import {
  base,
  origin,
  project,
  response,
  serveWorkspace,
  staticHash,
  thread,
} from "./shot-fixture.ts";

export const secure = origin.replace("http:", "https:");
export const worker = "t-5157aa01";
// Newest first, as the hub lists them: the latest check comes first.
export const images = [
  "verify-5157.png",
  "verify-5140.png",
  "settings-after.png",
  "settings-before.png",
  "settings-dark.png",
].map((name) => worker + "/" + name);
export const delivery: Decision = {
  kind: "delivery",
  id: "delivery:" + worker,
  thread: worker,
  title: "会話の画面で作業中の表示を固定する",
  stage: "review",
  reason: "納品前確認: 画面を本人が確認",
  images,
};
// A question from another thread below it: the row shows the thread's t- id and the card's c- id.
const asker = "t-7c21d0e4";
const question: Card = {
  card: "c-5203",
  seq: 5203,
  thread: asker,
  question: "回答の入力欄を、選択肢の下と上のどちらに置きますか？",
  options: [
    { label: "選択肢の下に置く", consequence: "推奨の選択肢を先に読めます。" },
    { label: "選択肢の上に置く", consequence: "自由記述が目に入りやすくなります。" },
  ],
  recommended: 0,
  cardSha256: "fixture",
  origin: "agent",
  about: null,
  irreversible: false,
  proceeding: true,
  tainted: false,
  answered: null,
  withdrawn: null,
};
export const ask: Decision = {
  kind: "ask",
  id: question.card,
  thread: asker,
  title: "カードに自由記述の回答を足す",
  reason: question.question,
  card: question,
};
export const plan: DeliveryPlan = {
  id: "plan-5157",
  hostVerify: ["pnpm", "test"],
  repo: "/work/demo",
  remote: "origin",
  remoteId: "team/demo",
  branch: "casm/5157aa01",
  head: "c".repeat(40),
  defaultBranch: "main",
  target: "main",
  method: "merge commit",
  worktree: "/work/5157aa01",
  localBranch: "casm/5157aa01",
  remoteBranch: "casm/5157aa01",
  previousRemoteHead: null,
  cloudSource: null,
  intermediate: false,
};
export const challenge = {
  challenge: "AQ",
  rpId: "casm.local",
  allowCredentials: [{ type: "public-key", id: "AQ" }],
};

// One picture per shelf image: a plain page that names the image, so each slide is told apart.
export async function shelfPictures(browser: Browser): Promise<Map<string, Buffer>> {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const out = new Map<string, Buffer>();
  try {
    for (const [i, path] of images.entries()) {
      await page.setContent(
        `<!doctype html><style>
          body { margin: 0; font: 32px sans-serif; background: hsl(${170 + i * 40} 45% 92%); }
          header { padding: 24px 32px; color: #fff; background: hsl(${170 + i * 40} 45% 35%); }
          main { padding: 32px; display: grid; gap: 20px; }
          div { height: 64px; border-radius: 12px; background: #fff; }
        </style><header>${path.split("/")[1]}</header><main><div></div><div></div><div></div></main>`,
      );
      out.set(path, await page.screenshot());
    }
  } finally {
    await page.close();
  }
  return out;
}

// Opens the decision queue with the delivery card expanded and every thumbnail loaded.
export async function openDecisionShots(page: Page, shelf: Map<string, Buffer>) {
  const coord = thread("coord", "調整役", "idle");
  const view = {
    ...thread(worker, delivery.title, "review_ready"),
    branch: plan.branch,
    deliveryHold: {
      seq: 7,
      at: "2026-12-16T10:00:00+09:00",
      reason: "画面を本人が確認",
      origin: "human",
    },
  };
  const service = { running: true, generation: "a", gitHead: null, updateAvailable: false };
  const counts = { total: 2, ask: 1, stop: 0, delivery: 1 };
  const responses: Record<string, unknown> = {
    "/api/system": { staticHash, web: service, hub: service },
    "/api/models": { agents: [] },
    [base + "/inbox"]: {
      threads: [coord, view],
      hub: service,
      replies: [],
      coordinator: { agent: "codex", model: null, effort: null },
    },
    [base + "/threads/coord"]: response(coord, []),
    [base + "/diagnostics"]: null,
    [base + "/files"]: { files: [] },
    [base + "/memory"]: { topics: [] },
    [base + "/decisions"]: { items: [delivery, ask], counts, cursor: 1 },
    [base + "/decisions/summary"]: { counts, cursor: 1 },
  };
  await serveWorkspace(page, responses, secure);
  await page.route("**" + base + "/shelf/**", (route) => {
    const path = decodeURIComponent(new URL(route.request().url()).pathname).slice(
      (base + "/shelf/").length,
    );
    const body = shelf.get(path);
    return body
      ? route.fulfill({ contentType: "image/png", body })
      : route.fulfill({ status: 404, body: "" });
  });
  await page.goto(secure + "/#/p/" + project + "/decisions");
  const card = page.getByRole("region", { name: "保存済みの画像" });
  await expect(card.locator("img")).toHaveCount(4);
  await card
    .locator("img")
    .evaluateAll((all) => Promise.all(all.map((image) => (image as HTMLImageElement).decode())));
  return { card, responses };
}

export async function sceneSheet(browser: Browser): Promise<Buffer> {
  const shelf = await shelfPictures(browser);
  const figures: string[] = [];
  const add = (caption: string, shot: Buffer) =>
    figures.push(
      `<figure><figcaption>${caption}</figcaption>` +
        `<img src="data:image/png;base64,${shot.toString("base64")}"></figure>`,
    );
  for (const width of [1440, 390]) {
    const page = await browser.newPage({
      viewport: { width, height: 844 },
      colorScheme: "light",
      locale: "ja-JP",
      timezoneId: "Asia/Tokyo",
    });
    try {
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await openDecisionShots(page, shelf);
      const button = page.getByRole("button", { name: "納品案を確認", exact: true });
      await expect(button).toBeInViewport({ ratio: 1 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      add(
        `${width}px　納品の承認カードと保存済みの画像`,
        await page.screenshot({ animations: "disabled" }),
      );
      await page.getByRole("button", { name: "verify-5157.png を拡大" }).click();
      const slides = page.getByRole("dialog", { name: "保存済みのファイル" });
      const view = slides.getByRole("region", { name: "スライドショー" });
      await expect(view).toContainText("1 / 5");
      await slides
        .locator(".slide-image img")
        .evaluate((image) => (image as HTMLImageElement).decode());
      add(`${width}px　拡大表示`, await page.screenshot({ animations: "disabled" }));
      await page.keyboard.press("Escape");
      await expect(slides).toHaveCount(0);
      // The plan opens inside the card, with the passkey approval under it.
      await page.route("**" + base + "/threads/" + worker + "/close-challenge", (route) =>
        route.fulfill({ json: { ...challenge, plan } }),
      );
      await button.click();
      await expect(page.locator(".decision-plan")).toContainText(plan.head);
      const approve = page.getByRole("button", { name: "main への取り込みを承認" }).last();
      await approve.scrollIntoViewIfNeeded();
      await expect(approve).toBeEnabled();
      add(
        `${width}px　カードの中の納品案と passkey の承認`,
        await page.screenshot({ animations: "disabled", fullPage: true }),
      );
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  }
  const sheet = await browser.newPage({ viewport: { width: 1440 * 2 + 48, height: 900 } });
  try {
    await sheet.setContent(
      `<!doctype html><style>
        body { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 16px; margin: 16px; background: #555; }
        figure { margin: 0; }
        figcaption { margin-bottom: 4px; color: #fff; font: 600 14px sans-serif; }
        img { display: block; }
      </style>${figures.join("")}`,
    );
    await sheet
      .locator("img")
      .evaluateAll((all) => Promise.all(all.map((image) => (image as HTMLImageElement).decode())));
    return await sheet.screenshot({ fullPage: true });
  } finally {
    await sheet.close();
  }
}
