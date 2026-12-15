// Notifications for the person (stage 5): read each project's ledger tail, pick the events that
// want the person and the items newly added to the decision queue, and send a short line to each
// channel: the ntfy topic when web.json names one, and every device subscribed to Web Push. The
// body carries only the project, the kind and the thread's title (never a post, a brief or a
// card's options); tapping it opens the window on that thread. The read position is kept in web/notify.json so a restart does
// not send the same event twice, and a failed send does not hold the ledger up.
import { join } from "node:path";
import { acquireKeyedLock, atomicWrite, isMissing, privateRead } from "../../state.ts";
import { hubRuntime } from "../runtime.ts";
import { decisionsOf, visible } from "../derive.ts";
import {
  COORD,
  listProjects,
  policyOf,
  readConfig,
  requireActiveProject,
  readEvents,
} from "../store.ts";
import type { Event } from "../store.ts";
import { allThreads } from "../thread.ts";
import type { Decision } from "../types.ts";
import {
  listSubscriptions,
  pushDiagnostic,
  PushFailure,
  PushForbidden,
  PushGone,
  removeSubscription,
  sendPush,
  vapidKeys,
} from "./push.ts";
import { publicOrigin, webDir } from "./config.ts";
import type { WebConfig } from "./config.ts";

export const RATE_MS = 60 * 1000;
const TITLE_CHARS = 40;
const RETRIES = 3;

// decisions: the decision queue's item ids at seq; absent until the first pass that reads them.
type Position = { seq: number; last: Record<string, number>; decisions?: string[] };
type NotifyState = { ssh?: { since: string; at: number }; projects: Record<string, Position> };
export type Notice = { project: string; thread: string; kind: string; title: string };
export type Sender = (body: string, click: string, tag: string) => Promise<void>;
// A fixed sender, or the senders of this pass (one per subscribed device).
export type Channels = Sender | { senders: () => Sender[] };

const statePath = (dir: string): string => join(webDir(dir), "notify.json");
function readState(dir: string): NotifyState {
  try {
    const value = JSON.parse(privateRead(statePath(dir))) as NotifyState;
    return typeof value?.projects === "object" && value.projects !== null
      ? value
      : { projects: {} };
  } catch (error) {
    if (isMissing(error as NodeJS.ErrnoException)) return { projects: {} };
    throw error;
  }
}
function writeState(dir: string, state: NotifyState): void {
  atomicWrite(statePath(dir), `${JSON.stringify(state)}\n`);
}

const LABELS: Record<string, string> = {
  ssh_locked: "SSH 鍵の解錠を待っています",
  card: "カード",
  no_question: "連絡待ち",
  review_ready: "確認待ち",
  failed: "失敗",
  reply: "調整役の返信",
  delivery: "納品の承認待ち",
  stop: "停止",
};

// Which events after `after` want the person, one notice per thread and kind.
export function pick(project: string, events: Event[], after: number): Notice[] {
  const titles = new Map<string, string>();
  for (const e of events)
    if (e.kind === "thread.created" && typeof e.thread === "string")
      titles.set(e.thread, typeof e.title === "string" ? e.title : e.thread);
  const titleOf = (thread: string): string =>
    thread === COORD ? "調整役" : (titles.get(thread) ?? thread);
  const notices = new Map<string, Notice>();
  const add = (thread: string, kind: string): void => {
    const key = `${thread}\n${kind}`;
    if (!notices.has(key)) notices.set(key, { project, thread, kind, title: titleOf(thread) });
  };
  for (const e of visible(events)) {
    if (e.seq <= after) continue;
    if (e.kind === "ask" && typeof e.thread === "string") add(e.thread, "card");
    else if (
      e.kind === "report" &&
      e.state === "blocked" &&
      !e.card &&
      e.displayState === "no_question" &&
      typeof e.about === "string"
    )
      add(e.about, "no_question");
    else if (
      e.kind === "report" &&
      typeof e.about === "string" &&
      (e.state === "review_ready" || e.state === "failed")
    )
      add(e.about, e.state);
    else if (e.kind === "reply" && e.thread === COORD && e.origin !== "human") add(COORD, "reply");
  }
  return [...notices.values()];
}

// Old cursors used the id alone. Learn the first head without repeating that notice.
function decisionKey(item: Decision): string {
  return item.kind === "delivery" && item.review ? `${item.id}@${item.review.head}` : item.id;
}

