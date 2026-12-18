// A grant pins one version of one file. Never expose the source directory, put
// the bytes on the shared shelf or persist them in a session's launch prompt.
import { inspectReadFile, sensitiveReadPath } from "./read-safety.ts";
import { createHash } from "node:crypto";
import type { ProjectConfig } from "./store.ts";
import { homedir } from "node:os";
import { join } from "node:path";
import { approvedDelivery } from "./delivery-state.ts";
import { shelfPath } from "./files.ts";
import { append, COORD, readConfig, readEvents, type Event, type NewEvent } from "./store.ts";
import type { Proto } from "./protocol.ts";
import { queueIndex } from "./queue-state.ts";

const TTL = 24 * 60 * 60 * 1000;
const retry = "許可枠内の通常ファイルを目的とともに read.request で再申請してください。";
const unconfigured =
  "有効な許可枠がありません。本人がプロジェクトに許可枠を登録した後に申請してください。記憶や状態ディレクトリは対象外です。";
const changed = "許可枠の設定が変わりました。";
const tooMany = "同時に許可できるのは4件までです。";

type Pin = { readPath: string; readRoot: string; digest: string; expiresAt: number };
type Source = { root: string; path: string; id: string; expiresAt: number };

function source(
  config: ProjectConfig,
  name: string,
  now: number,
  explicit = false,
): Source | undefined {
  const [alias, ...tail] = name.split("/");
  if (tail.length && config.allowedReadPaths && Object.hasOwn(config.allowedReadPaths, alias!)) {
    const entry = config.allowedReadPaths[alias!]!;
    if (!entry || !Number.isSafeInteger(entry.expiresAt) || entry.expiresAt <= now) return;
    // Do not put the absolute path in a message or revive grants on re-registration.
    const id =
      ":" +
      createHash("sha256")
        .update(JSON.stringify([entry.id, entry.path]))
        .digest("hex");
    return { root: entry.path, path: tail.join("/"), id, expiresAt: entry.expiresAt };
  }
  const legacy = config.sharedReadRoot;
  if (!legacy || !shelfPath(legacy) || (explicit && alias !== "shared")) return;
  return {
    root: join(homedir(), ".local/state/shared-tmp", legacy),
    path: alias === "shared" ? tail.join("/") : name,
    id: legacy,
    expiresAt: Infinity,
  };
}

function policy(name: string, src: Source | undefined) {
  if (!src) return unconfigured;
  if (!shelfPath(src.path)) return "資料には通常の相対パスが必要です。";
  if (sensitiveReadPath(name)) return "鍵や資格情報に関係するパスは渡せません。";
}

function pin(dir: string, readPath: string, src: Source, now: number): Pin | string {
  const file = inspectReadFile(dir, src.root, src.path);
  if (!file.data) return file.problem;
  return {
    readPath,
    readRoot: src.id,
    digest: file.digest,
    expiresAt: Math.min(now + TTL, src.expiresAt),
  };
}

// Creation requests have no thread id yet. Only the matching creation
// record can bind their pins to a worker. Follow-ups are already addressed.
function active(events: Event[], thread: string, now: number) {
  const grants = new Map<string, Pin & { seq: number }>();
  const { withdrawn, refused } = queueIndex(events);
  const created = events.find((e) => e.kind === "thread.created" && e.thread === thread);
  for (const e of events) {
    if (
      e.origin === "agent" &&
      !withdrawn.has(e.seq) &&
      !refused.has(e.seq) &&
      ((e.kind === "thread.requested" &&
        e.thread === COORD &&
        created?.origin === "hub" &&
        created.requestSeq === e.seq) ||
        (e.kind === "message" && e.thread === thread && e.from === COORD)) &&
      Array.isArray(e.readPins)
    ) {
      for (const item of e.readPins as Pin[]) grants.set(item.readPath, { ...item, seq: e.seq });
    }
    if (e.thread !== thread) continue;
    if (e.kind === "thread.closed" || e.kind === "thread.failed") return [];
    if (typeof e.readPath !== "string") continue;
    if (e.kind === "read.refused" && e.origin === "hub" && grants.get(e.readPath)?.seq === e.about)
      grants.delete(e.readPath);
    if (
      (e.kind !== "message" && e.kind !== "read.revoked") ||
      e.origin !== "agent" ||
      e.from !== COORD
    )
      continue;
    if (e.readAction === "revoke") {
      grants.delete(e.readPath);
      const other = e.readPath.startsWith("shared/") ? e.readPath.slice(7) : "shared/" + e.readPath;
      if (!grants.get(other)?.readRoot.startsWith(":")) grants.delete(other);
    }
    if (
      e.readAction === "grant" &&
      e.readThread === thread &&
      !withdrawn.has(e.seq) &&
      !refused.has(e.seq)
    )
      grants.set(e.readPath, {
        seq: e.seq,
        readPath: e.readPath,
        readRoot: String(e.readRoot),
        digest: String(e.digest),
        expiresAt: Math.min(Number(e.expiresAt), Date.parse(e.at) + TTL),
      });
  }
  return [...grants.values()].filter((e) => now < e.expiresAt);
}

function grantedPaths(config: ProjectConfig, events: Event[], thread: string, now: number) {
  return new Set(
    active(events, thread, now)
      .filter((g) => source(config, g.readPath, now)?.id === g.readRoot)
      .map((g) => g.readPath),
  );
}

