// CASM_TEST_CHROMIUM: included in the worktree host check (docs/verify-ui.md).
import { expect, test, type Page } from "@playwright/test";
import { expectPageFits } from "./page-width.ts";
import type { AutonomyPolicy, PolicyInput } from "../../src/project/store.ts";
import type {
  Card,
  Decision,
  DecisionsResponse,
  DeliveryPlan,
  DeliveryStatus,
} from "../../src/project/types.ts";
import type { InboxResponse } from "../../src/project/web/types.ts";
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
  hasTouch: true,
});

const secure = origin.replace("http:", "https:");
const home = secure + "/#/p/" + project;
const worker = "t-00000001";
const card: Card = {
  card: "c-2",
  seq: 2,
  thread: "coord",
  question: "公開前に利用ガイドを更新しますか？",
  options: [
    { label: "ガイドを更新する", consequence: "新しい操作を利用ガイドに追記します。" },
    { label: "今回は見送る", consequence: "現在の利用ガイドを維持します。" },
  ],
  recommended: 0,
  cardSha256: "fixture",
  origin: "agent",
  about: null,
  irreversible: true,
  proceeding: false,
  tainted: true,
  answered: null,
  withdrawn: null,
};
const ask: Decision = {
  kind: "ask",
  id: card.card,
  thread: card.thread,
  title: "調整役",
  reason: card.question,
  card,
};
const delivery: Decision = {
  kind: "delivery",
  id: "delivery:" + worker,
  thread: worker,
  title: "設定画面の改善",
  stage: "review",
  reason: "スレッドが直接外部を参照しました",
};
const stop: Decision = {
  kind: "stop",
  id: "ssh:request",
  thread: null,
  title: "リポジトリの取得",
  stage: "ssh_locked",
  reason: "SSH 鍵の解除を待っています: ssh-add -X",
};
const plan: DeliveryPlan = {
  id: "plan-demo",
  hostVerify: ["pnpm", "test"],
  repo: "/work/demo",
  remote: "origin",
  remoteId: "team/demo",
  branch: "casm/settings",
  head: "a".repeat(40),
  defaultBranch: "main",
  target: "main",
  method: "merge commit",
  worktree: "/work/settings",
  localBranch: "casm/settings",
  remoteBranch: "casm/settings",
  previousRemoteHead: null,
  cloudSource: null,
  intermediate: false,
};
const options = {
  challenge: "AQ",
  rpId: "casm.local",
  allowCredentials: [{ type: "public-key", id: "AQ" }],
};
const credential = {
  id: "AQ",
  response: { clientDataJSON: "AQ", authenticatorData: "AQ", signature: "AQ" },
};
const initial: AutonomyPolicy = {
  spawnPolicy: "gate-tainted",
  autonomousSpawnLimit: 8,
  delivery: { mode: "manual" },
  coordinatorTurns: 10,
};

const spawnLimit = "連続で自動作成できるスレッド数の上限";
const turnLimit = "人の発言なしに調整役を起動できる回数の上限";

async function fixture(page: Page) {
  const coord = thread("coord", "調整役", "idle");
  // The coordinator can show a compact status row independently of the decisions feed.
  const message = event(1, "message", {
    origin: "human",
    text: "設定画面の変更を進めてください。",
    at,
  });
  coord.undelivered = [message];
  const view = thread(worker, delivery.title, "review_ready");
  const service = { running: true, generation: "a", updateAvailable: false };
  const responses: Record<string, unknown> = {
    "/api/system": { staticHash, web: service, hub: service },
    "/api/models": { agents: [] },
    [base + "/inbox"]: {
      threads: [coord, view],
      hub: service,
      replies: [],
      coordinator: { agent: "codex", model: null, effort: null },
    },
    [base + "/threads/coord"]: response(coord, [message]),
    [base + "/diagnostics"]: null,
    [base + "/files"]: { files: [] },
    [base + "/memory"]: { topics: [] },
    [base + "/policy"]: initial,
  };
  let cursor = 0;
  function setItems(items: Decision[]) {
    const counts = { total: items.length, ask: 0, stop: 0, delivery: 0, discard: 0 };
    for (const item of items) counts[item.kind]++;
    cursor++;
    responses[base + "/decisions"] = { items, counts, cursor } satisfies DecisionsResponse;
    responses[base + "/decisions/summary"] = { counts, cursor };
  }
  setItems([ask, delivery, stop]);
  await page.addInitScript((path) => {
    const Native = EventSource;
    window.EventSource = class extends Native {
      private changed = () => this.dispatchEvent(new Event("changed"));
      constructor(url: string | URL) {
        super(url);
        if (new URL(url, location.href).pathname === path)
          window.addEventListener("fixture-changed", this.changed);
      }
      override close() {
        window.removeEventListener("fixture-changed", this.changed);
        super.close();
      }
    };
    Object.defineProperty(navigator.credentials, "get", {
      configurable: true,
      value: async () => {
        const bytes = new Uint8Array([1]).buffer;
        return Object.create(PublicKeyCredential.prototype, {
          id: { value: "AQ" },
          response: {
            value: Object.create(AuthenticatorAssertionResponse.prototype, {
              clientDataJSON: { value: bytes },
              authenticatorData: { value: bytes },
              signature: { value: bytes },
            }),
          },
        });
      },
    });
  }, base + "/events");
  await serveWorkspace(page, responses, secure);
  return { setItems, responses };
}

