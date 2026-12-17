import type { QueryClient } from "@tanstack/react-query";
import type { ReadingPosition } from "./ChatScroll.tsx";
import { loadOlder, threadQuery } from "./data.ts";
import type { TrailEntry } from "./PostJump.tsx";
import type { Pane } from "./workspace-context.ts";

const key = "casm.reloadReading";
type Reading = {
  project: string;
  tab: Pane;
  positions: [string, ReadingPosition][];
  trail: TrailEntry[];
  mainDetail: boolean;
  detail: boolean;
};

export function saveReading(reading: Reading) {
  try {
    sessionStorage.setItem(key, JSON.stringify(reading));
  } catch {
    // Drafts have priority when tab storage is full.
  }
}

export function restoredReading(project: string): Reading | undefined {
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) ?? "null") as Reading | null;
    if (saved?.project === project && Array.isArray(saved.positions)) return saved;
  } catch {
    // The browser may disable tab storage.
  }
}

export function clearReading() {
  try {
    sessionStorage.removeItem(key);
  } catch {
    // Tab storage is optional.
  }
}

// ChatScroll aligns on mount and follows the end if its saved row is absent.
// Fetch older pages before mounting, stopping as soon as the row is in range.
export async function loadConversation(cache: QueryClient, project: string, id: string) {
  const saved = restoredReading(project);
  const detail = id === "coord" ? saved?.mainDetail : saved?.detail;
  const query = threadQuery(project, id, detail);
  const initial = await cache.ensureQueryData(query);
  const position = saved?.positions.find(([owner]) => owner === id)?.[1];
  if (position?.current || !position?.anchor) return;
  const seq = Number(position.anchor.split("-")[0]);
  let before = initial.olderBefore;
  while (before && seq < before) {
    try {
      await loadOlder(cache, project, id, detail);
    } catch {
      return; // Keep the latest conversation available if history is offline.
    }
    const next = cache.getQueryData(query.queryKey)?.olderBefore;
    if (!next || next >= before) break;
    before = next;
  }
}
