// CASM_TEST_CHROMIUM: included in the worktree host check (docs/verify-ui.md).
import { expect, test as baseTest, type Page, type Route, type TestInfo } from "@playwright/test";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, request, type IncomingMessage, type Server } from "node:http";
import type { Socket } from "node:net";
import { duplexPair } from "node:stream";
import { webJson } from "../project-helpers.ts";
import { putByPerson } from "../../src/project/files.ts";
import { append, initProject } from "../../src/project/store.ts";
import { createWebHandler } from "../../src/project/web/server.ts";
import {
  base,
  origin,
  project,
  serveWorkspace,
  shots,
  staticHash,
  thread,
} from "./shot-fixture.ts";

const worker = "t-0000000a";
const secure = origin.replace("http:", "https:");
const shelfPath = "human/docs/checklist.md";
const photoName = "作業画面.png";
const noteName = "変更点.txt";
const content = "モバイル画面の余白と折り返しを確認してください。";

// Send the actual request bytes through the real HTTP handler without a listening socket.
async function forward(server: Server, route: Route) {
  const [client, peer] = duplexPair();
  server.emit("connection", peer);
  const req = route.request();
  const { pathname, search } = new URL(req.url());
  const body = req.postDataBuffer();
  try {
    const res = await new Promise<IncomingMessage>((resolve, reject) => {
      request(
        {
          path: pathname + search,
          method: req.method(),
          createConnection: () => client as Socket,
          headers: {
            host: "hub.test",
            origin: "https://hub.test",
            "tailscale-user-login": "owner",
            connection: "close",
            ...(body && {
              "content-type": req.headers()["content-type"]!,
              "content-length": body.length,
            }),
          },
        },
        resolve,
      )
        .on("error", reject)
        .end(body);
    });
    const chunks: Buffer[] = [];
    for await (const chunk of res) chunks.push(chunk);
    const headers = Object.fromEntries(
      Object.entries(res.headers).filter(
        (entry): entry is [string, string] =>
          typeof entry[1] === "string" && !["connection", "transfer-encoding"].includes(entry[0]),
      ),
    );
    await route.fulfill({ status: res.statusCode!, headers, body: Buffer.concat(chunks) });
  } finally {
    client.destroy();
    peer.destroy();
  }
}

// Chromium can fetch a download outside page.route. Give shelf reads a real
// same-origin endpoint while keeping the other requests on the in-memory handler.
const test = baseTest.extend<{ shelf: Server }>({
  // eslint-disable-next-line no-empty-pattern -- Playwright requires destructuring even without fixture dependencies.
  shelf: async ({}, use) => {
    const shelf = createServer();
    shelf.listen(0, "127.0.0.1");
    await once(shelf, "listening");
    try {
      await use(shelf);
    } finally {
      const closed = once(shelf, "close");
      shelf.close();
      shelf.closeAllConnections();
      await closed;
    }
  },
});

test.use({ colorScheme: "light" });

