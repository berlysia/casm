// Each card comes from the real decision list, with local fixture data only.
import { expect, type Browser } from "@playwright/test";
import type { Decision, Resolution } from "../../src/project/types.ts";
import { challenge, plan } from "./decision-shots-scenes.ts";
import {
  base,
  origin,
  project,
  response,
  serveWorkspace,
  staticHash,
  thread,
} from "./shot-fixture.ts";

const secure = origin.replace("http:", "https:");
const beforeImage = "t-3c4d5e6f/verify-1.png";
const afterImage = "t-3c4d5e6f/verify-2.png";
function card(
  id: string,
  title: string,
  reason: Resolution["reason"],
  summary: string,
  before: string,
  after: string,
  unchanged: string,
  opinion: string,
  focus = "",
  scope: Pick<Resolution, "gained" | "lost" | "sources" | "used"> = {},
): Decision {
  return {
    kind: "delivery",
    thread: id,
    title,
    id: "delivery:" + id,
    stage: "review",
    reason: "承認後の変更",
    resolution: {
      reason,
      title: summary,
      before,
      after,
      unchanged,
      opinion,
      focus,
      head: "b".repeat(40),
      from: "a".repeat(40),
      diff: "- " + before + "\n+ " + after,
      ...scope,
      ...(reason === "appearance" && { beforeImage, afterImage }),
    },
  };
}

const question = "Enter キーで送信しますか？ 誤送信を防ぐため、改行を勧めます。";
const items: Decision[] = [
  card(
    "t-1a2b3c4d",
    "未回答の質問を順に開く",
    "behavior",
    "返信すると、次の質問が自動で開きます",
    "一覧に戻って自分で選びます。",
    "次の未回答の質問が開きます。",
    "返信の内容と送信先は同じです。",
    "続けて答えられます。質問の順番を選びたいときは一覧に戻る操作が増えます。",
  ),
  {
    kind: "ask",
    title: "返信欄のキー操作",
    thread: "t-2b3c4d5e",
    reason: question,
    id: "c-2",
    card: {
      card: "c-2",
      thread: "t-2b3c4d5e",
      seq: 2,
      question,
      options: [
        {
          label: "Enter で改行する",
          consequence: "誤送信を防げます。送信には送信ボタンを使います。",
        },
        {
          label: "Enter で送信する",
          consequence: "短い返信が早くなります。改行には Shift が必要です。",
        },
      ],
      recommended: 0,
      cardSha256: "fixture",
      origin: "agent",
      about: null,
      irreversible: true,
      proceeding: false,
      tainted: false,
      answered: null,
      withdrawn: null,
    },
  },
  card(
    "t-3c4d5e6f",
    "通知一覧の状態表示",
    "appearance",
    "「確認待ち」が説明の下に移ります",
    "件名の横",
    "説明の下",
    "表示する条件と文言は同じです。",
    "長い件名でも表示が重なりません。一覧で一度に見える件数は減ります。",
  ),
  card(
    "t-4d5e6f70",
    "共有リンクの管理",
    "authority",
    "編集者も共有リンクを作れます",
    "管理者だけが作成できます。",
    "編集者も作成できます。",
    "リンクを無効にできるのは管理者だけです。",
    "編集者が管理者の確認を経ずに共有できます。",
    "編集者が作ったリンクも、管理者の確認なしで公開してよいですか？",
    {
      gained: "編集者が共有リンクを作り、外部の人に渡せます。",
      lost: "なし。管理者の操作はすべて残ります。",
    },
  ),
  card(
    "t-5e6f7081",
    "設定画面の日付入力",
    "external",
    "日付の入力例に公式ガイドの表記を使います",
    "例　2026/12/16",
    "例　2026-12-16",
    "どちらの形式でも入力できます。",
    "変更は入力例だけです。日付を保存する処理には影響しません。",
    "公式ガイドの表記に合わせた入力例で進めますか？",
    {
      sources: "日付ライブラリの公式ガイド「日付の形式」",
      used: "設定画面の入力欄に添える例だけです。",
    },
  ),
  card(
    "t-6f708192",
    "通信が戻ったときの再送",
    "unknown",
    "オフライン時の再送処理が変わります",
    "復帰後に一度だけ送信。",
    "復帰後の送信回数は未確認。",
    "オンラインでは一度だけ送信します。",
    "通信が切れる状況を再現できず、重複送信の可能性が残ります。",
    "重複送信の可能性が残ったまま、この変更を入れますか？",
  ),
  // The hub judged the lines sensitive although the reviewer reported no change.
  card(
    "t-708192a3",
    "古い下書きの整理",
    "authority",
    "衝突を解いた後の動きを確認してください",
    "30 日後に一覧から隠します。",
    "30 日後に一覧から隠します。",
    "下書きの保存先は同じです。",
    "衝突の両側を残しました。",
    "承認・権限・削除・外部送信に関わる可能性があります",
  ),
];

