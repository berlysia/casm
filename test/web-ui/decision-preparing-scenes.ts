// Approvals the hub holds back until their checks are done: the decision list counts them in
// one line and says why only for the one that has sat still for a while. Fixture data only, for
// verify-shot.ts and decision-preparing.spec.ts.
import { expect, type Browser, type Page } from "@playwright/test";
import { decisionsOf } from "../../src/project/derive.ts";
import { holdUnprepared } from "../../src/project/decision-ready.ts";
import type { ProjectConfig } from "../../src/project/store.ts";
import type { Decision, DecisionsResponse, ThreadView } from "../../src/project/types.ts";
import { at, base, event, origin, project, response, serveWorkspace, staticHash, thread } from "./shot-fixture.ts";

const secure = origin.replace("http:", "https:");
const ready: Decision = {
  kind: "delivery",
  id: "delivery:t-4e1a90c2",
  thread: "t-4e1a90c2",
  title: "会話のログで引き継ぎの文を畳む",
  stage: "review",
  reason: "納品前確認: 画面を本人が確認",
};
export const stalled = {
  thread: "t-bbf0cbab",
  title: "届いていない依頼の理由を示す",
  reason: "独立した点検の結果待ち（t-81c0f3aa）",
  since: "2026-12-16T09:00:00+09:00",
  stalled: true,
};
export const decisions: DecisionsResponse = {
  items: [ready],
  counts: { ask: 0, delivery: 1, stop: 0, total: 1, rechecking: 0, preparing: 3 },
  preparing: [
    {
      thread: "t-230d5486",
      title: "ホスト検査の順番を守る",
      reason: "ホスト検査を実行中です",
      since: "2026-12-16T10:20:00+09:00",
      stalled: false,
    },
    {
      thread: "t-c3fd69f1",
      title: "揺れたテストをやり直しで判定する",
      reason: "ホスト検査の順番待ちです",
      since: "2026-12-16T10:25:00+09:00",
      stalled: false,
    },
    stalled,
  ],
  cursor: 1,
};

export async function openPreparing(page: Page, data: DecisionsResponse = decisions) {
  const coord = thread("coord", "調整役", "idle");
  const views = [...data.items, ...(data.preparing ?? [])].map((entry) =>
    thread(entry.thread!, entry.title, "review_ready"),
  );
  const service = { running: true, generation: "a", gitHead: null, updateAvailable: false };
  await serveWorkspace(
    page,
    {
      "/api/system": { staticHash, web: service, hub: service },
      "/api/models": { agents: [] },
      [base + "/inbox"]: {
        threads: [coord, ...views],
        hub: service,
        replies: [],
        coordinator: { agent: "codex", model: null, effort: null },
      },
      [base + "/threads/coord"]: response(coord, []),
      [base + "/diagnostics"]: null,
      [base + "/files"]: { files: [] },
      [base + "/memory"]: { topics: [] },
      [base + "/decisions"]: data,
      [base + "/decisions/summary"]: { counts: data.counts, cursor: 1 },
    },
    secure,
  );
  await page.goto(secure + "/#/p/" + project + "/decisions");
  const region = page.getByRole("region", { name: "casm が準備中の承認" });
  await expect(region).toBeVisible();
  return region;
}

// Replay the same reviewed work through both lists. Before filtering, every
// gate produced an approval, including the two still waiting for a check.
export function comparison() {
  const automatic = {
    thread: "t-a1b362de",
    title: "検査を通過した自動取り込みの案件",
  };
  const wait = "最新コミットの verify が通過していません";
  const views = [automatic, ready, ...decisions.preparing!].map(({ thread: id, title }) => {
    const view: ThreadView = thread(id!, title, "review_ready");
    const head = id!.slice(2).repeat(5);
    view.delivery = {
      stage: "review", label: "未納品", next: wait, owner: "本人", reason: null,
      head, review: { head, at, checks: "差分を確認しました" },
    };
    if (id === ready.thread || id === stalled.thread)
      view.deliveryHold = { seq: 1, at, origin: "human", reason: "画面を本人が確認" };
    return view;
  });
  const verify = { command: ["true"] };
  const events = views.map((view, i) =>
    event(i + 1, "delivery.gate", {
      origin: "hub", thread: view.thread, reason: wait,
    }),
  );
  for (const view of views.slice(0, 2)) {
    const started = events.length + 1;
    events.push(event(started, "verify.started", {
      about: view.thread, commit: view.delivery!.head, commandKey: JSON.stringify(verify.command),
    }));
    events.push(event(started + 1, "verify.finished", { about: view.thread, started, ok: true }));
  }
  const requestSeq = events.length + 1;
  events.push(event(requestSeq, "thread.requested", { workKind: "review", after: [ready.thread] }));
  events.push(event(events.length + 1, "thread.created", { thread: "t-81c0f3aa", requestSeq }));
  events.push(event(events.length + 1, "thread.closed", { thread: "t-81c0f3aa" }));
  const policy = {
    delivery: { mode: "auto" as const }, authorized: true, verify,
    spawnPolicy: "auto" as const, autonomousSpawnLimit: 1, coordinatorTurns: 10,
  };
  const config = { verify } as ProjectConfig;
  const now = Date.parse(at) + 31 * 60_000;
  const after = decisionsOf(events, views, policy);
  // Reconstruct the former list by retaining every gate as an approval.
  const before = decisionsOf(events, views, { ...policy, delivery: { mode: "manual" } });
  return {
    before: holdUnprepared(before, events, views, config, now),
    after: holdUnprepared(after, events, views, config, now),
  };
}

export async function sceneSheet(browser: Browser): Promise<Buffer> {
  const figures: string[] = [];
  const { before, after } = comparison();
  expect(after.counts.delivery).toBe(1);
  expect(after.counts.preparing).toBe(1);
  for (const [caption, data] of [
    ["変更前　検査済みの自動案件にも承認を表示", before],
    ["変更後　本人の承認が必要な案件だけを表示", after],
  ] as const) {
    for (const width of [1440, 390]) {
      const page = await browser.newPage({
        viewport: { width, height: 844 },
        colorScheme: "light",
        locale: "ja-JP",
        timezoneId: "Asia/Tokyo",
      });
      try {
        await openPreparing(page, data);
        await expect(page.locator(".decision-total")).toContainText(`未判断 ${data.counts.total} 件`);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
        const shot = await page.screenshot({ animations: "disabled" });
        figures.push(
          `<figure><figcaption>${width}px　${caption}</figcaption>` +
            `<img src="data:image/png;base64,${shot.toString("base64")}"></figure>`,
        );
      } finally {
        await page.close();
      }
    }
  }
  const sheet = await browser.newPage({ viewport: { width: 1440 + 390 + 48, height: 1800 } });
  try {
    await sheet.setContent(
      `<!doctype html><style>
        body { display: grid; grid-template-columns: 1440px 390px; align-items: start; gap: 16px; margin: 16px; background: #555; }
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