async function fixture(page: Page, info: TestInfo, target = "coord", shelf?: Server) {
  const dir = info.outputPath("state");
  const repo = info.outputPath("repo");
  await mkdir(repo, { recursive: true });
  initProject(dir, { name: project, repo, coordinator: "codex" });
  const views = [thread("coord", "調整役", "idle"), thread(worker, "モバイル表示の確認", "idle")];
  for (const view of views)
    append(dir, project, {
      kind: "thread.created",
      thread: view.thread,
      title: view.title,
      origin: "human",
      agent: "codex",
      awaitingBase: view.thread === worker,
    });
  append(dir, project, {
    kind: target === "coord" ? "reply" : "post",
    thread: target,
    origin: "agent",
    text: "画面と変更点を送ってください。",
  });
  const note = info.outputPath("note.md");
  await writeFile(note, content);
  append(dir, project, putByPerson(dir, project, shelfPath.slice(6), note));
  const server = createServer(
    await createWebHandler(dir, {
      host: "hub.test",
      owner: "owner",
      port: 0,
      httpsPort: 443,
      notify: { ntfy: null },
    }),
  );
  let site = secure;
  if (shelf) {
    const address = shelf.address();
    if (!address || typeof address === "string") throw new Error("Missing shelf port");
    site = "http://127.0.0.1:" + address.port;
    shelf.on("request", (req, res) => {
      if (req.method !== "GET" || !req.url?.startsWith(base + "/shelf/human/att/")) {
        res.writeHead(404).end();
        return;
      }
      req.headers.host = "hub.test";
      req.headers.origin = "https://hub.test";
      req.headers["tailscale-user-login"] = "owner";
      server.emit("request", req, res);
    });
  }
  const service = { running: true, generation: "A", gitHead: null, updateAvailable: false };
  await serveWorkspace(
    page,
    {
      "/api/system": { staticHash, web: service, hub: service },
      [base + "/inbox"]: {
        hub: service,
        threads: views,
        replies: [],
        coordinator: { agent: "codex", model: null, effort: null },
      },
      [base + "/diagnostics"]: null,
      [base + "/memory"]: { topics: [] },
    },
    site,
  );
  const uploads: string[] = [];
  const copies: string[] = [];
  const sends: { text: string; attachments: string[] }[] = [];
  await page.route(
    /\/(attachments\/|shelf\/|threads\/(?:coord|t-\w+)(?:\?|\/send|\/messages\/)|say$|files$)/,
    async (route) => {
      const url = new URL(route.request().url());
      if (shelf && url.origin === site && url.pathname.startsWith(base + "/shelf/human/att/"))
        return route.continue();
      if (url.pathname.endsWith("/upload")) uploads.push(url.searchParams.get("name")!);
      if (url.pathname.endsWith("/copy")) copies.push(route.request().postDataJSON().path);
      if (/\/(?:say|send)$/.test(url.pathname)) sends.push(route.request().postDataJSON());
      await forward(server, route);
    },
  );
  await page.goto(site + "/#/p/" + project + (target === "coord" ? "" : "/t/" + target));
  const pane = page.locator(target === "coord" ? ".pane-main" : ".pane-sub");
  const form = pane.locator(".composer");
  await expect(form).toBeVisible();
  return {
    pane,
    form,
    uploads,
    copies,
    sends,
    server,
    send: form.locator("button[type=submit]").first(),
    strip: form.getByRole("list", { name: "送信前の添付" }),
    input: form.getByLabel("端末のファイル"),
  };
}

