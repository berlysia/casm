import { isOpen, isPersonMessage, visible } from "./derive.ts";
import { unhandledRequests } from "./diagnostics.ts";
import { appendEvents, COORD, policyOf, requireActiveProject } from "./store.ts";
import type { AutonomyPolicy, Event, NewEvent } from "./store.ts";
import type { Card } from "./types.ts";

export function individualGate(policy: AutonomyPolicy, agent: string, request: Event) {
  const cloud =
    agent === "claude-cloud" && (request.tainted === true || request.externalContext === true);
  const reason =
    policy.spawnPolicy === "manual"
      ? "起票方針が手動です"
      : cloud
        ? "外部を参照した依頼を cloud に送信します"
        : policy.spawnPolicy === "gate-tainted" && request.tainted === true
          ? "外部の資料を含む依頼です"
          : null;
  return { cloud, reason };
}

function displayedLimit(ask: Event): number {
  if (typeof ask.spawnLimit === "number") return ask.spawnLimit;
  // Earlier batch cards stored the allowance only in the hub's final line.
  const match = /\n「立てる」と答えると、あと (\d+) 件まで自動で起票します。$/.exec(
    String(ask.question),
  );
  return match ? Number(match[1]) : 0;
}

// A policy edit cannot reopen an exhausted run or change the allowance the person
// approved. A person message starts a fresh run under the current policy.
export function spawnLimitReached(events: Event[], configured: number): boolean {
  let remaining = configured;
  const allowances = new Map<string, number>();
  for (const e of events) {
    if (isPersonMessage(e)) {
      remaining = configured;
    } else if (e.kind === "ask" && e.origin === "hub" && Array.isArray(e.spawnRequests)) {
      remaining = 0;
      allowances.set(`c-${e.seq}`, displayedLimit(e));
    } else if (e.kind === "card.answered" && e.origin === "human" && e.option === 1) {
      remaining = allowances.get(String(e.card)) ?? remaining;
    } else if (
      e.kind === "thread.created" &&
      e.requestSeq !== undefined &&
      e.spawnApproval === undefined
    ) {
      remaining--;
    }
  }
  return remaining <= 0;
}

type Candidate = { request: Event; agent: string };

export function limitQuestion(batch: Candidate[], limit: number): NewEvent {
  const titles = batch.map(
    ({ request, agent }) => `・「${String(request.title).replace(/\s+/g, " ").trim()}」（${agent}）`,
  );
  return {
    kind: "ask",
    origin: "hub",
    thread: COORD,
    about: batch[0]!.request.seq,
    spawnLimit: limit,
    spawnRequests: batch.map(({ request }) => request.seq),
    question: [
      `連続自律起票の上限に達しました。次の ${batch.length} 件のスレッドを立てますか？`,
      ...titles,
      `「立てる」と答えると、あと ${limit} 件まで自動で起票します。`,
    ].join("\n"),
    options: [
      { label: "立てる", consequence: "表示した依頼をすべて進め、連続件数を 0 に戻す" },
      { label: "立てない", consequence: "表示した依頼をすべて断り、連続件数は変えない" },
    ],
    recommended: null,
    irreversible: false,
    tainted: false,
  };
}

// Slot allocation rechecks one job at a time. Include its already routed peers as well.
// If more requests arrived, replace the open card under the answer lock: a stale click
// must never approve a title the person hasn't seen.
export function askAtLimit(dir: string, project: string) {
  appendEvents(dir, project, (history) => {
    const config = requireActiveProject(dir, project);
    const policy = policyOf(config);
    if (!spawnLimitReached(history, policy.autonomousSpawnLimit)) return [];
    const events = visible(history);
    const routes = new Map<number, string>();
    for (const e of events)
      if (e.kind === "thread.routed" && typeof e.about === "number")
        routes.set(e.about, String(e.agent));
    const batch: Candidate[] = [];
    let previous: Card | undefined;
    let added = false;
    for (const { request, card } of unhandledRequests(events)) {
      if (card && (!card.spawnRequests || !isOpen(card))) continue;
      const agent = request.agent === "auto" ? routes.get(request.seq) : String(request.agent);
      if (!agent || !config.agents.some((allowed) => allowed === agent)) continue;
      if (individualGate(policy, agent, request).reason) continue;
      if (card) previous = card;
      else added = true;
      batch.push({ request, agent });
    }
    if (!added) return [];
    return [
      {
        ...limitQuestion(batch, policy.autonomousSpawnLimit),
        ...(previous && { replaces: previous.card }),
      },
    ];
  });
}
