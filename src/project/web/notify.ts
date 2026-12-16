// Notifications for the person (stage 5): only what waits until the person acts. A card goes out
// at once; an approval, a stop or a failure goes out once it has lasted GRACE_MS, and never for a
// delivery the hub is expected to take on its own. Reports and the coordinator's replies are read
// in the window. Each line goes to the ntfy topic when web.json names one, and to every device
// subscribed to Web Push. The body names what to do, the thread's title and the project (never a
// post, a brief or a card's options); tapping it opens the window on that thread, and a newer
// notice for the same thread replaces the older one. The read position is kept in
// web/notify.json so a restart does not send the same event twice, and a failed send does not
// hold the ledger up.
import { createHash } from "node:crypto";
import { join } from "node:path";
import { acquireKeyedLock, atomicWrite, isMissing, privateRead } from "../../state.ts";
import { hubRuntime } from "../runtime.ts";
import { automaticBlock, decisionsOf, visible } from "../derive.ts";
import { holdUnprepared } from "../decision-ready.ts";
import { pendingInputReason } from "../delivery-state.ts";
import {
  COORD,
  autoAuthorized,
  listProjects,
  policyOf,
  readConfig,
  requireActiveProject,
  readEvents,
} from "../store.ts";
import type { Event } from "../store.ts";
import { allThreads } from "../thread.ts";
import { threadDisplay } from "../thread-state.ts";
import type { Decision, ThreadView } from "../types.ts";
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
// How long an approval, stop or failure must last before it is sent. The hub clears many of
// them on its own within seconds (a stale gate, an input on its way), and those never reach the
// person.
export const GRACE_MS = 2 * 60 * 1000;
const TITLE_CHARS = 40;
const RETRIES = 3;

// A notice held back until it has lasted GRACE_MS. id is the decision queue's key when the
// notice came from the queue; the thread's title is read again when it is sent.
type Held = { kind: string; since: number; id?: string };
// decisions: the decision queue's item ids at seq; absent until the first pass that reads them.
// held: by thread, at most one each.
type Position = {
  seq: number;
  last: Record<string, number>;
  decisions?: string[];
  causes?: Record<string, { hash: string; stop: boolean }>;
  held?: Record<string, Held>;
};
type NotifyState = { ssh?: { since: string; at: number }; projects: Record<string, Position> };
// id: the decision queue's key, for a notice that came from the queue.
export type Notice = { project: string; thread: string; kind: string; title: string; id?: string };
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

// What the person is asked to do, at the head of the body.
const ACTIONS: Record<string, string> = {
  ssh_locked: "端末で SSH 鍵を解錠してください",
  card: "カードに答えてください",
  no_question: "止まった担当に返事をしてください",
  failed: "失敗した案件を確かめてください",
  delivery: "納品を承認してください",
  stop: "止まった案件を確かめてください",
};

// Which events after `after` want the person, one notice per thread and kind: cards, a worker's
// stop without a question, and failures. A finished turn goes to the coordinator first, and its
// approval reaches the person through the decision queue; the coordinator's replies are read in
// the window, and a question for the person comes as a card.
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
  const fresh = visible(events).filter((e) => e.seq > after);
  for (const e of fresh) {
    if (e.kind === "ask" && typeof e.thread === "string") add(e.thread, "card");
    else if (
      e.kind === "report" &&
      e.state === "blocked" &&
      !e.card &&
      e.displayState === "no_question" &&
      typeof e.about === "string"
    )
      add(e.about, "no_question");
    else if (e.kind === "report" && typeof e.about === "string" && e.state === "failed")
      add(e.about, "failed");
  }
  return [...notices.values()];
}

// Old cursors used the id alone. Learn the first head without repeating that notice.
function decisionKey(item: Decision): string {
  return item.kind === "delivery" && item.review
    ? `${item.id}@${item.review.originalHead ?? item.review.head}`
    : item.id;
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
    notices.push({
      project,
      thread: item.thread,
      kind: item.kind,
      title: item.title,
      id: decisionKey(item),
    });
  }
  return notices;
}

function decisionContext(dir: string, project: string, events: Event[], after: number) {
  const wait = hubRuntime(dir)?.sshWait;
  const config = readConfig(dir, project);
  const policy = policyOf(config);
  const views = allThreads(dir, project, events);
  // Nothing waits on the person while the coordinator checks again or the checks before an
  // approval still run: no notice, no seen mark.
  const items = holdUnprepared(
    decisionsOf(
      events,
      views,
      policy,
      wait?.state.locked
        ? { operations: wait.operations[project] ?? [], command: wait.state.command }
        : null,
    ),
    events,
    views,
    config,
  ).items.filter((item) => !(item.kind === "delivery" && item.recheck));
  const authorized = autoAuthorized(config, events);
  const byThread = new Map(views.map((view) => [view.thread, view]));
  // An approval in the queue that the hub is expected to take on its own: automatic delivery is
  // authorized, nothing the person set or must decide keeps the thread out, and only a gate the
  // hub clears itself (a check of the newest commit, an input on its way) stands in between.
  function automatic(thread: string): boolean {
    const view = byThread.get(thread);
    const delivery = view?.delivery;
    if (!view || !delivery || policy.delivery.mode !== "auto" || !authorized) return false;
    if (view.deliveryHold || delivery.reason) return false;
    const block = automaticBlock(view);
    if (block && block !== pendingInputReason) return false;
    return delivery.stage === "review" && view.state === "review_ready";
  }

  // Reports omit the reason. Use the same live thread as the queue, and forget
  // the match on resume. Never persist the reason itself in notify.json.
  const causes = new Map<string, string>();
  for (const view of views) {
    if (view.state !== "failed" && view.state !== "blocked") continue;
    const display = threadDisplay(view);
    if (view.state === "blocked" && display.state !== "no_question") continue;
    const { thread, state, reason, casmId, turns } = view;
    const detail = state === "blocked" ? display.summary : reason;
    const hash = createHash("sha256")
      .update(JSON.stringify([casmId, turns, state, detail]))
      .digest("hex");
    causes.set(thread, hash);
  }
  function causeOf({ thread, kind }: Notice): string | undefined {
    const view = byThread.get(thread);
    if (!view || !causes.has(thread)) return;
    if (kind === "stop") {
      if (!items.some((i) => i.thread === thread && i.kind === "stop" && i.stage === view.state))
        return;
    } else {
      if (kind !== (view.state === "failed" ? "failed" : "no_question")) return;
      // A delayed report can refer to an earlier turn than the current stop.
      if (
        events.some(
          (e) =>
            e.seq > after &&
            e.kind === "report" &&
            e.about === thread &&
            e.state === view.state &&
            ((e.casmId !== undefined && e.casmId !== view.casmId) ||
              (view.turns > 0 && e.turn !== undefined && e.turn !== view.turns) ||
              (typeof e.reason === "string" && e.reason !== view.reason)),
        )
      )
        return;
    }
    return causes.get(thread);
  }
  return { items, automatic, causes, causeOf, byThread };
}

