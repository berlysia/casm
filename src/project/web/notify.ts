// Notifications for the person (stage 5, ntfy only): read each project's ledger tail, pick the
// events that want the person, and POST a short line to the ntfy topic. The body carries only the
// project, the kind and the thread's title (never a post, a brief or a card's options); tapping it
// opens the window on that thread. The read position is kept in web/notify.json so a restart does
// not send the same event twice, and a failed send does not hold the ledger up.
import { join } from "node:path";
import { acquireKeyedLock, atomicWrite, isMissing, privateRead } from "../../state.ts";
import { hubRuntime } from "../runtime.ts";
import { visible } from "../derive.ts";
import { COORD, listProjects, requireActiveProject, readEvents } from "../store.ts";
import type { Event } from "../store.ts";
import { publicOrigin, webDir } from "./config.ts";
import type { WebConfig } from "./config.ts";

export const RATE_MS = 60 * 1000;
const TITLE_CHARS = 40;
const RETRIES = 3;

type Position = { seq: number; last: Record<string, number> };
type NotifyState = { ssh?: { since: string; at: number }; projects: Record<string, Position> };
export type Notice = { project: string; thread: string; kind: string; title: string };
export type Sender = (body: string, click: string) => Promise<void>;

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

export function ntfySender(url: string): Sender {
  return async (body, click) => {
    const response = await fetch(url, {
      method: "POST",
      body,
      headers: { Click: click, "Content-Type": "text/plain; charset=utf-8" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`ntfy answered ${response.status}`);
  };
}

async function deliver(
  send: Sender,
  body: string,
  click: string,
  wait: (ms: number) => Promise<void>,
): Promise<boolean> {
  for (let attempt = 1; attempt <= RETRIES; attempt += 1) {
    try {
      await send(body, click);
      return true;
    } catch {
      if (attempt < RETRIES) await wait(1000 * 2 ** (attempt - 1));
    }
  }
  return false;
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
  send: Sender,
  options: NotifyOptions = {},
): Promise<void> {
  const now = options.now ?? Date.now;
  const wait = options.wait ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const log = options.log ?? ((line) => process.stderr.write(`${line}\n`));
  for (const project of listProjects(dir)) {
    let notices: Notice[];
    try {
      notices = takeNotices(dir, project, now());
    } catch (error) {
      log(`casm web notify: ${project}: ${(error as Error).message}`);
      continue;
    }
    for (const notice of notices)
      if (!(await deliver(send, noticeBody(notice), noticeClick(config, notice), wait)))
        log(`casm web notify: could not send ${notice.kind} for ${project}/${notice.thread}`);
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
        state.projects[project] = { seq: tail, last: {} };
        writeState(dir, state);
        return notices;
      }
      if (tail <= position.seq) {
        if (notices.length) writeState(dir, state);
        return notices;
      }
      notices.push(
        ...pick(project, events, position.seq).filter((notice) => {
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
  send: Sender = ntfySender(config.notify.ntfy ?? ""),
  options: NotifyOptions & { intervalMs?: number } = {},
): () => void {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const tick = async (): Promise<void> => {
    try {
      await notifyOnce(dir, config, send, options);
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