export function pinReadPaths(
  dir: string,
  project: string,
  events: Event[],
  event: NewEvent,
  names: string[],
  now = Date.now(),
): Pin[] | string {
  const target =
    event.kind === "thread.requested"
      ? event
      : events.find((e) => e.kind === "thread.created" && e.thread === event.thread);
  if (!target || target.agent === "claude-cloud" || target.mode === "cloud")
    return "ローカルスレッド専用です。";
  const config = readConfig(dir, project);
  const paths =
    event.kind === "thread.requested"
      ? new Set<string>()
      : grantedPaths(config, events, event.thread!, now);
  const pins: Pin[] = [];
  for (const name of names) {
    if (paths.add(name).size > 4) return tooMany;
    const src = source(config, name, now, true);
    const problem = policy(name, src);
    if (problem || !src) return problem ?? unconfigured;
    const item = pin(dir, name, src, now);
    if (typeof item === "string") return item;
    pins.push(item);
  }
  return pins;
}

export function readOperation(
  dir: string,
  project: string,
  self: string,
  proto: Proto,
  events: Event[],
  now = Date.now(),
): NewEvent | string {
  const config = readConfig(dir, project);
  const readPath = String(proto.path);
  const src = source(config, readPath, now);
  const thread = proto.kind === "read.request" ? self : String(proto.thread);
  const created = events.find((e) => e.kind === "thread.created" && e.thread === thread);
  if (
    !created ||
    events.some(
      (e) => e.thread === thread && (e.kind === "thread.closed" || e.kind === "thread.failed"),
    )
  )
    return "読み取り対象のスレッドが終了済みか存在しません";
  const delivering = approvedDelivery(events, thread);
  // An approved delivery cannot consume new mail. Revocation still takes
  // effect immediately in the ledger without enqueuing an undeliverable notice.
  if (delivering && proto.kind !== "read.revoke")
    return "納品中のため読み取り申請や回答を追加できません";
  const message = {
    kind: "message",
    origin: "agent" as const,
    thread,
    from: self,
    readPath,
    tainted: true,
    taintSource: "inherited",
  };
  const deny = (why: string) => ({
    ...message,
    readAction: "deny",
    text: "読み取り拒否 " + readPath + "。" + why + (why === unconfigured ? "" : " " + retry),
  });
  if (proto.kind === "read.request") {
    const problem = policy(readPath, src);
    if (problem || !src)
      return { ...deny(problem ?? unconfigured), ...(!src && { readCode: "unconfigured" }) };
    if (created.mode === "cloud" || created.agent === "claude-cloud")
      return deny("ローカルスレッド専用です。");
    return {
      ...message,
      thread: COORD,
      readAction: "request",
      readRoot: src.id,
      text: "読み取り申請 " + thread + " / " + readPath + "。目的 " + proto.reason,
    };
  }
  if (self !== COORD) return "調整役だけが読み取りを決定できます";
  if (proto.kind === "read.revoke")
    return {
      ...message,
      ...(delivering && { kind: "read.revoked" }),
      readAction: "revoke",
      text: "読み取り許可を取り消しました。" + readPath + "。" + proto.reason + " " + retry,
    };
  const request = events.find(
    (e) =>
      e.seq === proto.request &&
      e.kind === "message" &&
      e.readAction === "request" &&
      e.thread === COORD &&
      e.from === thread &&
      e.readPath === readPath,
  );
  if (
    !request ||
    queueIndex(events).withdrawn.has(request.seq) ||
    events.some(
      (e) =>
        e.seq > request.seq &&
        e.thread === thread &&
        e.readAction === "revoke" &&
        e.readPath === readPath,
    ) ||
    events.some((e) => e.readRequest === proto.request)
  )
    return "未回答の読み取り申請とスレッド・パスを確認してください";
  const decision = { ...message, readRequest: request.seq, reason: proto.reason };
  const reject = (why: string) => ({ ...deny(why), readRequest: request.seq });
  if (proto.kind === "read.deny") return reject(String(proto.reason));
  if (!src || src.id !== request.readRoot) return reject(changed);
  const problem = policy(readPath, src);
  if (problem) return reject(problem);
  if (grantedPaths(config, events, thread, now).add(readPath).size > 4) return reject(tooMany);
  const item = pin(dir, readPath, src, now);
  if (typeof item === "string") return reject(item);
  return {
    ...decision,
    ...item,
    readAction: "grant",
    readThread: thread,
    text:
      "読み取り許可 " +
      readPath +
      "。期限 " +
      new Date(item.expiresAt).toISOString() +
      "。" +
      proto.reason,
  };
}

export type SharedInput = { path: string; data: Buffer } | { problem: string };
export function sharedInput(
  dir: string,
  project: string,
  thread: string,
  now = Date.now(),
): SharedInput[] {
  const grants = active(readEvents(dir, project), thread, now);
  if (!grants.length) return [];
  const config = readConfig(dir, project);
  return grants.map((grant) => {
    const path = String(grant.readPath);
    const src = source(config, path, now);
    const file =
      src && src.id === grant.readRoot && !policy(path, src)
        ? inspectReadFile(dir, src.root, src.path)
        : { problem: changed };
    if (!file.data || file.digest !== grant.digest) {
      const reason = file.problem ?? "許可時から資料が変わりました。";
      append(dir, project, {
        kind: "read.refused",
        origin: "hub",
        thread,
        about: grant.seq,
        readPath: path,
        reason,
      });
      return { problem: "読み取り拒否 " + path + "。" + reason + " " + retry };
    }
    return { path, data: file.data };
  });
}