async function fit(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
  for (const el of await page
    .locator(".attachment-strip:visible, .message-attachments:visible, .attachment-dialog[open]")
    .all()) {
    expect(await el.evaluate((e) => e.scrollWidth - e.clientWidth)).toBe(0);
  }
}
async function capture(page: Page, name: string) {
  if (process.env.CASM_CAPTURE_ATTACHMENT_SHOTS)
    await page.screenshot({
      path: new URL("attachments-" + name + ".png", shots).pathname,
      animations: "disabled",
    });
}
const noteFile = { name: noteName, mimeType: "text/plain", buffer: Buffer.from(content) };
for (const [width, target] of [
  [360, "coord"],
  [390, worker],
] as const) {
  test(`${width}px で端末とファイル一覧から添付し、確定した画像とファイルを取り戻して再送する`, async ({
    page,
    shelf,
  }, info) => {
    await page.setViewportSize({ width, height: 844 });
    const { form, pane, strip, send, uploads, copies, sends } = await fixture(
      page,
      info,
      target,
      shelf,
    );
    const box = form.getByRole("textbox");
    expect(
      await box.evaluate((e) => parseFloat(getComputedStyle(e).fontSize)),
    ).toBeGreaterThanOrEqual(16);
    await box.fill("作業画面と変更点の確認をお願いします。");
    await form.getByRole("button", { name: "添付", exact: true }).click();
    const pick = page.getByRole("dialog", { name: "添付を選ぶ" });
    const chooser = page.waitForEvent("filechooser");
    await pick.getByRole("button", { name: "写真・ファイルを選ぶ" }).click();
    const image = await readFile(new URL("desktop-dark.png", shots));
    await (
      await chooser
    ).setFiles([{ name: photoName, mimeType: "image/png", buffer: image }, noteFile]);
    await expect(strip.getByRole("listitem")).toHaveCount(2);
    await expect(strip.locator("canvas")).toBeVisible();
    await expect(send).toBeEnabled();
    await expect(strip).toContainText(Buffer.byteLength(content) + " B");
    await fit(page);
    if (width === 360) await capture(page, "preview-360");
    await send.click();
    const thumb = pane.getByRole("button", { name: photoName + " を拡大" });
    const card = pane.getByRole("link", { name: new RegExp(noteName) });
    await expect(thumb).toBeInViewport();
    await expect(card).toHaveAttribute("download", noteName);
    const href = await card.getAttribute("href");
    expect(href).toMatch(
      new RegExp("/shelf/human/att/[a-f0-9]{64}/" + encodeURIComponent(noteName) + "$"),
    );
    await expect(card).toContainText(Buffer.byteLength(content) + " B");
    const downloaded = page.waitForEvent("download");
    await card.click();
    const download = await downloaded;
    expect(download.suggestedFilename()).toBe(noteName);
    expect(await readFile((await download.path())!, "utf8")).toBe(content);
    await expect
      .poll(() => thumb.locator("img").evaluate((el: HTMLImageElement) => el.naturalWidth))
      .toBeGreaterThan(0);
    await fit(page);
    if (width === 390) {
      const dismiss = page.locator("#status-close");
      if (await dismiss.isVisible()) await dismiss.click();
      await capture(page, "timeline-390");
    }
    await thumb.click();
    const lightbox = page.getByRole("dialog", { name: "画像の拡大表示" });
    await expect(lightbox).toBeVisible();
    const full = lightbox.getByRole("img", { name: photoName });
    await expect
      .poll(() => full.evaluate((el) => el.getBoundingClientRect().width))
      .toBeGreaterThan(200);
    await fit(page);
    if (width === 390) await capture(page, "lightbox-390");
    await page.keyboard.press("Escape");
    await expect(lightbox).toBeHidden();
    await expect(thumb).toBeFocused();

    await form.getByRole("button", { name: "添付", exact: true }).click();
    await pick.getByRole("button", { name: "保存済みのファイルから選ぶ" }).click();
    await pick.getByRole("button", { name: new RegExp(shelfPath.slice(6)) }).click();
    await expect(strip).toContainText("checklist.md");
    await expect(send).toBeEnabled();
    await pane.getByRole("button", { name: "編集欄に戻す" }).click();
    await expect(strip.getByRole("listitem")).toHaveCount(3);
    await pane.getByRole("button", { name: "元の下書きだけ" }).click();
    await expect(strip.getByRole("listitem")).toHaveCount(1);
    await expect(strip).toContainText("checklist.md");
    await pane.getByRole("button", { name: "取り戻した文だけ" }).click();
    await expect(strip.getByRole("listitem")).toHaveCount(2);
    await expect(strip.locator("img")).toBeVisible();
    await pane.getByRole("button", { name: "連結のまま" }).click();
    await strip.getByRole("button", { name: "checklist.md を外す" }).click();
    await box.fill("");
    await send.click();
    await expect(thumb).toBeVisible();
    await expect(strip).toHaveCount(0);
    expect(uploads.toSorted()).toEqual([photoName, noteName].toSorted());
    expect(copies).toEqual([shelfPath]);
    expect(sends[0]?.attachments.every((id) => id.startsWith("stage:"))).toBe(true);
    expect(sends[1]).toEqual({
      text: "",
      attachments: sends[0]!.attachments.map((id) => id.replace("stage:", "human/att/")),
    });
  });
}

