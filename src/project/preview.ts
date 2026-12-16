// Work-in-progress screenshots have their own queue and receipts. A preview never
// satisfies a delivery check, including a check after a mechanical base sync.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { cliPath } from "../proc.ts";
import { errorMessage, processMatches, processStart } from "../state.ts";
import { approvedDelivery } from "./delivery-state.ts";
import { deriveThread } from "./derive.ts";
import { putPreview, snapshotAttachments } from "./files.ts";
import { git } from "./git.ts";
import { holdEvents } from "./hold.ts";
import { hostCheckGate, hostCheckKey, hostCheckStarted, withHostCheckLock } from "./host-check.ts";
import { sanitize } from "./protocol.ts";
import {
  appendEvents,
  readConfig,
  readEvents,
  validVerify,
  type Event,
  type NewEvent,
  type VerifyConfig,
} from "./store.ts";
import { recordLookup } from "./thread.ts";
import { runVerifyCommand, verifyKey } from "./verify.ts";

const WATCH_MS = 1000;

function permitted(dir: string, project: string, events: Event[], request: Event) {
  const configured = readConfig(dir, project).verify;
  const consent = events.findLast((e) => e.kind === "verify.changed");
  const signed = consent?.verify as VerifyConfig | undefined;
  if (
    request.origin !== "agent" ||
    !configured?.preview ||
    !validVerify(configured) ||
    !signed?.preview ||
    !validVerify(signed) ||
    consent?.origin !== "human" ||
    consent.assurance !== "tty" ||
    consent.seq !== request.setting ||
    verifyKey(configured) !== verifyKey(signed) ||
    configured.timeoutSec !== signed.timeoutSec
  )
    return "作業途中の撮影が無効か、依頼後に設定が変わりました";
  const thread = request.thread!;
  const lookup = recordLookup(dir);
  const view = deriveThread(events, thread, lookup);
  if (view.tainted || view.directTainted) return "外部資料を参照した案件は途中撮影できません";
  const record = view.casmId && lookup(view.casmId);
  if (
    !record ||
    view.casmId !== request.casmId ||
    record.mode !== "worktree" ||
    record.agent === "claude-cloud" ||
    !record.worktree ||
    record.worktree.removed ||
    record.worktree.error ||
    record.worktree.head !== request.commit ||
    !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(String(request.commit)) ||
    view.turns !== request.turn ||
    view.state !== "blocked" ||
    view.waitFor !== "hub" ||
    approvedDelivery(events, thread)
  )
    return "対象が変わったか、撮影待ちの作業ブランチを確認できません";
  return { verify: configured, tree: record.worktree };
}

// The result would be discarded once the request stops being permitted (an external-read
// mark, a settings change, a moved head), so stop the command instead of letting it run on.
function watch(dir: string, project: string, request: Event) {
  const controller = new AbortController();
  const timer = setInterval(() => {
    let reason: string | undefined;
    try {
      const latest = readEvents(dir, project);
      if (!pending(latest).some((e) => e.seq === request.seq)) reason = "途中検査が取り消されました";
      else {
        const target = permitted(dir, project, latest, request);
        if (typeof target === "string") reason = target;
      }
    } catch {
      // A failed read is retried on the next tick; the final check still guards the result.
    }
    if (reason === undefined) return;
    clearInterval(timer);
    controller.abort(reason);
  }, WATCH_MS);
  timer.unref();
  return { signal: controller.signal, close: () => clearInterval(timer) };
}

function result(request: Event, reason: string, ok = false): NewEvent {
  return {
    kind: "preview.finished",
    origin: "hub",
    thread: request.thread!,
    request: request.seq,
    commit: request.commit,
    ok,
    reason: sanitize(reason, true).slice(-4000),
  };
}

function pending(events: Event[]) {
  const done = new Set(events.filter((e) => e.kind === "preview.finished").map((e) => e.request));
  return events.filter((e) => e.kind === "preview.requested" && !done.has(e.seq));
}

// Record once per request why it still waits for the host check slot.
function waiting(events: Event[], request: Event, reason: string): NewEvent[] {
  if (events.some((e) => e.kind === "preview.waiting" && e.request === request.seq)) return [];
  return [
    { kind: "preview.waiting", origin: "hub", thread: request.thread!, request: request.seq, reason },
  ];
}

