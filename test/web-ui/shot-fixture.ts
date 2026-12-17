import { webStaticHash } from "../../src/project/runtime.ts";
import { expect, type Locator, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import type { Event, ThreadView } from "../../src/project/types.ts";
import type { ThreadResponse } from "../../src/project/web/types.ts";

export const staticHash = webStaticHash();
export const site = new URL("../../.web-dist/current/", import.meta.url);
export const shots = new URL("../../shots/", import.meta.url);
export const origin = "http://casm.local";
export const at = "2026-12-08T10:42:00+09:00";
export const project = "workspace-ui";
export const base = "/api/p/" + project;
export const workspace = origin + "/#/p/" + project;
export function thread(id: string, title: string, state: ThreadView["state"]): ThreadView {
  return {
    thread: id,
    title,
    state,
    role: id === "coord" ? "coordinator" : "thread",
    agent: "codex",
    model: null,
    effort: null,
    casmId: id,
    branch: null,
    targetRef: null,
    handle: null,
    createdAt: at,
    createdSeq: null,
    requestSeq: null,
    reason: null,
    lastPost: null,
    progress: null,
    cards: [],
    undelivered: [],
    rejected: 0,
    tainted: false,
    turns: 1,
    lastHumanSeq: 0,
    autonomousWakes: 0,
    after: [],
  };
}
export function event(seq: number, kind: string, data: Partial<Event>): Event {
  return { seq, at, kind, origin: "agent", thread: "coord", v: 1, ...data };
}
export function response(view: ThreadView, events: Event[]): ThreadResponse {
  return { view, events, diff: null, images: [], verify: null, verifyCommand: null };
}

// Neighbouring status lines fold to one line. Opens every run, for checks of the lines inside.
export async function openStatusRuns(pane: Locator) {
  await expect(pane.locator("[data-row]").first()).toBeVisible();
  const folded = pane.locator('.status-run-toggle[aria-expanded="false"]');
  while (await folded.count()) await folded.first().click();
  // Runs unfold over a short transition; measure and shoot only the final layout.
  await pane
    .locator(".status-run-body")
    .evaluateAll((bodies) =>
      Promise.all(bodies.flatMap((body) => body.getAnimations()).map((a) => a.finished)),
    );
}

export async function serveWorkspace(
  page: Page,
  responses: Record<string, unknown>,
  expectedOrigin = origin,
) {
  const manifest = JSON.parse(await readFile(new URL("manifest.json", site), "utf8")) as Record<
    string,
    string
  >;
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (url.origin !== expectedOrigin) return route.abort();
    const isDocument = path === "/" || path === "/enroll";
    if (isDocument || Object.hasOwn(manifest, path)) {
      return route.fulfill({
        body: await readFile(new URL(isDocument ? "index.html" : path.slice(1), site)),
        contentType: manifest[path] ?? "text/html; charset=utf-8",
        headers: {
          "content-security-policy":
            "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'",
        },
      });
    }
    if (path.endsWith("/events"))
      return route.fulfill({
        contentType: "text/event-stream",
        body:
          "retry: 600000\n\n" +
          (path === "/api/events"
            ? "event: system\ndata: " + JSON.stringify(responses["/api/system"]) + "\n\n"
            : ""),
      });
    if (Object.hasOwn(responses, path)) return route.fulfill({ json: responses[path] });
    return route.fulfill({ status: 404, json: { error: "fixture does not define " + path } });
  });
}
