import type { HubSlots as Slots } from "./web/types.ts";
import { hashPrompt, listRecords, processMatches } from "../state.ts";
import { isPersonMessage } from "./derive.ts";
import { COORD, readEvents } from "./store.ts";
import { MAX_ATTACHMENTS, type Event } from "./types.ts";

export type Limits = { maxConcurrent: number; maxHuman?: number; maxCoordinators?: number };
export type Slot = "work" | "human" | "coordinator";
export type Priority = "coordinator" | "answer" | "message" | "work";

export function limits(options: Limits) {
  return {
    maxConcurrent: options.maxConcurrent,
    maxHuman: options.maxHuman ?? 1,
    maxCoordinators: options.maxCoordinators ?? 3,
  };
}

export function selectSlot(slots: Slots, priority: Priority): Slot | null {
  const free = (slot: Slot) => {
    const { active, limit } = slots[slot];
    return limit === null || active < limit;
  };
  if (priority === "coordinator") return free("coordinator") ? "coordinator" : null;
  if (priority !== "work" && free("human")) return "human";
  // If the reserve shrank during a restart, charge its excess to the work pool.
  const excess = Math.max(0, slots.human.active - (slots.human.limit ?? Infinity));
  return slots.work.active + excess < (slots.work.limit ?? Infinity) ? "work" : null;
}

export function activeSlots(dir: string, options: Partial<Limits>) {
  const slots: Slots = {
    work: { active: 0, limit: options.maxConcurrent ?? null },
    human: { active: 0, limit: options.maxHuman ?? null },
    coordinator: { active: 0, limit: options.maxCoordinators ?? null },
  };
  const coordinators = new Set<string>();
  const ledgers = new Map<string, Event[]>();
  const workers = listRecords(dir).flatMap((record) => {
    if (
      !record.project ||
      record.status !== "running" ||
      !processMatches(record.pid, record.processStart)
    )
      return [];
    const { name: project, thread, role } = record.project;
    if (role === "coordinator") {
      slots.coordinator.active++;
      coordinators.add(project);
      return [];
    }
    // The reservation precedes launch, even if the Hub dies before writing delivered.
    // In-turn steering has no prompt and never changes the slot assigned at launch.
    let slot: "work" | "human" = "work";
    if (record.turns.length) {
      if (!ledgers.has(project)) {
        try {
          ledgers.set(project, readEvents(dir, project));
        } catch {
          // A removed or unreadable project must not stop other projects.
          // Without a verifiable reservation, charge this process to work.
          ledgers.set(project, []);
        }
      }
      const claim = ledgers
        .get(project)!
        .findLast(
          (e) =>
            e.kind === "queue.claimed" &&
            e.casmId === record.casmId &&
            e.turn === record.turns.length + 1 &&
            !e.hook,
        );
      if (claim?.slot === "human" && claim.promptSha256 === hashPrompt(record.prompt))
        slot = "human";
    }
    slots[slot].active++;
    return [{ project, thread, agent: record.agent, casmId: record.casmId, slot }];
  });
  return { slots, workers, coordinators };
}

export function priorityOf(thread: string, pending: Event[]): Priority {
  if (thread === COORD) return "coordinator";
  if (pending.some((e) => e.kind === "card.answered")) return "answer";
  return pending.some(isPersonMessage) ? "message" : "work";
}

// Classify only the batch that can actually fit in this turn.
export function deliveryBatch(events: Event[]): Event[] {
  if (events.reduce((n, e) => n + (e.attachments?.length ?? 0), 0) <= MAX_ATTACHMENTS)
    return events;
  const ordered = events.toSorted(
    (a, b) => Number(b.interrupt === true) - Number(a.interrupt === true),
  );
  let count = 0;
  const stop = ordered.findIndex((e) => {
    count += e.attachments?.length ?? 0;
    return count > MAX_ATTACHMENTS;
  });
  return ordered.slice(0, stop);
}

type Candidate = { project: string; priority: Priority; at: string; interrupt?: boolean };
export function schedule<T extends Candidate>(
  jobs: T[],
  last: Map<Priority, string>,
  now = Date.now(),
): T[] {
  // After five minutes use FIFO across worker classes. Promotion never grants a human slot.
  const rank = (job: T) =>
    job.priority === "coordinator"
      ? 0
      : Date.parse(job.at) <= now - 300_000
        ? 1
        : job.priority === "answer"
          ? 2
          : job.priority === "message"
            ? 3
            : 4;
  const result: T[] = [];
  for (const level of [0, 1, 2, 3, 4]) {
    const group = jobs.filter((job) => rank(job) === level);
    if (!group.length) continue;
    if (level === 1) {
      result.push(...group.toSorted((a, b) => Date.parse(a.at) - Date.parse(b.at)));
      continue;
    }
    const queues = Map.groupBy(group, (job) => job.project);
    const projects = [...queues.keys()];
    const start = projects.findIndex((p) => p === last.get(group[0]!.priority)) + 1;
    const ordered = [...projects.slice(start), ...projects.slice(0, start)];
    const rounds = ordered.flatMap((project) =>
      queues
        .get(project)!
        .toSorted(
          (a, b) =>
            Number(!!b.interrupt) - Number(!!a.interrupt) || Date.parse(a.at) - Date.parse(b.at),
        )
        .map((job, round) => ({ job, round })),
    );
    result.push(...rounds.toSorted((a, b) => a.round - b.round).map(({ job }) => job));
  }
  return result;
}
