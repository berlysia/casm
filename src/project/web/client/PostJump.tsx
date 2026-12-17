import { useQueryClient } from "@tanstack/react-query";
import { Undo2, X } from "lucide-react";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import type { PostPlace } from "../types.ts";
import { readingPosition, rememberRow, type ReadingPosition } from "./ChatScroll.tsx";
import { api, errorText, HttpError, loadOlder, threadQuery } from "./data.ts";
import { projectBase } from "./model/routes.ts";
import { shownIn } from "./model/timeline.ts";
import type { useStatus } from "./Shell.tsx";
import type { Pane, Section } from "./workspace-context.ts";

// The workspace renders the Shell that shows messages, so a caller inside it hands over the way to
// say one; the context is not there for this hook itself.
type Say = ReturnType<typeof useStatus>;
// The post a link was pressed in.
export type JumpSource = { conversation: string; seq: number };
// What the window showed before a link moved it, so one press brings all of it back.
export type TrailEntry = {
  source: JumpSource;
  tab: Pane;
  thread?: string;
  section: Section;
  expanded: boolean;
  positions: [string, ReadingPosition][];
};
export type View = Omit<TrailEntry, "source" | "positions">;
// How many links back a reader can go; the oldest place is dropped first.
const TRAIL_LIMIT = 20;

const paneOf = (owner: string) => (owner === "coord" ? ".pane-main" : ".pane-sub");
const frameOf = (owner: string) =>
  document.querySelector<HTMLElement>(`${paneOf(owner)} .conversation-scroll`);
const rowOf = (owner: string, seq: number) =>
  document.querySelector<HTMLElement>(`${paneOf(owner)} [data-seq="${seq}"]`);

function flash(row: HTMLElement) {
  row.classList.add("quote-highlight");
  setTimeout(() => row.classList.remove("quote-highlight"), 1600);
}

