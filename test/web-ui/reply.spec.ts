import { expect, test } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import { eventBody } from "../../src/project/body.ts";
import { append, initProject, readEvents } from "../../src/project/store.ts";
import { createWebHandler } from "../../src/project/web/server.ts";
import { webJson } from "../project-helpers.ts";
import { base, project, serveWorkspace, shots, staticHash, workspace } from "./shot-fixture.ts";

const worker = "t-0000000a";
const system = { running: true, generation: "A", gitHead: null, updateAvailable: false };

for (const { target, kind, paneName, endpoint, recipient, shot, width } of [
  {
    target: "coord",
    kind: "reply",
    paneName: "調整役との会話",
    endpoint: `${base}/say`,
    recipient: "調整役",
    shot: "reply-coordinator.png",
    width: 1440,
  },
  {
    target: worker,
    kind: "post",
    paneName: "スレッドの会話",
    endpoint: `${base}/threads/${worker}/send`,
    recipient: "スレッド",
    shot: "reply-thread.png",
    width: 1440,
  },
  {
    target: worker,
    kind: "post",
    paneName: "スレッドの会話",
    endpoint: `${base}/threads/${worker}/send`,
    recipient: "スレッド",
    shot: null,
    width: 390,
  },
  // The widest phones: the pane is about 420px, still too narrow for a column beside the bubble.
  {
    target: "coord",
    kind: "reply",
    paneName: "調整役との会話",
    endpoint: `${base}/say`,
    recipient: "調整役",
    shot: null,
    width: 440,
  },
]) {
  test(`${recipient}の発話を ${width}px で引用して返信できる`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: width < 760 ? 1150 : 1000 });
    const dir = testInfo.outputPath("state");
    const repo = testInfo.outputPath("repo");
    await mkdir(repo, { recursive: true });
    initProject(dir, { name: project, repo, coordinator: "codex" });

    for (const thread of ["coord", worker]) {
      append(dir, project, {
        kind: "thread.created",
        origin: "human",
        thread,
        agent: "codex",
        title: thread === "coord" ? "調整役" : "配色の確認",
      });
    }
    const humanText = "ライトとダークの両方で、見出しの色を確認してください。";
    const postedAt = "2026-12-08T01:42:10Z";
    const deliveredAt = "2026-12-08T01:42:50Z";
    const delayedAt = "2026-12-08T01:41:00Z";
    const human = append(dir, project, {
      kind: "message",
      origin: "human",
      thread: target,
      text: humanText,
      at: postedAt,
    });
    const delayed = append(dir, project, {
      kind: "message",
      origin: "human",
      thread: target,
      text: "比較用の画像もお願いします。",
      at: delayedAt,
    });
    const proxyText = "手元から確認結果の共有をお願いしました。";
    const proxy = append(dir, project, {
      kind: "message",
      origin: "agent",
      vouched: true,
      from: "codex:local",
      thread: target,
      text: proxyText,
    });
    const log = append(dir, project, {
      kind: "progress",
      origin: "agent",
      thread: target,
      items: [{ text: "配色を確認", status: "done" }],
    });
    const relay = append(dir, project, {
      kind: "message",
      origin: "agent",
      from: target === "coord" ? worker : "coord",
      thread: target,
      text: "比較用の配色案を共有します。",
    });
    append(dir, project, {
      kind: "delivered",
      origin: "hub",
      thread: target,
      seqs: [human.seq, delayed.seq, proxy.seq, relay.seq],
      turn: 1,
      at: deliveredAt,
    });
    const pending = append(dir, project, {
      kind: "message",
      origin: "human",
      thread: target,
      text: "説明もお願いします。",
      at: deliveredAt,
    });
    const sourceOpening = "ダーク表示の見出しを調整しました。";
    const sourceText = [
      sourceOpening,
      "本文と見出しの色を比較し、どちらの表示でも読みやすい配色にそろえました。",
      "モバイルで見出しが折り返す場合も、本文との間隔を確認しました。",
      "ライト表示でも確認済みです。",
    ].join("\n\n");
    const source = append(dir, project, {
      kind,
      origin: "agent",
      thread: target,
      text: sourceText,
    });
    const server = createServer(
      await createWebHandler(dir, {
        host: "hub.test",
        owner: "owner",
        httpsPort: 443,
        port: 0,
        notify: { ntfy: null },
      }),
    );
    await serveWorkspace(page, {
      "/api/models": { agents: [] },
      "/api/system": { staticHash, web: system, hub: system },
    });
    for (const path of [
      `${base}/inbox`,
      `${base}/diagnostics`,
      `${base}/decisions/summary`,
      `${base}/memory`,
      `${base}/files`,
      `${base}/threads/coord`,
      `${base}/threads/${worker}`,
      endpoint,
    ]) {
      await page.route(
        (url) => url.pathname === path,
        async (route) => {
          const request = route.request();
          const { pathname, search } = new URL(request.url());
          const body = path === endpoint ? request.postDataJSON() : undefined;
          await route.fulfill({ json: await webJson(server, pathname + search, body) });
        },
      );
    }

    await page.goto(workspace + (target === worker ? `/t/${worker}` : ""));
    const pane = page.getByRole("region", { name: paneName });
    const row = ({ seq }: { seq: number }) => pane.locator(`[data-seq="${seq}"]`);
    const replyButton = (item: { seq: number }) =>
      row(item).getByRole("button", { name: "返信", exact: true });
    await expect(replyButton(source)).toBeVisible();
    await expect(replyButton(relay)).toBeVisible();
    for (const [item, text] of [
      [human, humanText],
      [proxy, proxyText],
    ] as const) {
      await expect(row(item)).toContainText(text);
      await expect(replyButton(item)).toHaveCount(0);
    }
    await pane.getByRole("checkbox", { name: "詳細ログを表示" }).check();
    await expect(row(log).locator(".log-line")).toBeVisible();
    await expect(replyButton(log)).toHaveCount(0);
    await expect(pane.getByRole("separator").first()).toBeVisible();
    await expect(
      pane.getByRole("separator").getByRole("button", { name: "返信", exact: true }),
    ).toHaveCount(0);
    await pane.getByRole("checkbox", { name: "詳細ログを表示" }).uncheck();

    const bubble = (item: { seq: number }) => row(item).locator(".msg-bubble");
    const footer = (item: { seq: number }) => row(item).locator(".msg-footer");
    await expect(footer(human).locator("time")).toHaveCount(1);
    await expect(footer(human).locator(".delivery-receipt time")).toHaveAttribute(
      "datetime",
      deliveredAt,
    );
    await expect(footer(delayed).locator("time")).toHaveCount(2);
    await expect(footer(delayed).locator("time").first()).toHaveAttribute("datetime", delayedAt);
    await expect(footer(delayed)).toContainText("· 配達済み");
    await expect(footer(pending).getByRole("note")).toContainText("届け待ち");
    for (const item of [human, delayed, pending]) {
      expect(await footer(item).evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
      const boxes = await footer(item).locator(":scope > *").evaluateAll((nodes) =>
        nodes.map((node) => {
          const { top, height } = node.getBoundingClientRect();
          return top + height / 2;
        }),
      );
      expect(Math.max(...boxes) - Math.min(...boxes)).toBeLessThan(1);
    }
    const [humanBody, humanFooter] = await Promise.all([
      bubble(human).boundingBox(),
      footer(human).boundingBox(),
    ]);
    expect(humanFooter!.y).toBeGreaterThanOrEqual(humanBody!.y + humanBody!.height);
    for (const item of [relay, source]) {
      const time = footer(item).locator("time");
      await expect(time).toBeVisible();
      const [bodyBox, footerBox, timeBox, buttonBox] = await Promise.all([
        bubble(item).boundingBox(),
        footer(item).boundingBox(),
        time.boundingBox(),
        replyButton(item).boundingBox(),
      ]);
      const bubbleBottom = bodyBox!.y + bodyBox!.height;
      if (width < 760) {
        expect(footerBox!.y).toBeGreaterThanOrEqual(bubbleBottom);
        // The long message takes the row the column used to take.
        if (item === source) {
          const line = (await row(item).locator(".msg").boundingBox())!;
          expect(bodyBox!.width).toBeGreaterThan(line.width - 2);
        }
      } else {
        const gap = footerBox!.x - (bodyBox!.x + bodyBox!.width);
        expect(gap).toBeGreaterThan(0);
        expect(gap).toBeLessThanOrEqual(12);
        expect(Math.abs(footerBox!.y + footerBox!.height - bubbleBottom)).toBeLessThan(1);
        expect(buttonBox!.y).toBeGreaterThanOrEqual(timeBox!.y + timeBox!.height);
        expect(Math.abs(buttonBox!.x - timeBox!.x)).toBeLessThan(1);
      }
    }
    const timeline = pane.locator(".chat-scroll");
    expect(await timeline.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    if (process.env.CASM_HUMAN_MESSAGE_FOOTER_SHOTS === "1" && target === worker) {
      await row(human).evaluate((el) => el.scrollIntoView({ block: "start" }));
      await expect(bubble(human)).toBeInViewport({ ratio: 1 });
      await expect(footer(pending)).toBeInViewport({ ratio: 1 });
      await page.screenshot({
        path: new URL(`human-message-footer-${width}.png`, shots).pathname,
        animations: "disabled",
      });
    }
    if (process.env.CASM_REPLY_PLACEMENT_SHOTS === "1" && target === worker) {
      await row(relay).evaluate((el) => el.scrollIntoView({ block: "start" }));
      for (const item of [relay, source]) {
        await expect(bubble(item)).toBeInViewport({ ratio: 1 });
        await expect(footer(item)).toBeInViewport({ ratio: 1 });
      }
      await page.screenshot({
        path: new URL(`reply-placement-${width}.png`, shots).pathname,
        animations: "disabled",
      });
    }

    await replyButton(source).focus();
    await page.keyboard.press("Enter");
    const preview = pane.locator(".reply-preview");
    await expect(preview).toContainText(`返信元 #${source.seq}`);
    await expect(preview).toContainText(sourceText);
    const box = pane.getByRole("textbox");
    await expect(box).toBeFocused();
    const text = "確認ありがとうございます。この配色で進めてください。";
    await box.fill(text);
    if (shot && process.env.CASM_REPLY_SHOTS === "1") {
      await page.setViewportSize({ width: 1440, height: 1080 });
      await expect(row(human)).toBeInViewport({ ratio: 0.9 });
      await page.screenshot({ path: new URL(shot, shots).pathname, animations: "disabled" });
    }
    const request = page.waitForRequest((req) => new URL(req.url()).pathname === endpoint);
    await pane.getByRole("button", { name: `${recipient}に送る` }).click();
    expect((await request).postDataJSON()).toEqual({ text, replyTo: source.seq });
    await expect(preview).toHaveCount(0);
    if (target === "coord") await expect(box).toBeFocused();
    const sent = readEvents(dir, project).at(-1)!;
    expect(sent).toMatchObject({ thread: target, text, replyTo: source.seq, origin: "human" });
    const quote = row(sent).getByRole("button", { name: `返信元 #${source.seq}` });
    await expect(quote).toContainText(sourceOpening);
    await expect(replyButton(sent)).toHaveCount(0);
    await quote.click();
    await expect(row(source)).toBeFocused();
    expect(eventBody(sent, new Map(), new Map(), readEvents(dir, project)).text).toContain(
      sourceOpening,
    );
  });
}