async function changed(page: Page) {
  await page.evaluate(() => window.dispatchEvent(new Event("fixture-changed")));
}

async function capture(page: Page, name: string) {
  if (process.env.CASM_CAPTURE_DECISION_SHOTS)
    await page.screenshot({
      path: new URL("decision-" + name + ".png", shots).pathname,
      animations: "disabled",
    });
}

for (const width of [360, 390]) {
  test(`decision navigation, SSE and mobile layout at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 780 });
    const { setItems } = await fixture(page);
    await page.goto(home);
    const entry = page.getByRole("link", { name: "判断集中ビュー（未判断 3 件）" });
    await expect(entry).toBeInViewport();
    await expect(page.getByRole("region", { name: "調整役との会話" })).toBeInViewport();
    await expectPageFits(page);
    if (width === 390) await capture(page, "entry-390");
    setItems([ask, delivery]);
    await changed(page);
    await page.getByRole("link", { name: "判断集中ビュー（未判断 2 件）" }).click();
    await expect(page).toHaveURL(home + "/decisions");
    await expect(page.getByText(/外を読んだ|外部参照あり/)).toHaveCount(0);
    await expect(page.getByRole("button", { name: /質問.*公開前/ })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    await expect(page.getByRole("button", { name: /納品の承認/ })).toBeInViewport();
    await expectPageFits(page);
    if (width === 360) await capture(page, "queue-360");
    setItems([{ ...delivery, stage: "conflict", reason: "既定の枝との衝突を解消してください" }]);
    await changed(page);
    await expect(page.getByText("既定の枝との衝突を解消してください")).toBeVisible();
    await expect(page.getByRole("link", { name: "スレッドを開く" })).toHaveAttribute(
      "href",
      "#/p/" + project + "/t/" + worker,
    );
    await expect(page.getByRole("button", { name: "納品案を確認", exact: true })).toHaveCount(0);
    await page.getByRole("link", { name: "自律ポリシー" }).click();
    await expect(page.getByRole("combobox", { name: "作成時の承認" })).toHaveValue("gate-tainted");
    await expect(page.getByRole("spinbutton", { name: spawnLimit })).toHaveValue("8");
    await expect(page.getByRole("spinbutton", { name: turnLimit })).toHaveValue("10");
    for (const control of await page.locator("form input, form select").all())
      expect(
        await control.evaluate((el) => parseFloat(getComputedStyle(el).fontSize)),
      ).toBeGreaterThanOrEqual(16);
    await expectPageFits(page);
    if (width === 390) await capture(page, "policy-390");
  });
}

test("signed answers and deliveries advance focus, locks clear only after a project update", async ({
  page,
}) => {
  const { setItems, responses } = await fixture(page);
  const answer = base + "/cards/c-2";
  responses[answer + "/challenge"] = options;
  const release = Promise.withResolvers<void>();
  await page.route("**" + answer + "/answer", async (route) => {
    expect(route.request().postDataJSON()).toEqual({ credential });
    await release.promise;
    setItems([delivery, stop]);
    await route.fulfill({ json: { card: card.card, option: 1, label: card.options[0]!.label } });
  });
  const close = base + "/threads/" + worker + "/close";
  const plans: unknown[] = [];
  await page.route("**" + close + "-challenge", async (route) => {
    plans.push(route.request().postDataJSON());
    await route.fulfill({ json: { ...options, plan } });
  });
  await page.route("**" + close, async (route) => {
    expect(route.request().postDataJSON()).toEqual({ credential });
    setItems([stop]);
    await route.fulfill({ json: { planId: plan.id } });
  });
  await page.goto(home + "/decisions");
  await expect(page.getByRole("listitem")).toHaveCount(3);
  const [challenge] = await Promise.all([
    page.waitForRequest("**" + answer + "/challenge"),
    page.getByRole("button", { name: "ガイドを更新する（推奨）" }).click(),
  ]);
  expect(challenge.postDataJSON()).toEqual({ option: 1 });
  try {
    const busy = page.getByRole("button", { name: "回答中…" });
    await expect(busy).toBeDisabled();
    await expect(busy).toHaveAttribute("aria-busy", "true");
    await expect(page.getByRole("button", { name: "今回は見送る" })).toBeDisabled();
  } finally {
    release.resolve();
  }
  await expect(page.getByRole("button", { name: /納品の承認/ })).toBeFocused();
  await expect(page.getByText(delivery.reason)).toBeVisible();
  await page.getByRole("button", { name: "納品案を確認", exact: true }).click();
  await expect(page.locator("pre")).toContainText(plan.head);
  await expect(page.locator("pre")).toContainText('ホスト検査  ["pnpm","test"]');
  await page.getByRole("button", { name: "main への取り込みを承認" }).last().click();
  await expect(page.getByRole("button", { name: /要確認の停止/ })).toBeFocused();
  expect(plans).toEqual([
    { verdict: "adopted", merge: true },
    { verdict: "adopted", merge: true, planId: plan.id },
  ]);
  await expect(page.getByText(stop.reason, { exact: true })).toBeVisible();
  setItems([]);
  await changed(page);
  await expect(page.getByRole("heading", { name: "すべて判断済み" })).toBeFocused();
  await expect(page.getByRole("link", { name: "判断集中ビュー（未判断 0 件）" })).toBeVisible();
});

test("hub delivery disables the decision button while the list still contains the approval", async ({
  page,
}) => {
  const { responses, setItems } = await fixture(page);
  setItems([delivery]);
  const inbox = responses[base + "/inbox"] as InboxResponse;
  const view = inbox.threads.find((entry) => entry.thread === worker)!;
  view.delivery = {
    stage: "review",
    owner: "人",
    label: "承認待ち",
    next: "納品案を確認する",
    reason: null,
    automation: { state: "excluded", reason: delivery.reason },
  };
  await page.route(`**${base}/threads/${worker}/close-challenge`, (route) =>
    route.fulfill({ json: { ...options, plan } }),
  );
  await page.goto(home + "/decisions");
  await expect(page.getByText("自動統合は有効・この案件は対象外")).toBeVisible();
  await expect(page.getByText(delivery.reason)).toBeVisible();
  const confirm = page.getByRole("button", { name: "納品案を確認", exact: true });
  await confirm.click();
  const approve = page.getByRole("button", { name: "main への取り込みを承認" }).first();
  await expect(approve).toBeEnabled();

  const merging: DeliveryStatus = {
    stage: "merging",
    owner: "hub",
    label: "未納品（マージ待ち）",
    next: "デフォルトブランチへの取り込みを確認する",
    reason: null,
  };
  view.delivery.automation = { state: "waiting" };
  await changed(page);
  await expect(page.getByText("自動統合は有効・取り込み待ち")).toBeVisible();
  await expect(page.getByRole("button", { name: "自動取り込み待ち…" })).toBeDisabled();
  view.delivery = { ...merging, automation: { state: "running" } };
  await changed(page);
  const busy = page.getByRole("button", { name: "統合中…" });
  await expect(busy).toBeDisabled();
  await expect(busy).toHaveAttribute("aria-busy", "true");
  await expect(busy.locator(".pending-spinner")).toBeVisible();
  await expect(page.getByText(merging.label)).toBeVisible();
  await expect(page.getByText("自動統合中")).toBeVisible();
  await expect(approve).toHaveCount(0);

  view.delivery = { ...merging, stage: "review", owner: "人", automation: { state: "manual" } };
  await changed(page);
  await expect(confirm).toBeEnabled();
  await expect(page.getByText("自動統合は無効")).toBeVisible();
  await expect(approve).toHaveCount(0);
});

test("policy changes are bound to a passkey challenge and failure keeps the saved policy", async ({
  page,
}) => {
  const { responses } = await fixture(page);
  const next: AutonomyPolicy = {
    spawnPolicy: "auto",
    autonomousSpawnLimit: 6,
    delivery: { mode: "auto", route: "direct" },
    coordinatorTurns: 25,
  };
  const challenges: PolicyInput[] = [];
  await page.route("**" + base + "/policy-challenge", async (route) => {
    challenges.push(route.request().postDataJSON());
    await route.fulfill({ json: options });
  });
  let writes = 0;
  const release = Promise.withResolvers<void>();
  await page.route("**" + base + "/policy", async (route) => {
    if (route.request().method() === "GET") return route.fallback();
    expect(route.request().postDataJSON()).toEqual({ credential });
    writes++;
    await release.promise;
    if (writes === 1)
      return route.fulfill({
        status: 409,
        json: { error: "設定が変わりました。再取得してください" },
      });
    responses[base + "/policy"] = { coordinatorTurns: 25, ...challenges.at(-1) };
    return route.fulfill({ json: responses[base + "/policy"] });
  });
  await page.goto(home + "/decisions/policy");
  const save = page.getByRole("button", { name: "passkey で変更を保存" });
  await expect(save).toBeDisabled();
  const route = page.getByRole("combobox", { name: "納品経路" });
  await expect(route).toHaveValue("pr");
  await route.selectOption("direct");
  await expect(save).toBeEnabled();
  await expect(page.getByText(/verify が未設定/)).toBeVisible();
  await page.getByRole("combobox", { name: "作成時の承認" }).selectOption("auto");
  await page.getByRole("spinbutton", { name: spawnLimit }).fill("6");
  const turns = page.getByRole("spinbutton", { name: turnLimit });
  for (const bad of ["0", "1.5", ""]) {
    await turns.fill(bad);
    await expect(save).toBeDisabled();
  }
  await turns.fill("25");
  await page.getByRole("checkbox").check();
  await save.click();
  try {
    await expect(page.getByRole("button", { name: "passkey で確認中…" })).toHaveAttribute(
      "aria-busy",
      "true",
    );
    await expect(page.getByRole("checkbox")).toBeDisabled();
  } finally {
    release.resolve();
  }
  await expect(page.getByRole("alert")).toContainText("設定が変わりました");
  expect(responses[base + "/policy"]).toEqual(initial);
  await save.click();
  await expect(save).toBeDisabled();
  await expect.poll(() => writes).toBe(2);
  await page.reload();
  await expect(page.getByRole("checkbox")).toBeChecked();
  await expect(page.getByRole("combobox", { name: "作成時の承認" })).toHaveValue("auto");
  await expect(route).toHaveValue("direct");
  await expect(turns).toHaveValue("25");
  await capture(page, "policy-1440");
  if (process.env.CASM_CAPTURE_ROUTE_SHOTS)
    await page
      .locator(".policy-form")
      .screenshot({ path: new URL("delivery-policy-direct.png", shots).pathname });
  await route.selectOption("pr");
  await expect(page.getByText(/verify が未設定/)).toHaveCount(0);
  await page.getByRole("combobox", { name: "作成時の承認" }).selectOption("manual");
  await page.getByRole("checkbox").uncheck();
  await save.click();
  await expect.poll(() => writes).toBe(3);
  await page.reload();
  await expect(page.getByRole("checkbox")).not.toBeChecked();
  await expect(page.getByRole("combobox", { name: "作成時の承認" })).toHaveValue("manual");
  // An untouched limit is left out, so the saved value stays.
  const { coordinatorTurns: _, ...untouched } = next;
  expect(challenges).toEqual([
    next,
    next,
    { ...untouched, spawnPolicy: "manual", delivery: { mode: "manual", route: "pr" } },
  ]);
});

test("a withdrawn question cancels a pending passkey before any answer is posted", async ({
  page,
}) => {
  const { responses, setItems } = await fixture(page);
  responses[base + "/cards/c-2/challenge"] = options;
  const started = Promise.withResolvers<void>();
  const canceled = Promise.withResolvers<void>();
  await page.exposeFunction("fixturePromptStarted", () => started.resolve());
  await page.exposeFunction("fixturePromptCanceled", () => canceled.resolve());
  await page.goto(home + "/decisions");
  await page.evaluate(() => {
    Object.defineProperty(navigator.credentials, "get", {
      configurable: true,
      value: ({ signal }: CredentialRequestOptions) =>
        new Promise((_, reject) => {
          void Reflect.get(window, "fixturePromptStarted")();
          signal?.addEventListener(
            "abort",
            () => {
              void Reflect.get(window, "fixturePromptCanceled")();
              reject(new DOMException("Canceled", "AbortError"));
            },
            { once: true },
          );
        }),
    });
  });
  let writes = 0;
  await page.route("**/cards/c-2/answer", async (route) => {
    writes++;
    await route.fulfill({ json: {} });
  });
  await page.getByRole("button", { name: "ガイドを更新する（推奨）" }).click();
  await started.promise;
  setItems([stop]);
  await changed(page);
  await canceled.promise;
  await expect(page.getByRole("button", { name: /要確認の停止/ })).toBeFocused();
  expect(writes).toBe(0);
});

test("hold during automatic checks and release, both with a signed challenge", async ({ page }) => {
  const { responses } = await fixture(page);
  const inbox = responses[base + "/inbox"] as InboxResponse;
  const view = inbox.threads.find((entry) => entry.thread === worker)!;
  const url = base + "/threads/" + worker;
  view.branch = "casm/00000001";
  view.delivery = {
    stage: "checks", owner: "hub", label: "検査待ち", next: "検査を待つ",
    reason: null, automation: { state: "running" },
  };
  responses[url] = response(view, []);
  const reason = "画面を本人が確認";
  const requests: unknown[] = [];
  await page.route("**" + url + "/hold-challenge", (route) => {
    requests.push(route.request().postDataJSON());
    return route.fulfill({ json: options });
  });
  await page.route("**" + url + "/hold", (route) => {
    const body = route.request().postDataJSON();
    requests.push(body);
    view.deliveryHold = body.hold ? { seq: 7, at, reason, origin: "human" } : null;
    view.delivery = {
      stage: "review", owner: "人", label: "承認待ち", next: "納品案を確認する",
      reason: null, automation: body.hold ? { state: "excluded", reason } : { state: "waiting" },
    };
    return route.fulfill({ json: { seq: body.hold ? 7 : 8, hold: body.hold } });
  });
  await page.goto(home + "/t/" + worker);
  const pane = page.locator(".pane-sub");
  await pane.getByRole("tab", { name: /^差分/ }).click();
  const input = pane.getByLabel("納品前に本人が確認する理由（任意）");
  await input.fill(reason);
  await pane.getByRole("button", { name: "passkey でこの案件だけ納品前に確認する" }).click();
  await expect(pane.getByText("納品前確認を指定中")).toBeVisible();
  await expect(pane.getByText(/自動納品が再開/)).toBeVisible();
  await pane.getByRole("button", { name: "passkey で納品前確認を解除" }).click();
  await expect(input).toBeVisible();
  // The reason goes into the signed challenge, not the answer.
  expect(requests).toEqual([
    { hold: true, reason },
    { hold: true, credential },
    { seq: 7 },
    { hold: false, credential },
  ]);
});

test("read paths use a passkey for registration, listing and removal", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await fixture(page);
  const entry = {
    alias: "reports",
    path: "/Users/me/work/reports",
    expiresAt: Date.parse("2099-01-01T10:00"),
  };
  const challenges: unknown[] = [];
  await page.route("**" + base + "/read-paths-challenge", async (route) => {
    challenges.push(route.request().postDataJSON());
    await route.fulfill({ json: options });
  });
  await page.route("**" + base + "/read-paths", async (route) => {
    expect(route.request().postDataJSON()).toEqual({ credential });
    await route.fulfill({ json: { paths: challenges.length === 3 ? [] : [entry], revision: 1 } });
  });
  await page.goto(home + "/decisions/policy");
  const form = page.locator(".read-paths");
  await form.getByLabel("名前").fill(entry.alias);
  await form.getByLabel("ディレクトリの絶対パス").fill(entry.path);
  await form.getByLabel("期限（この端末の時刻）").fill("2099-01-01T10:00");
  await form.getByRole("button", { name: "passkey で登録" }).click();
  await expect(form.getByText(entry.path)).toBeVisible();
  await page.reload();
  await expect(form.getByText(entry.path)).toHaveCount(0);
  await form.getByRole("button", { name: "passkey で一覧を表示" }).click();
  await expect(form.getByText(entry.path)).toBeVisible();
  await expectPageFits(page);
  await form.scrollIntoViewIfNeeded();
  await capture(page, "read-paths-390");
  await form.getByRole("button", { name: "passkey で reports を解除" }).click();
  await expect(form.getByText("登録済みの許可枠はありません。")).toBeVisible();
  expect(challenges).toEqual([
    { action: "set", ...entry },
    { action: "list" },
    { action: "remove", alias: entry.alias, revision: 1 },
  ]);
});