// Whether a held notice still asks something of the person. ids are this pass's queue keys.
function stillHolds(held: Held, view: ThreadView | undefined, ids: readonly string[]): boolean {
  if (held.id !== undefined) return ids.includes(held.id);
  if (held.kind === "failed") return view?.state === "failed";
  if (held.kind === "no_question")
    return view?.state === "blocked" && threadDisplay(view).state === "no_question";
  return false;
}

export function noticeBody(notice: Notice): string {
  const title = [...notice.title.replace(/\s+/g, " ").trim()].slice(0, TITLE_CHARS).join("");
  const action = ACTIONS[notice.kind] ?? notice.kind;
  return `${title ? `${action} — ${title}` : action}（${notice.project}）`;
}
export function noticeClick(config: WebConfig, notice: Notice): string {
  const p = encodeURIComponent(notice.project);
  return notice.thread === COORD
    ? `${publicOrigin(config)}/#/p/${p}`
    : `${publicOrigin(config)}/#/p/${p}/t/${encodeURIComponent(notice.thread)}`;
}

// One tag per thread, so a device replaces the thread's earlier notice instead of adding a row.
// The SSH wait is not about a thread and keeps its own.
export function noticeTag(notice: Notice): string {
  return notice.kind === "ssh_locked"
    ? `${notice.project}/ssh`
    : `${notice.project}/${notice.thread}`;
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
            title: "",
          });
          state.ssh = { since: ssh.state.since, at: now };
        }
      }
      if (!position) {
        state.projects[project] = {
          seq: tail,
          last: {},
          decisions: decisionContext(dir, project, events, tail).items.map(decisionKey),
        };
        writeState(dir, state);
        return notices;
      }
      // With no ledger movement, read the threads again only when a held notice is due.
      const due = Object.values(position.held ?? {}).some((h) => now - h.since >= GRACE_MS);
      if (tail <= position.seq && position.decisions && !due) {
        if (notices.length) writeState(dir, state);
        return notices;
      }
      const { items, automatic, causes, causeOf, byThread } = decisionContext(
        dir,
        project,
        events,
        position.seq,
      );
      const picked = pick(project, events, position.seq);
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
      // An in-progress base update temporarily removes the approval from the queue.
      for (const id of position.decisions ?? []) {
        const [key] = id.split("@");
        if (!key?.startsWith("delivery:") || ids.includes(id)) continue;
        const delivery = byThread.get(key.slice("delivery:".length))?.delivery;
        if (
          delivery?.stage === "updating" ||
          (delivery?.stage === "review" && delivery.syncedHeads && !delivery.reason)
        )
          ids.push(id);
      }
      position.decisions = ids;
      position.causes ??= {};
      const sent = position.causes;
      for (const [thread, previous] of Object.entries(sent))
        if (causes.get(thread) !== previous.hash) delete sent[thread];
      const fresh = [...picked, ...added].filter((notice) => {
        const key = `${notice.thread}\n${notice.kind}`;
        if (now - (position.last[key] ?? -Infinity) < RATE_MS) return false;
        const hash = causeOf(notice);
        if (hash) {
          const stop = notice.kind === "stop";
          const previous = sent[notice.thread];
          if (previous && previous.stop !== stop) return false;
          sent[notice.thread] = { hash, stop };
        }
        position.last[key] = now;
        return true;
      });
      // A card goes out at once. Anything else waits GRACE_MS and goes out only if it still asks
      // something of the person then; a newer notice for the thread takes the older one's place.
      const held = (position.held ??= {});
      for (const notice of fresh) {
        if (notice.kind === "card") {
          notices.push(notice);
          continue;
        }
        const before = held[notice.thread];
        held[notice.thread] = {
          kind: notice.kind,
          since: before?.kind === notice.kind ? before.since : now,
          ...(notice.id !== undefined && { id: notice.id }),
        };
      }
      for (const [thread, entry] of Object.entries(held)) {
        const view = byThread.get(thread);
        if (!stillHolds(entry, view, ids)) delete held[thread];
        // The hub is expected to take this one; count from when that stops being so.
        else if (entry.kind === "delivery" && automatic(thread)) entry.since = now;
        else if (now - entry.since >= GRACE_MS) {
          notices.push({ project, thread, kind: entry.kind, title: view?.title ?? thread });
          delete held[thread];
        }
      }
      if (!Object.keys(held).length) delete position.held;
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