// Decision queue items that were not there before. Cards, SSH and the threads that already have
// a notice in this pass are left to the ledger's notices, so one change gives one notice.
export function newDecisions(
  project: string,
  items: Decision[],
  before: readonly string[],
  noticed: ReadonlySet<string>,
): Notice[] {
  const seen = new Set(before);
  const notices: Notice[] = [];
  for (const item of items) {
    if (item.kind === "ask" || item.thread === null) continue;
    if (seen.has(item.id) || seen.has(decisionKey(item))) continue;
    if (item.kind === "stop" && item.stage === "ssh_locked") continue;
    if (noticed.has(item.thread)) continue;
    notices.push({ project, thread: item.thread, kind: item.kind, title: item.title });
  }
  return notices;
}

function decisionItems(dir: string, project: string, events: Event[]): Decision[] {
  const wait = hubRuntime(dir)?.sshWait;
  return decisionsOf(
    events,
    allThreads(dir, project, events),
    policyOf(readConfig(dir, project)),
    wait?.state.locked
      ? { operations: wait.operations[project] ?? [], command: wait.state.command }
      : null,
  ).items;
}

export function noticeBody(notice: Notice): string {
  const title = [...notice.title.replace(/\s+/g, " ").trim()].slice(0, TITLE_CHARS).join("");
  return `${notice.project}: ${LABELS[notice.kind] ?? notice.kind} — ${title}`;
}
export function noticeClick(config: WebConfig, notice: Notice): string {
  const p = encodeURIComponent(notice.project);
  return notice.thread === COORD
    ? `${publicOrigin(config)}/#/p/${p}`
    : `${publicOrigin(config)}/#/p/${p}/t/${encodeURIComponent(notice.thread)}`;
}

export function noticeTag(notice: Notice): string {
  return `${notice.project}/${notice.thread}/${notice.kind}`;
}

