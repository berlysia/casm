// Pictures for verify-shot.ts: the coordinator's "working" strip sits in a slot of one height
// under the conversation, so the conversation and the composer stay put as a turn starts and
// ends. Each width shows the idle pane, the working pane, and the work log opened over it.
import { expect, type Browser, type Page } from "@playwright/test";
import {
  base,
  event,
  response,
  serveWorkspace,
  staticHash,
  thread,
  workspace,
} from "./shot-fixture.ts";

const progress = [
  { text: "依頼の画面を特定する", status: "done" },
  { text: "作業中の表示を最下部の帯に移す", status: "doing" },
  { text: "1440px と 390px で撮影する", status: "todo" },
];
const snapshot = {
  running: true,
  truncated: false,
  text: "",
  steps: [
    { id: "1", state: "done", kind: "command", label: "git status --short" },
    { id: "2", state: "done", kind: "read", label: "src/project/web/client/Chat.tsx" },
    {
      id: "3",
      state: "running",
      kind: "command",
      label: "pnpm exec playwright test test/web-ui/working-slot.spec.ts",
      detail: "Running 4 tests using 1 worker",
    },
  ],
};

// Opens the coordinator pane, working or idle. finish() turns a working pane idle the way the
// hub does: the live stream ends and the next thread response no longer says "working".
export async function openCoordinator(page: Page, working: boolean) {
  const coord = { ...thread("coord", "調整役", working ? "working" : "idle"), progress };
  const events = [
    event(1, "message", { origin: "human", text: "作業中の表示でレイアウトがずれないようにして" }),
    event(2, "reply", {
      text: "最下部に一定の高さの帯を空けておき、作業中の表示はそこに 1 行で出します。",
    }),
    event(3, "message", { origin: "human", text: "作業ログの見せ方も確かめてから進めてください" }),
    event(4, "reply", { text: "見せ方を確かめるカードを出し、推奨案で進めます。" }),
  ];
  const service = { running: true, generation: "a", gitHead: null, updateAvailable: false };
  const responses: Record<string, unknown> = {
    "/api/system": { staticHash, web: service, hub: service },
    "/api/models": { agents: [] },
    [base + "/diagnostics"]: null,
    [base + "/files"]: { files: [] },
    [base + "/memory"]: { topics: [] },
    [base + "/decisions/summary"]: {
      counts: { total: 0, ask: 0, stop: 0, delivery: 0 },
      cursor: 0,
    },
    [base + "/inbox"]: {
      threads: [coord],
      hub: service,
      replies: [],
      coordinator: { agent: "claude", model: null, effort: null },
    },
    [base + "/threads/coord"]: response(coord, events),
  };
  await serveWorkspace(page, responses);
  let finished = false;
  await page.route("**" + base + "/threads/coord/live", (route) =>
    route.fulfill({
      contentType: "text/event-stream",
      body: finished
        ? 'event: live\ndata: {"running":false,"steps":[],"text":""}\n\nevent: done\ndata: {}\n\n'
        : "retry: 300\n\nevent: live\ndata: " + JSON.stringify(snapshot) + "\n\n",
    }),
  );
  await page.goto(workspace);
  await expect(page.locator(".pane-main [data-seq]").last()).toBeVisible();
  if (working) await expect(page.locator(".pane-main .working-now")).not.toBeEmpty();
  return {
    finish() {
      const idle = { ...coord, state: "idle" as const, progress: null };
      responses[base + "/threads/coord"] = response(idle, events);
      responses[base + "/inbox"] = { ...(responses[base + "/inbox"] as object), threads: [idle] };
      finished = true;
    },
  };
}

// The places that must not move: the last message, the bottom of the scroll frame, the slot, and
// the composer.
export async function positions(page: Page) {
  return page.locator(".pane-main").evaluate((pane) => {
    const top = (selector: string) => {
      const all = pane.querySelectorAll(selector);
      const rect = all[all.length - 1]!.getBoundingClientRect();
      return { top: Math.round(rect.top), bottom: Math.round(rect.bottom) };
    };
    return {
      lastRow: top("[data-seq]"),
      scroll: top(".conversation-scroll"),
      slot: top(".working-slot"),
      composer: top(".composer textarea"),
    };
  });
}

const scenes = [1440, 390].flatMap((width) => [
  { label: `${width}px 待機中`, width, working: false, open: false },
  { label: `${width}px 作業中`, width, working: true, open: false },
  { label: `${width}px 作業中・作業ログを開く`, width, working: true, open: true },
]);

export async function sceneSheet(browser: Browser): Promise<Buffer> {
  const figures: string[] = [];
  for (const { label, width, working, open } of scenes) {
    const page = await browser.newPage({
      viewport: { width, height: width < 760 ? 844 : 900 },
      locale: "ja-JP",
      timezoneId: "Asia/Tokyo",
    });
    try {
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await openCoordinator(page, working);
      if (open) {
        await page
          .locator(".pane-main .working")
          .getByRole("button", { name: /作業ログ/ })
          .click();
        await expect(page.locator(".pane-main .working-panel")).toBeVisible();
      }
      const shot = await page.screenshot({ animations: "disabled" });
      expect(errors, label).toEqual([]);
      figures.push(
        `<figure><figcaption>${label}</figcaption><img src="data:image/png;base64,${shot.toString("base64")}"></figure>`,
      );
    } finally {
      await page.close();
    }
  }
  const sheet = await browser.newPage({ viewport: { width: 1480, height: 900 } });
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
      .evaluateAll((images) =>
        Promise.all(images.map((image) => (image as HTMLImageElement).decode())),
      );
    return await sheet.screenshot({ fullPage: true });
  } finally {
    await sheet.close();
  }
}