export async function sceneSheet(browser: Browser): Promise<Buffer> {
  const sheet = await browser.newPage({ viewport: { width: 1150, height: 900 } });
  try {
    const pictures = new Map<string, Buffer>();
    for (const path of [beforeImage, afterImage]) {
      const badge = "<span>確認待ち</span>";
      await sheet.setContent(`<style>main{width:260px;padding:12px;font:16px system-ui}span{color:teal;background:#eff}p{margin:8px 0}</style>
      <main>通知の設定 ${path === beforeImage ? badge : ""}<p>メールの配信時間を変更</p>${path === afterImage ? badge : ""}</main>`);
      pictures.set(path, await sheet.locator("main").screenshot());
    }
    const columns: string[] = [];
    for (const width of [1440, 390]) {
      const page = await browser.newPage({
        viewport: { width, height: 900 },
        colorScheme: "light",
      });
      try {
        const coord = thread("coord", "調整役", "idle");
        const service = { running: true, generation: "a", gitHead: null, updateAvailable: false };
        const counts = { ask: 1, delivery: 6, stop: 0, total: 7, rechecking: 0 };
        await serveWorkspace(
          page,
          {
            "/api/system": { staticHash, web: service, hub: service },
            "/api/models": { agents: [] },
            [base + "/inbox"]: {
              threads: [coord, ...items.map((i) => thread(i.thread!, i.title, "review_ready"))],
              hub: service,
              replies: [],
              coordinator: { agent: "codex", model: null, effort: null },
            },
            [base + "/threads/coord"]: response(coord, []),
            [base + "/diagnostics"]: null,
            [base + "/files"]: { files: [] },
            [base + "/memory"]: { topics: [] },
            [base + "/decisions"]: { items, counts, cursor: 1 },
            [base + "/decisions/summary"]: { counts, cursor: 1 },
          },
          secure,
        );
        await page.route("**" + base + "/shelf/**", (route) => {
          const path = decodeURIComponent(new URL(route.request().url()).pathname).slice(
            (base + "/shelf/").length,
          );
          return route.fulfill({ contentType: "image/png", body: pictures.get(path)! });
        });
        await page.goto(secure + "/#/p/" + project + "/decisions");
        const shots: string[] = [];
        for (const [i, item] of items.entries()) {
          const row = page.locator(".decision-list > li").nth(i);
          await row.locator(".decision-summary").click();
          await expect(row.locator(".decision-detail")).toBeVisible();
          await expect(row).toContainText(item.thread!);
          await expect(row).toContainText(item.title);
          if (item.kind === "ask") await expect(row.locator(".decision-option")).toHaveCount(2);
          else {
            const panel = row.locator(".resolution");
            await expect(panel.locator("button")).toHaveCount(3);
            const accept = panel.getByRole("button", { name: "このまま入れる", exact: true });
            await expect(accept).toBeVisible();
            if (item.kind === "delivery" && item.resolution?.reason === "unknown") {
              const preview = { ...plan, head: item.resolution.head };
              await page.route(
                "**" + base + "/threads/" + item.thread + "/close-challenge",
                (route) => route.fulfill({ json: { ...challenge, plan: preview } }),
              );
              await accept.click();
              await expect(panel).toContainText("上の納品案を承認します");
              await expect(accept).toBeVisible();
              await page.mouse.move(0, 0);
            }
            await expect(panel.locator("details")).not.toHaveAttribute("open", "");
            const reason = item.kind === "delivery" ? item.resolution?.reason : undefined;
            const scope =
              reason === "authority"
                ? (["権限や操作の変化", ["新しくできること", "できなくなること"]] as const)
                : reason === "external"
                  ? (["外部参照の内容", ["読んだ資料", "使った箇所"]] as const)
                  : undefined;
            await expect(panel.locator(".resolution-scope")).toHaveCount(scope ? 1 : 0);
            if (scope) {
              const group = panel.getByRole("group", { name: scope[0] });
              await expect(group.locator("strong")).toHaveText([...scope[1]]);
              const told =
                item.kind === "delivery" &&
                [item.resolution?.gained, item.resolution?.sources].some(Boolean);
              await expect(group.locator(".resolution-missing")).toHaveCount(told ? 0 : 2);
            }
            if (i >= 3) {
              const background = await panel
                .locator("button")
                .nth(1)
                .evaluate((el) => getComputedStyle(el).backgroundColor);
              await expect(panel.locator("button").first()).toHaveCSS(
                "background-color",
                background,
              );
            }
            if (i === 2) {
              await expect(panel.locator("img")).toHaveCount(2);
              await panel
                .locator("img")
                .evaluateAll((images) =>
                  Promise.all(images.map((img) => (img as HTMLImageElement).decode())),
                );
            }
          }
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth),
          ).toBeLessThanOrEqual(width);
          const shot = await row.screenshot({ animations: "disabled" });
          shots.push(`<img src="data:image/png;base64,${shot.toString("base64")}">`);
        }
        columns.push(`<section><h2>${width}px</h2>${shots.join("")}</section>`);
      } finally {
        await page.close();
      }
    }
    await sheet.setContent(
      `<!doctype html><style>body{display:flex;gap:16px;background:#e2e8f0;font:14px system-ui}img{display:block;margin-bottom:10px;background:white}</style>${columns.join("")}`,
    );
    return await sheet.screenshot({ fullPage: true });
  } finally {
    await sheet.close();
  }
}