export function ntfySender(url: string): Sender {
  return async (body, click) => {
    const response = await fetch(url, {
      method: "POST",
      body,
      headers: { Click: click, "Content-Type": "text/plain; charset=utf-8" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new PushFailure(`ntfy answered ${response.status}`);
  };
}

// One sender per subscribed device. A device that has ended its subscription is forgotten.
export function pushSenders(dir: string): () => Sender[] {
  return () => {
    const subscriptions = listSubscriptions(dir);
    if (subscriptions.length === 0) return [];
    let keys: ReturnType<typeof vapidKeys> | undefined;
    return subscriptions.map((subscription): Sender => {
      let retired = false;
      return async (body, click, tag) => {
        if (retired) return;
        try {
          keys ??= vapidKeys(dir);
          await sendPush(keys, subscription, { title: "casm", body, url: click, tag });
        } catch (error) {
          if (error instanceof PushGone || error instanceof PushForbidden) {
            retired = true;
            removeSubscription(dir, subscription.endpoint);
          }
          throw error;
        }
      };
    });
  };
}

// The channels casm web sends to: ntfy when configured, and Web Push always.
export function defaultChannels(dir: string, config: WebConfig): Channels {
  const ntfy = config.notify.ntfy === null ? null : ntfySender(config.notify.ntfy);
  const push = pushSenders(dir);
  return { senders: () => [...(ntfy ? [ntfy] : []), ...push()] };
}

async function deliver(
  send: Sender,
  body: string,
  click: string,
  tag: string,
  wait: (ms: number) => Promise<void>,
  log: (line: string) => void,
): Promise<void> {
  for (let attempt = 1; attempt <= RETRIES; attempt += 1) {
    try {
      await send(body, click, tag);
      return;
    } catch (error) {
      if (attempt === RETRIES || error instanceof PushGone || error instanceof PushForbidden) {
        log(`casm web notify: could not send ${tag}: ${pushDiagnostic(error)}`);
        return;
      }
      await wait(1000 * 2 ** (attempt - 1));
    }
  }
}

export type NotifyOptions = {
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
};

// One pass over every project. The first time a project is seen, it starts at the current tail.
export async function notifyOnce(
  dir: string,
  config: WebConfig,
  channels: Channels,
  options: NotifyOptions = {},
): Promise<void> {
  const now = options.now ?? Date.now;
  const wait = options.wait ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const log = options.log ?? ((line) => process.stderr.write(`${line}\n`));
  const senders = typeof channels === "function" ? [channels] : channels.senders();
  if (senders.length === 0) {
    // Start at the current tail when a device returns, even across a web restart.
    if (Object.keys(readState(dir).projects).length)
      withNotifyState(dir, (state) => {
        state.projects = {};
        writeState(dir, state);
      });
    return;
  }
  for (const project of listProjects(dir)) {
    let notices: Notice[];
    try {
      notices = takeNotices(dir, project, now());
    } catch (error) {
      log(`casm web notify: ${project}: ${(error as Error).message}`);
      continue;
    }
    for (const notice of notices)
      for (const send of senders)
        await deliver(
          send,
          noticeBody(notice),
          noticeClick(config, notice),
          noticeTag(notice),
          wait,
          log,
        );
  }
}

function withNotifyState<T>(dir: string, change: (state: NotifyState) => T): T {
  const release = acquireKeyedLock(dir, "web-notify");
  try {
    return change(readState(dir));
  } finally {
    release();
  }
}

export function removeNotifyProject(dir: string, name: string): void {
  withNotifyState(dir, (state) => {
    if (Object.hasOwn(state.projects, name)) {
      delete state.projects[name];
      writeState(dir, state);
    }
  });
}

// Claim this batch before network I/O. A delete cannot leave behind a stale cursor.
function takeNotices(dir: string, project: string, now: number): Notice[] {
  const release = acquireKeyedLock(dir, `project:${project}`);
  try {
    requireActiveProject(dir, project);
    const events = readEvents(dir, project);
    const tail = events.at(-1)?.seq ?? 0;
    return withNotifyState(dir, (state) => {
      const position = Object.hasOwn(state.projects, project) ? state.projects[project] : undefined;
      const ssh = hubRuntime(dir)?.sshWait;
      const notices: Notice[] = [];
      if (
        ssh?.state.locked &&
        Object.hasOwn(ssh.operations, project) &&
        state.ssh?.since !== ssh.state.since
      ) {
        const previous = state.ssh?.at ?? -Infinity;
        if (now - previous >= RATE_MS) {
          notices.push({
            project,
            thread: COORD,
            kind: "ssh_locked",
            title: "端末で鍵を解錠してください",
          });
          state.ssh = { since: ssh.state.since, at: now };
        }
      }
      if (!position) {
        state.projects[project] = {
          seq: tail,
          last: {},
          decisions: decisionItems(dir, project, events).map(decisionKey),
        };
        writeState(dir, state);
        return notices;
      }
      if (tail <= position.seq && position.decisions) {
        if (notices.length) writeState(dir, state);
        return notices;
      }
      const picked = pick(project, events, position.seq);
      const items = decisionItems(dir, project, events);
      // A state file from before the decision queue was read starts from the current queue.
      const added = position.decisions
        ? newDecisions(project, items, position.decisions, new Set(picked.map((n) => n.thread)))
        : [];
      // SSH temporarily hides a thread's pending decision. Keep its previous id until
      // the queue can distinguish a continuing wait from a genuinely new decision.
      const ids = items.map(decisionKey);
      for (const item of items) {
        if (item.kind !== "stop" || item.stage !== "ssh_locked" || !item.thread) continue;
        for (const id of position.decisions ?? [])
          if (id === `stop:${item.thread}` || id.split("@")[0] === `delivery:${item.thread}`)
            ids.push(id);
      }
      position.decisions = ids;
      notices.push(
        ...[...picked, ...added].filter((notice) => {
          const key = `${notice.thread}\n${notice.kind}`;
          if (now - (position.last[key] ?? -Infinity) < RATE_MS) return false;
          position.last[key] = now;
          return true;
        }),
      );
      for (const [key, at] of Object.entries(position.last))
        if (now - at >= RATE_MS) delete position.last[key];
      position.seq = tail;
      writeState(dir, state);
      return notices;
    });
  } finally {
    release();
  }
}

// Runs notifyOnce every second until stopped; passes never overlap.
export function startNotify(
  dir: string,
  config: WebConfig,
  channels: Channels = defaultChannels(dir, config),
  options: NotifyOptions & { intervalMs?: number } = {},
): () => void {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const tick = async (): Promise<void> => {
    try {
      await notifyOnce(dir, config, channels, options);
    } catch (error) {
      (options.log ?? ((line) => process.stderr.write(`${line}\n`)))(
        `casm web notify: ${(error as Error).message}`,
      );
    }
    if (!stopped) timer = setTimeout(() => void tick(), options.intervalMs ?? 1000);
  };
  void tick();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