// The hub calls this after starting delivery checks. Previews share the host check slot with
// delivery checks (host-check.ts), and leave the slow command to a detached child.
export function startPreviews(
  dir: string,
  env: NodeJS.ProcessEnv,
  project: string,
  snapshot = readEvents(dir, project),
) {
  const requests = pending(snapshot);
  if (!requests.length) return;
  withHostCheckLock(dir, () => {
    for (const request of requests) {
      const thread = request.thread!;
      appendEvents(dir, project, (events) => {
        if (!pending(events).some((e) => e.seq === request.seq)) return [];
        const runs = events.filter((e) => e.thread === thread && e.kind === "preview.started");
        const running = runs.find((e) => e.request === request.seq);
        if (running)
          return processMatches(running.pid as number, running.pidStart as string)
            ? [] : [result(request, "途中検査が中断されました")];
        // The ledger is written just before the session record is saved.
        if (recordLookup(dir)(String(request.casmId))?.status === "running") return [];
        const target = permitted(dir, project, events, request);
        if (typeof target === "string") return [result(request, target)];
        const key = verifyKey(target.verify);
        if (runs.some((e) => e.commit === request.commit && e.commandKey === key))
          return [result(request, "同じコミットと検査設定で実行済みです")];
        if (runs.length >= 3) return [result(request, "途中検査は案件ごとに3回までです")];
        const hold = holdEvents(events, thread, "作業途中の撮影を依頼したため、納品前に画面を確認", {
          origin: "agent", from: thread, casmId: String(request.casmId), turn: Number(request.turn),
        }).filter((e) => e.kind === "delivery.hold");
        const last = runs.at(-1);
        if (last && Date.now() - Date.parse(last.at) < 60_000) return hold;
        const slot = hostCheckKey(dir, project, thread, "preview");
        const wait = events.find((e) => e.kind === "preview.waiting" && e.request === request.seq);
        const busy = hostCheckGate(dir, slot, "preview", Date.now(), {
          ...(wait && { since: Date.parse(wait.at) }),
        });
        if (busy !== null) return [...hold, ...waiting(events, request, busy)];
        const args = [cliPath, "__verify", dir, project, thread, "preview", String(request.seq)];
        const child = spawn(process.execPath, args, {
          shell: false, detached: true, cwd: target.tree.repo, env, stdio: "ignore",
        });
        child.on("error", () => {
          // Missing children are reconciled on the next sweep.
        });
        child.unref();
        hostCheckStarted(slot);
        if (!child.pid) return [...hold, result(request, "途中検査を起動できません")];
        return [...hold, {
          kind: "preview.started", origin: "hub", thread, request: request.seq,
          commit: request.commit, commandKey: key, pid: child.pid, pidStart: processStart(child.pid),
        }];
      });
    }
  });
}

export async function runPreview(
  dir: string,
  project: string,
  thread: string,
  requestSeq: number,
) {
  for (let i = 0; i < 100; i++) {
    const events = readEvents(dir, project);
    const started = events.findLast(
      (e) =>
        e.kind === "preview.started" &&
        e.request === requestSeq &&
        e.thread === thread &&
        e.pid === process.pid &&
        e.origin === "hub",
    );
    if (!started) {
      await delay(50);
      continue;
    }
    const request = pending(events).find((e) => e.seq === started.request && e.thread === thread);
    if (!request) return;
    let checkout: string | undefined;
    let image: Buffer | undefined;
    let reason = "";
    try {
      checkout = mkdtempSync(join(tmpdir(), "casm-preview-"));
      const env = { ...process.env, GIT_NO_REPLACE_OBJECTS: "1" };
      git(process.cwd(), ["clone", "--shared", "--no-checkout", "--", process.cwd(), checkout], env);
      git(checkout, ["checkout", "--detach", String(started.commit)], env);
      const latest = readEvents(dir, project);
      if (!pending(latest).some((e) => e.seq === request.seq)) return;
      const target = permitted(dir, project, latest, request);
      if (typeof target === "string") throw new Error(target);
      if (verifyKey(target.verify) !== started.commandKey ||
          git(target.tree.path, ["rev-parse", "HEAD"], env) !== started.commit ||
          git(checkout, ["rev-parse", "HEAD"], env) !== started.commit)
        throw new Error("検査設定または作業ブランチが変わりました");
      const watcher = watch(dir, project, request);
      const checked = await runVerifyCommand(target.verify, checkout, watcher.signal).finally(
        watcher.close,
      );
      if (git(checkout, ["rev-parse", "HEAD"], env) !== started.commit)
        throw new Error("検査中にコミットが変わりました");
      image = checked.image;
      if (!image)
        reason =
          (checked.reason ?? "終了コード " + checked.exitCode) + "\n" + checked.out.slice(-3500);
    } catch (error) {
      reason = errorMessage(error as Error);
    } finally {
      if (checkout) rmSync(checkout, { recursive: true, force: true });
    }
    appendEvents(dir, project, (latest) => {
      if (!pending(latest).some((e) => e.seq === request.seq)) return [];
      const target = permitted(dir, project, latest, request);
      if (typeof target === "string") return [result(request, target)];
      if (!image) return [result(request, reason)];
      try {
        const file = putPreview(dir, project, started, image);
        const attachments = snapshotAttachments(dir, project, [String(file.path)], "shelf");
        if (attachments[0]?.sha256 !== file.sha256) throw new Error("撮影画像が変わりました");
        return [file, { ...result(request, String(file.path), true), attachments }];
      } catch (error) {
        return [result(request, errorMessage(error as Error))];
      }
    });
    return;
  }
}