// Follows a link to a post in any conversation of the project, and the way back.
export function usePostJump({
  project,
  positions,
  initialTrail,
  view,
  switching,
  requestedThread,
  detailOf,
  setTab,
  setSection,
  openThread,
  restoreView,
}: {
  project: string;
  positions: Map<string, ReadingPosition>;
  initialTrail: TrailEntry[] | undefined;
  view: View;
  switching: boolean;
  requestedThread: string | undefined;
  detailOf: (owner: string) => boolean;
  setTab: (tab: Pane) => void;
  setSection: (section: Section) => void;
  openThread: (id: string, section?: Section) => Promise<void>;
  restoreView: (view: View) => Promise<void>;
}) {
  const cache = useQueryClient();
  const [trail, setTrail] = useState<TrailEntry[]>(() => initialTrail ?? []);
  // A jump waits for the network, and the window can change meanwhile.
  const now = useRef({ view, switching, detailOf, setTab, setSection, openThread, restoreView });
  useLayoutEffect(() => {
    now.current = { view, switching, detailOf, setTab, setSection, openThread, restoreView };
  });
  // The last press wins.
  const turn = useRef(0);
  // Where to go once the conversation is on the screen; its Chat takes it (arrive).
  const arrival = useRef<{ owner: string; seq: number; back?: true } | null>(null);
  useLayoutEffect(() => {
    const owner = arrival.current?.owner;
    if (owner && owner !== "coord" && owner !== requestedThread) arrival.current = null;
  }, [requestedThread]);

  async function loadThrough(owner: string, seq: number) {
    const detail = now.current.detailOf(owner);
    const query = threadQuery(project, owner, detail);
    let before = (await cache.ensureQueryData(query)).olderBefore;
    while (before && seq < before) {
      await loadOlder(cache, project, owner, detail);
      const next = cache.getQueryData(query.queryKey)?.olderBefore;
      if (next === before) break;
      before = next;
    }
  }

  // Brings a post of a conversation on the screen into view and lights it up, reading older pages
  // first when it is not loaded yet.
  async function revealPost(
    owner: string,
    seq: number,
    { older, what, say }: { older: boolean; what: string; say: Say },
  ) {
    if (older) {
      try {
        await loadThrough(owner, seq);
      } catch (error) {
        say(`${what}を読み込めませんでした　` + errorText(error), "error");
        return false;
      }
    }
    flushSync(() => {
      now.current.setTab(owner === "coord" ? "coord" : "thread");
      if (owner !== "coord") now.current.setSection("chat");
    });
    positions.get(owner)?.reveal?.(seq);
    let row = rowOf(owner, seq);
    // The pages just read reach the screen a moment after the cache has them.
    for (let wait = 0; older && !row && wait < 25; wait++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      row = rowOf(owner, seq);
    }
    if (!row) {
      say(`${what} #${seq} はこの会話に見つかりませんでした`, "error");
      return false;
    }
    // A folded handoff note is what the link points at, so it arrives open.
    const note = row.querySelector<HTMLDetailsElement>("details.handoff-note");
    if (note) note.open = true;
    row.focus({ preventScroll: true });
    row.scrollIntoView({ block: "center" });
    // Stop following the newest post and keep this row in place. The scroll frame ignores its
    // own scroll events while it restores a pane that was just shown, and would otherwise
    // bring the conversation back to the end on the next frame.
    const frame = row.closest<HTMLElement>(".chat-scroll");
    if (frame) {
      const reading = readingPosition(positions, owner);
      reading.current = false;
      rememberRow(frame, reading);
    }
    flash(row);
    return true;
  }

  // The place to come back to. Both the conversation the link is in and the one it leads to can
  // move, and both can be on the screen.
  function placeNow(source: JumpSource, to: string): TrailEntry {
    const shown = now.current.view;
    const owners = [...new Set([source.conversation, to])].filter(
      (id) => id === "coord" || id === shown.thread,
    );
    return {
      ...shown,
      source,
      positions: owners.map((id): [string, ReadingPosition] => {
        const reading: ReadingPosition = { ...readingPosition(positions, id) };
        delete reading.reveal;
        delete reading.restored;
        const frame = id === "coord" || shown.section === "chat" ? frameOf(id) : null;
        if (frame?.clientHeight) {
          // Even at the end, name the row: new posts can arrive before the reader returns.
          reading.current = false;
          rememberRow(frame, reading);
        }
        return [id, reading];
      }),
    };
  }
  const push = (entry: TrailEntry) =>
    setTrail((current) => [...current, entry].slice(-TRAIL_LIMIT));

  async function findPost(seq: number, source: JumpSource, say: Say): Promise<string | null> {
    if (rowOf(source.conversation, seq)) return source.conversation;
    let place: PostPlace;
    try {
      place = await api<PostPlace>(`${projectBase(project)}/posts/${seq}`);
    } catch (error) {
      say(
        error instanceof HttpError && error.status === 404
          ? `投稿 #${seq} は見つかりませんでした`
          : `投稿 #${seq} の場所を確かめられませんでした　${errorText(error)}`,
        "error",
      );
      return null;
    }
    const owner = place.threads.includes(source.conversation)
      ? source.conversation
      : place.threads[0];
    const shown = shownIn(place.kind);
    if (!owner || shown === "nowhere") {
      say(`#${seq} は会話に表示しない内部の記録です`, "error");
      return null;
    }
    if ((place.detail || shown === "detail") && !now.current.detailOf(owner)) {
      say(
        `#${seq} は詳細ログだけに出る記録です。${owner === "coord" ? "調整役" : "スレッド"}の「詳細ログを表示」を入れてから、もう一度押してください`,
        "error",
      );
      return null;
    }
    return owner;
  }

  // `known`: the caller already knows which conversation on the screen holds the post.
  async function jumpPost(
    seq: number,
    source: JumpSource,
    say: Say,
    known?: { owner: string; older: boolean; what: string },
  ) {
    const run = ++turn.current;
    arrival.current = null;
    const owner = known?.owner ?? (await findPost(seq, source, say));
    if (!owner || run !== turn.current) return;
    const entry = placeNow(source, owner);
    const { view: shown, switching: busy } = now.current;
    if (owner === "coord" || (owner === shown.thread && !busy)) {
      const older = known?.older ?? !rowOf(owner, seq);
      if (await revealPost(owner, seq, { older, what: known?.what ?? "投稿", say })) push(entry);
      return;
    }
    push(entry);
    arrival.current = { owner, seq };
    await now.current.openThread(owner, "chat");
  }

  async function back() {
    const entry = trail.at(-1);
    if (!entry) return;
    const run = ++turn.current;
    arrival.current = null;
    for (const [owner, reading] of entry.positions) {
      const anchor = /\d+/.exec(reading.anchor ?? "")?.[0];
      // The row can have left the cache while another thread was open. Offline, go back anyway.
      if (anchor) await loadThrough(owner, Number(anchor)).catch(() => {});
    }
    if (run !== turn.current) return;
    for (const [owner, reading] of entry.positions) {
      const position = readingPosition(positions, owner);
      delete position.anchor;
      Object.assign(position, reading);
    }
    const { conversation: owner, seq } = entry.source;
    arrival.current = { owner, seq, back: true };
    flushSync(() => setTrail((current) => current.filter((other) => other !== entry)));
    await now.current.restoreView(entry);
  }

  // On a narrow screen the conversation can still be behind another tab.
  const rowsReady = (owner: string) => !!frameOf(owner)?.clientHeight;
  // Each Chat calls this after it renders.
  function arrive(owner: string, say: Say) {
    const target = arrival.current;
    if (target?.owner !== owner || !rowsReady(owner)) return;
    arrival.current = null;
    if (!target.back) {
      void revealPost(owner, target.seq, { older: true, what: "投稿", say });
      return;
    }
    // After the frame in which a pane that was hidden gets its place back (ChatScroll).
    requestAnimationFrame(() => {
      const row = rowOf(owner, target.seq);
      row?.focus({ preventScroll: true });
      if (row) flash(row);
      // At the end again, the conversation follows new posts as before; the frame decides that.
      frameOf(owner)?.dispatchEvent(new Event("scroll"));
    });
  }

  const last = trail.at(-1);
  const backButton: ReactNode = last && (
    <div className="chat-back" role="group" aria-label="リンクで移動する前の位置">
      <button
        type="button"
        className="btn-sm chat-back-go"
        title={trail.length > 1 ? `あと ${trail.length} 回戻れます` : undefined}
        onClick={() => void back()}
      >
        <Undo2 className="size-4" aria-hidden="true" />
        元の位置へ戻る
        {trail.length > 1 && (
          <span className="chat-back-count" aria-hidden="true">
            {trail.length}
          </span>
        )}
      </button>
      <button
        type="button"
        className="btn-sm chat-back-clear"
        aria-label="戻る先を消す"
        title="戻る先を消す"
        onClick={() => setTrail([])}
      >
        <X className="size-4" aria-hidden="true" />
      </button>
    </div>
  );
  return {
    trail,
    backButton,
    jumpPost,
    revealPost,
    arrive,
    // For links that move by their own means (a card, a thread): remember the place they leave.
    leave: (source: JumpSource, to: string) => {
      turn.current++;
      arrival.current = null;
      push(placeNow(source, to));
    },
  };
}