test("8 MiB・4件の上限、失敗、処理中の削除、ドロップとペースト", async ({ page }, info) => {
  const { form, input, send, strip, uploads } = await fixture(page, info);
  await input.setInputFiles({
    ...noteFile,
    name: "大きい.txt",
    buffer: Buffer.alloc(8 * 1024 * 1024 + 1),
  });
  await expect(form.getByRole("alert")).toContainText("8 MiB");
  await input.setInputFiles(
    Array.from({ length: 5 }, (_, i) => ({ ...noteFile, name: i + ".txt" })),
  );
  await expect(form.getByRole("alert")).toContainText("4件");
  expect(uploads).toEqual([]);
  const held = Promise.withResolvers<void>();
  await page.route("**/attachments/upload?name=hold.txt", async (route) => {
    await held.promise;
    await route.fulfill({ status: 503, json: { error: "通信エラー" } });
  });
  try {
    await input.setInputFiles({ ...noteFile, name: "hold.txt" });
    await expect(strip).toContainText("アップロード中");
    await expect(send).toBeDisabled();
    await strip.getByRole("button", { name: "hold.txt を外す" }).click();
  } finally {
    held.resolve();
  }
  await expect(strip).toHaveCount(0);
  await input.setInputFiles({ ...noteFile, name: "hold.txt" });
  await expect(strip.getByRole("alert")).toContainText("通信エラー");
  await expect(send).toBeDisabled();
  await strip.getByRole("button", { name: "hold.txt を外す" }).click();

  await form.evaluate((el) => {
    const transfer = new DataTransfer();
    for (const ext of ["svg", "html", "pdf"])
      transfer.items.add(new File(["<svg/>"], "document." + ext));
    el.dispatchEvent(
      new DragEvent("drop", { dataTransfer: transfer, bubbles: true, cancelable: true }),
    );
    const clipboard = new DataTransfer();
    const data = Uint8Array.from(
      atob(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/F9sAAAAASUVORK5CYII=",
      ),
      (c) => c.charCodeAt(0),
    );
    clipboard.items.add(new File([data], "clipboard.png", { type: "image/png" }));
    // Firefox creates an empty clipboard for constructed ClipboardEvents.
    const paste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(paste, "clipboardData", { value: clipboard });
    el.querySelector("textarea")!.dispatchEvent(paste);
  });
  await expect(strip.getByRole("listitem")).toHaveCount(4);
  await expect(send).toBeEnabled();
  await input.setInputFiles(noteFile);
  await expect(form.getByRole("alert")).toContainText("4件");
  await send.click();
  await expect(page.locator(".attachment-download")).toHaveCount(3);
  await expect(page.locator(".attachment-photo")).toHaveCount(1);
});

test("取り戻し応答が途切れても同じ添付を二重にせず、5件の下書きから4件を選んで送れる", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const { input, send, strip, form, pane, sends, server } = await fixture(page, info);
  const select = (names: string[]) =>
    input.setInputFiles(names.map((name) => ({ ...noteFile, name })));
  await select(["a.txt", "b.txt", "c.txt"]);
  await expect(strip.getByRole("listitem")).toHaveCount(3);
  await expect(send).toBeEnabled();
  await send.click();
  const withdraw = pane.getByRole("button", { name: "編集欄に戻す" });
  await expect(withdraw).toBeVisible();
  await select(["a.txt", "d.txt", "e.txt"]);
  await expect(strip.getByRole("listitem")).toHaveCount(3);
  await expect(withdraw).toBeEnabled();
  await page.route("**/messages/*/withdraw", async (route) => {
    await webJson(server, new URL(route.request().url()).pathname, {});
    await route.abort();
  });
  await withdraw.click();
  await expect(strip.getByRole("listitem")).toHaveCount(5);
  await expect(send).toBeDisabled();
  await expect(form.getByRole("alert")).toContainText("4件");
  await fit(page);
  await form.getByRole("button", { name: "元の下書きだけ" }).click();
  await expect(strip.getByRole("listitem")).toHaveCount(3);
  await expect(strip).toContainText("e.txt");
  await form.getByRole("button", { name: "連結のまま" }).click();
  await strip.getByRole("button", { name: "e.txt を外す" }).click();
  await send.click();
  await expect(pane.locator(".attachment-download")).toHaveCount(4);
  expect(sends[1]?.attachments.map((id) => id.split("/").at(-1))).toEqual([
    "a.txt",
    "b.txt",
    "c.txt",
    "d.txt",
  ]);
});
