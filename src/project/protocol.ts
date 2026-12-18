// casm project: "@casm {json}" lines a worker writes in its reply. The supervisor reads them; the
// worker never touches the ledger. Rejections keep only a reason and a size, never the raw text.

import { MAX_ATTACHMENTS } from "./types.ts";
import { shelfPath, validShelfPath } from "./files.ts";
import { matcher, payloadOf, type Matching } from "./control.ts";

export { PREFIX } from "./control.ts";
export const LINE_LIMIT = 20;
export const BYTE_LIMIT = 256 * 1024;
export type Role = "thread" | "coordinator";
export type Proto = { kind: string; [key: string]: unknown };
export type Rejection = { action?: string; reason: string; bytes: number };
export type Budget = { lines: number; bytes: number };

// Every line terminator a terminal or a model may render as a break, so none can start a line
// that looks like the hub's own markers inside another line.
const TERMINATORS = /\r\n|\r|\n|\u0085|\u2028|\u2029/;
export function splitLines(text: string): string[] {
  return text.split(TERMINATORS);
}
// C0 (except \n where allowed), DEL, C1, bidi controls, zero-width characters.
// Matching control characters is the purpose here.
const FORBIDDEN = new RegExp(
  // oxlint-disable-next-line no-control-regex
  "[\\u0000-\\u0009\\u000b-\\u001f\\u007f-\\u009f\\u200b-\\u200f\\u202a-\\u202e\\u2066-\\u2069\\ufeff\\u2028\\u2029]",
);
const FORBIDDEN_WITH_NEWLINE = /\n/;
export const HUB_MARKS = ["（推奨）", "（閉じた）"];
export function textProblem(value: string, allowNewline: boolean): string | null {
  if (FORBIDDEN.test(value)) return "forbidden character";
  if (!allowNewline && FORBIDDEN_WITH_NEWLINE.test(value)) return "newline not allowed";
  return null;
}
// For human-facing output: drop what textProblem rejects instead of failing.
export function sanitize(value: string, keepNewline = false): string {
  const cleaned = value.replace(new RegExp(FORBIDDEN.source, "g"), "");
  return keepNewline ? cleaned : cleaned.replace(/\n+/g, " ");
}

type Field =
  | {
      type: "text";
      min: number;
      max: number;
      newline?: boolean;
      optional?: boolean;
      bytes?: boolean;
    }
  | { type: "enum"; values: readonly string[]; optional?: boolean }
  | { type: "thread"; optional?: boolean }
  | { type: "card"; optional?: boolean }
  | { type: "slug"; optional?: boolean }
  | { type: "seqs"; optional?: boolean }
  | { type: "boolean"; optional?: boolean }
  | { type: "seq"; optional?: boolean }
  | { type: "paths"; optional?: boolean }
  | { type: "readPaths"; optional?: boolean }
  | { type: "files"; optional?: boolean }
  | { type: "threads"; optional?: boolean };
export const KINDS = ["research", "impl", "mechanical", "review", "triage", "draft"] as const;
const readFields = {
  path: { type: "text", min: 1, max: 400 },
  reason: { type: "text", min: 1, max: 300 },
} as const;
const decisionFields = {
  ...readFields,
  thread: { type: "thread" },
  request: { type: "seq" },
} as const;
const copyFields = {
  subject: { type: "text", min: 1, max: 150 },
  why: { type: "text", min: 1, max: 2000, newline: true, optional: true },
} as const;
const shapes: Record<string, { roles: Role[]; fields: Record<string, Field> }> = {
  feedback: {
    roles: ["thread", "coordinator"],
    fields: {
      target: { type: "text", min: 1, max: 60 },
      attempt: { type: "text", min: 1, max: 300 },
      actual: { type: "text", min: 1, max: 300 },
      expected: { type: "text", min: 1, max: 300 },
    },
  },
  commit: {
    roles: ["thread"],
    fields: { ...copyFields, paths: { type: "paths", optional: true } },
  },
  pr: {
    roles: ["thread"],
    fields: { ...copyFields, description: { type: "text", min: 1, max: 8000, newline: true } },
  },
  "read.request": { roles: ["thread"], fields: readFields },
  "read.grant": { roles: ["coordinator"], fields: decisionFields },
  "read.deny": { roles: ["coordinator"], fields: decisionFields },
  "read.revoke": { roles: ["coordinator"], fields: { ...readFields, thread: { type: "thread" } } },
  "resolution.check": {
    roles: ["thread"],
    fields: {
      about: { type: "thread" },
      head: { type: "text", min: 40, max: 64 },
      result: {
        type: "enum",
        values: ["same", "behavior", "appearance", "authority", "external", "unknown"],
      },
      summary: { type: "text", min: 1, max: 300 },
      before: { type: "text", min: 1, max: 300 },
      after: { type: "text", min: 1, max: 300 },
      unchanged: { type: "text", min: 1, max: 300 },
      opinion: { type: "text", min: 1, max: 300 },
      focus: { type: "text", min: 1, max: 400, optional: true },
      // authority: what becomes possible and what no longer is; external: sources and their use.
      gained: { type: "text", min: 1, max: 300, optional: true },
      lost: { type: "text", min: 1, max: 300, optional: true },
      sources: { type: "text", min: 1, max: 300, optional: true },
      used: { type: "text", min: 1, max: 300, optional: true },
    },
  },
  post: { roles: ["thread"], fields: { text: { type: "text", min: 1, max: 8000, newline: true } } },
  "preview.request": { roles: ["thread"], fields: {} },
  progress: { roles: ["thread"], fields: {} },
  ask: {
    roles: ["thread", "coordinator"],
    fields: {
      question: { type: "text", min: 1, max: 300 },
      irreversible: { type: "boolean", optional: true },
    },
  },
  // A worker takes back its own question once the answer came some other way or it no longer
  // applies. ingest limits it to the writer's own open card.
  "ask.withdraw": {
    roles: ["thread", "coordinator"],
    fields: { card: { type: "card" }, reason: { type: "text", min: 1, max: 300 } },
  },
  // A reminder about a card. It never reaches the person, who already sees the card; the hub
  // answers the writer from the ledger on its next wake (unanswered, or answered with which).
  "ask.remind": { roles: ["thread", "coordinator"], fields: { card: { type: "card" } } },
  state: {
    roles: ["thread"],
    fields: {
      state: { type: "enum", values: ["review_ready", "blocked", "failed"] },
      finding: { type: "text", min: 0, max: 500, optional: true },
      evidence: { type: "text", min: 0, max: 500, optional: true },
      unchecked: { type: "text", min: 0, max: 500, optional: true },
      next: { type: "text", min: 0, max: 500, optional: true },
      reason: { type: "text", min: 0, max: 500, optional: true },
    },
  },
  reply: {
    roles: ["coordinator"],
    fields: {
      replyTo: { type: "seq", optional: true },
      text: { type: "text", min: 1, max: 8000, newline: true },
    },
  },
  "thread.new": {
    roles: ["coordinator"],
    fields: {
      agent: { type: "text", min: 1, max: 20 },
      title: { type: "text", min: 1, max: 80 },
      brief: { type: "text", min: 1, max: 16000, newline: true },
      mode: { type: "enum", values: ["worktree", "read-only"], optional: true },
      files: { type: "files", optional: true },
      readPaths: { type: "readPaths", optional: true },
      hold: { type: "boolean", optional: true },
      holdReason: { type: "text", min: 1, max: 500, optional: true },
      handoffFrom: { type: "thread", optional: true },
      after: { type: "threads", optional: true },
      work: { type: "enum", values: KINDS },
      size: { type: "enum", values: ["S", "M", "L"], optional: true },
      model: { type: "text", min: 1, max: 100, optional: true },
      effort: { type: "enum", values: ["low", "medium", "high", "xhigh", "max"], optional: true },
      // Why the coordinator named the agent instead of "auto"; ingest requires it then.
      routeReason: { type: "text", min: 1, max: 200, optional: true },
    },
  },
  "hold.request": { roles: ["thread"], fields: { reason: { type: "text", min: 1, max: 500 } } },
  "thread.sync": { roles: ["coordinator"], fields: { thread: { type: "thread" } } },
  "thread.hold": {
    roles: ["coordinator"],
    fields: {
      thread: { type: "thread" },
      reason: { type: "text", min: 1, max: 500, optional: true },
    },
  },
  "thread.handoff": {
    roles: ["coordinator"],
    fields: {
      thread: { type: "thread" },
      to: { type: "thread" },
    },
  },
  "thread.proposeClose": {
    roles: ["coordinator"],
    fields: { thread: { type: "thread" }, reason: { type: "text", min: 1, max: 500 } },
  },
  "thread.close": {
    roles: ["coordinator"],
    fields: {
      handedTo: { type: "thread", optional: true },
      unchanged: { type: "boolean", optional: true },
      thread: { type: "thread" },
      reason: { type: "text", min: 1, max: 500 },
    },
  },
  "thread.reviewed": {
    roles: ["coordinator"],
    fields: {
      thread: { type: "thread" },
      head: { type: "text", min: 40, max: 64 },
      checks: { type: "text", min: 1, max: 300 },
    },
  },
  // Ask the hub to run the host check once more on the same commit after a failure that the
  // coordinator judged unrelated to the branch (a timeout, a flaky test).
  "verify.retry": {
    roles: ["coordinator"],
    fields: {
      thread: { type: "thread" },
      head: { type: "text", min: 40, max: 64 },
      reason: { type: "text", min: 1, max: 300 },
    },
  },
  // Move one review check to the front of the host check queue, behind approved deliveries.
  "verify.prioritize": {
    roles: ["coordinator"],
    fields: { thread: { type: "thread" }, reason: { type: "text", min: 1, max: 300 } },
  },
  "message.reroute": {
    roles: ["coordinator"],
    fields: {
      thread: { type: "thread" },
      seqs: { type: "seqs" },
      waitDelivery: { type: "boolean", optional: true },
    },
  },
  "message.withdraw": {
    roles: ["coordinator"],
    fields: { thread: { type: "thread" }, seqs: { type: "seqs" } },
  },
  "thread.send": {
    roles: ["coordinator"],
    fields: {
      notice: { type: "boolean", optional: true },
      thread: { type: "thread" },
      files: { type: "files", optional: true },
      readPaths: { type: "readPaths", optional: true },
      text: { type: "text", min: 1, max: 8000, newline: true },
    },
  },
  // Stage 2: memory proposals, the file shelf, messages along links, the compact handoff.
  "memory.propose": {
    roles: ["thread", "coordinator"],
    fields: {
      topic: { type: "slug" },
      temporary: { type: "boolean", optional: true },
      op: { type: "enum", values: ["replace", "append"] },
      text: { type: "text", min: 1, max: 4096, newline: true, bytes: true },
      why: { type: "text", min: 1, max: 300 },
      description: { type: "text", min: 1, max: 80, optional: true },
    },
  },
  "memory.delete": {
    roles: ["coordinator"],
    fields: {
      topic: { type: "slug" },
      why: { type: "text", min: 1, max: 300 },
    },
  },
  "memory.accept": { roles: ["coordinator"], fields: { proposal: { type: "seq" } } },
  // A worker cannot open the memory directory; the hub quotes the topic on its next wake
  // (memory-read.ts). The slug rule keeps separators and ".." out of the name.
  "memory.read": { roles: ["thread", "coordinator"], fields: { topic: { type: "slug" } } },
  // The coordinator looks back at the ledger; the hub answers on its next wake (ledger-lookup.ts).
  "ledger.read": {
    roles: ["coordinator"],
    fields: {
      seqs: { type: "seqs", optional: true },
      query: { type: "text", min: 1, max: 100, optional: true },
      // A thread id or "coord"; checked below so the rejection names both forms.
      thread: { type: "text", min: 1, max: 10, optional: true },
    },
  },
  "file.put": {
    roles: ["thread"],
    fields: { path: { type: "text", min: 1, max: 200 }, from: { type: "text", min: 1, max: 400 } },
  },
  send: {
    roles: ["thread"],
    fields: { to: { type: "thread" }, text: { type: "text", min: 1, max: 8000, newline: true } },
  },
  handoff: {
    roles: ["coordinator"],
    fields: { text: { type: "text", min: 1, max: 16384, newline: true, bytes: true } },
  },
};
const extras: Record<string, (value: Record<string, unknown>) => string | null> = {
  state: ({ state, waitFor, task, steps, result, cardOnly }) => {
    if (waitFor === "human" && state === "blocked") {
      for (const [key, value] of Object.entries({ task, steps, result })) {
        if (typeof value !== "string" || !value.trim() || value.length > 500 || textProblem(value, false))
          return "human wait: " + key;
      }
      if (cardOnly !== undefined && typeof cardOnly !== "boolean") return "human wait: cardOnly";
    } else if ([task, steps, result, cardOnly].some((v) => v !== undefined)) {
      return "bad waitFor";
    }
    if (waitFor === undefined) return null;
    return state === "blocked" &&
      typeof waitFor === "string" &&
      /^(?:human|coordinator|hub|external|unknown|t-[0-9a-f]{8})$/.test(waitFor)
      ? null
      : "bad waitFor";
  },
  "resolution.check": (value) => {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(String(value.head))) return "bad head";
    // Either both fields of a pair, or the older single focus that described them together.
    const pair = (a: unknown, b: unknown, names: string) => {
      if (a || b) return a && b ? null : "missing " + names.replace(" and ", " or ");
      return value.focus ? null : "missing " + names + ", or focus";
    };
    if (value.result === "authority") return pair(value.gained, value.lost, "gained and lost");
    if (value.result === "external") return pair(value.sources, value.used, "sources and used");
    if (value.result === "unknown" && !value.focus) return "missing focus";
    return null;
  },
  "thread.reviewed": ({ head, checks }) => {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(String(head))) return "bad head: full commit hash";
    return String(checks).trim() ? null : "bad checks: blank";
  },
  "hold.request": (value) => (String(value.reason).trim() ? null : "bad reason: blank"),
  "ledger.read": ({ seqs, query, thread }) => {
    if (seqs === undefined && query === undefined && thread === undefined)
      return "missing seqs, query or thread";
    if (Array.isArray(seqs) && seqs.length > 20) return "bad seqs: at most 20";
    if (query !== undefined && !String(query).trim()) return "bad query: blank";
    if (thread !== undefined && !/^(?:t-[0-9a-f]{8}|coord)$/.test(String(thread)))
      return "bad thread: thread id or coord";
    return null;
  },
  "thread.new": ({ routeReason }) =>
    routeReason === undefined || String(routeReason).trim() ? null : "bad routeReason: blank",
  "thread.send": ({ notice, files, readPaths }) =>
    notice === true && (files !== undefined || readPaths !== undefined)
      ? "参考連絡に files や readPaths は付けられません。通常の依頼で送ってください"
      : null,
  "thread.proposeClose": (value) => (String(value.reason).trim() ? null : "bad reason: blank"),
  "thread.close": (value) =>
    value.unchanged !== undefined && (value.unchanged !== true || value.handedTo)
      ? "unchanged は true のみで、handedTo と併用できません"
      : String(value.reason).trim()
        ? null
        : "bad reason: blank",
  "verify.retry": ({ head, reason }) => {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(String(head))) return "bad head: full commit hash";
    return String(reason).trim() ? null : "bad reason: blank";
  },
  "verify.prioritize": (value) => (String(value.reason).trim() ? null : "bad reason: blank"),
  progress: (value) => {
    const items = value.items;
    if (!Array.isArray(items) || items.length < 1 || items.length > 30) return "bad items";
    for (const item of items) {
      if (typeof item !== "object" || item === null) return "bad items";
      const keys = Object.keys(item);
      if (keys.some((key) => key !== "text" && key !== "status")) return "unknown key";
      const { text, status } = item as Record<string, unknown>;
      if (typeof text !== "string" || text.length < 1 || text.length > 200) return "bad items";
      const problem = textProblem(text, false);
      if (problem !== null) return problem + " in items";
      if (status !== "done" && status !== "doing" && status !== "todo") return "bad items";
    }
    return null;
  },
  ask: (value) => {
    const options = value.options;
    if (!Array.isArray(options) || options.length < 2 || options.length > 4) return "bad options";
    for (const option of options) {
      if (typeof option !== "object" || option === null) return "bad options";
      const keys = Object.keys(option);
      if (keys.some((key) => key !== "label" && key !== "consequence")) return "unknown key";
      const { label, consequence } = option as Record<string, unknown>;
      if (typeof label !== "string" || label.length < 1 || label.length > 40) return "bad options";
      if (typeof consequence !== "string" || consequence.length < 1 || consequence.length > 200)
        return "bad options";
      const problem = textProblem(label, false) ?? textProblem(consequence, false);
      if (problem !== null) return problem + " in options";
      if (HUB_MARKS.some((mark) => label.includes(mark))) return "label carries a hub mark";
    }
    const recommended = value.recommended;
    if (!Number.isInteger(recommended) || (recommended as number) < 0) return "bad recommended";
    if ((recommended as number) >= options.length) return "bad recommended";
    return null;
  },
};
const fieldsWithExtra: Record<string, string[]> = {
  state: ["waitFor", "task", "steps", "result", "cardOnly"],
  progress: ["items"],
  ask: ["options", "recommended"],
};

export function check(value: unknown, role: Role): Proto | string {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "not an object";
  const record = value as Record<string, unknown>;
  const kind = record.kind;
  if (typeof kind !== "string" || !Object.hasOwn(shapes, kind)) return "unknown kind";
  const result = checkFields(record, kind, role);
  return typeof result === "string" && role === "coordinator" && kind === "thread.close"
    ? "thread.close: " + result
    : result;
}

function checkFields(record: Record<string, unknown>, kind: string, role: Role): Proto | string {
  const shape = shapes[kind]!;
  if (!shape.roles.includes(role)) return `${kind} is not allowed for a ${role}`;
  const allowed = new Set(["kind", ...Object.keys(shape.fields), ...(fieldsWithExtra[kind] ?? [])]);
  for (const key of Object.keys(record)) if (!allowed.has(key)) return `unknown key ${key}`;
  for (const [name, field] of Object.entries(shape.fields)) {
    const raw = record[name];
    if (raw === undefined) {
      if (field.optional) continue;
      return `missing ${name}`;
    }
    // Each reason names the field and the rule it broke, so the writer can fix
    // that part alone (thread-state.ts explainRejection turns it into Japanese).
    if (field.type === "enum") {
      if (typeof raw !== "string" || !field.values.includes(raw))
        return `bad ${name}: one of ${field.values.join("|")}`;
    } else if (field.type === "thread") {
      if (typeof raw !== "string" || !/^t-[0-9a-f]{8}$/.test(raw)) return `bad ${name}: thread id`;
    } else if (field.type === "card") {
      if (typeof raw !== "string" || !/^c-[1-9]\d{0,15}$/.test(raw)) return `bad ${name}: card id`;
    } else if (field.type === "slug") {
      if (typeof raw !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(raw))
        return `bad ${name}: slug`;
    } else if (field.type === "boolean") {
      if (typeof raw !== "boolean") return `bad ${name}: boolean`;
    } else if (field.type === "seqs") {
      if (
        !Array.isArray(raw) ||
        !raw.length ||
        new Set(raw).size !== raw.length ||
        raw.some((n) => !Number.isSafeInteger(n) || n < 1)
      )
        return "bad seqs: positive integers";
    } else if (field.type === "seq") {
      if (!Number.isSafeInteger(raw) || (raw as number) < 1) return `bad ${name}: positive integer`;
    } else if (field.type === "paths") {
      if (
        !Array.isArray(raw) ||
        !raw.length ||
        raw.length > 100 ||
        raw.some(
          (p) =>
            typeof p !== "string" ||
            p.length > 500 ||
            textProblem(p, false) ||
            p.split("/").some((part) => !part || part === "." || part === ".."),
        )
      )
        return "bad paths: relative paths";
    } else if (field.type === "readPaths") {
      if (
        !Array.isArray(raw) ||
        !raw.length ||
        raw.length > 4 ||
        new Set(raw).size !== raw.length ||
        raw.some(
          (p) =>
            typeof p !== "string" ||
            p.length > 400 ||
            !/^[a-z][a-z0-9_-]{0,31}\//.test(p) ||
            !shelfPath(p.slice(p.indexOf("/") + 1)),
        )
      )
        return "bad readPaths: alias/path (1-4)";
    } else if (field.type === "files") {
      if (
        !Array.isArray(raw) ||
        raw.length > MAX_ATTACHMENTS ||
        new Set(raw).size !== raw.length ||
        raw.some((path) => typeof path !== "string" || !validShelfPath(path))
      )
        return `bad files: shelf paths (max ${MAX_ATTACHMENTS})`;
    } else if (field.type === "threads") {
      if (
        !Array.isArray(raw) ||
        raw.length < 1 ||
        raw.length > 8 ||
        raw.some((id) => typeof id !== "string" || !/^t-[0-9a-f]{8}$/.test(id))
      )
        return `bad ${name}: thread ids (1-8)`;
    } else {
      if (typeof raw !== "string") return `bad ${name}: not a string`;
      const size = field.bytes === true ? Buffer.byteLength(raw, "utf8") : raw.length;
      if (kind === "ask" && name === "question" && (size < field.min || size > field.max))
        return `question length ${size} (${field.min}-${field.max})`;
      if (size < field.min || size > field.max)
        return `bad ${name}: ${field.bytes === true ? `${size} bytes` : `length ${size}`} (${field.min}-${field.max})`;
      const problem = textProblem(raw, field.newline === true);
      if (problem !== null) return `${problem} in ${name}`;
    }
  }
  const extra = extras[kind];
  if (extra !== undefined) {
    const problem = extra(record);
    if (problem !== null) return problem;
  }
  return record as Proto;
}

// Keep feedback outside the action budget. Only a leading kind identifies
// broken JSON reliably. Never interpret a second kind as an executable action.
function feedbackLine(line: string, payload: string, role: Role): Proto | string | null {
  if (!line.includes("feedback") && !line.includes("\\u")) return null;
  const marker = /^\s*\{\s*"kind"\s*:\s*"feedback"/.test(payload);
  if (Buffer.byteLength(line) > BYTE_LIMIT) return marker ? "行が長すぎます" : null;
  let value: unknown;
  try {
    value = JSON.parse(payload);
  } catch {
    return marker ? "JSON の書式が不正です" : null;
  }
  if (!value || typeof value !== "object" || !("kind" in value) || value.kind !== "feedback")
    return marker ? "kind が重複しています" : null;
  const result = check(value, role);
  // An unknown key may itself contain private text or terminal controls.
  if (typeof result === "string" && result.startsWith("unknown key")) return "未定義の項目です";
  return result;
}

// Keep wire length for later rejections, including deferred operations, without
// putting private wire data into the protocol objects written to the ledger.
const received = new WeakMap<Proto, number>();
export function receivedBytes(proto: Proto): number {
  return received.get(proto) ?? 0;
}
export type FeedbackInput = { first: Proto | string; extra: boolean };
export type Read = {
  feedback?: FeedbackInput;
  events: Proto[];
  rejected: Rejection[];
  rest: string;
  seen: number[];
};
// Reads the candidates in text. budget is shared across calls in one turn (live and final reads).
export function read(text: string, role: Role, budget: Budget = { lines: 0, bytes: 0 }): Read {
  return readLines(splitLines(text), role, budget);
}

// Pair as we read so each new occurrence sees the remaining byte budget.
export function readLines(lines: string[], role: Role, budget: Budget, matching?: Matching): Read {
  const take = matcher(matching);
  const dispatch = /@(?:casm|pedum)\s*\{\s*"kind"\s*:\s*"(thread\.(?:new|send))"/;
  let misplacedReported = false;
  const events: Proto[] = [];
  const rejected: Rejection[] = [];
  const kept: string[] = [];
  const seen: number[] = [];
  let feedback: FeedbackInput | undefined;
  for (const line of lines) {
    const payload = payloadOf(line);
    if (payload === null) {
      if (role === "thread" && payloadOf(line.trimStart()) !== null) {
        if (!take(line)) continue;
        rejected.push({ reason: "misplaced prefix", bytes: Buffer.byteLength(line) });
        continue;
      }
      // A misplaced dispatch must never become executable. Diagnose only the
      // protocol marker and structured kind, never prose in a reply.
      if (role === "coordinator" && !misplacedReported) {
        const misplaced = dispatch.exec(line);
        if (misplaced) {
          misplacedReported = true;
          rejected.push({
            action: misplaced[1]!,
            reason: "misplaced prefix",
            bytes: Buffer.byteLength(line),
          });
        }
      }
      kept.push(line);
      continue;
    }
    const candidate = feedbackLine(line, payload, role);
    const bytes = Buffer.byteLength(line, "utf8");
    const overBudget = (candidate === null ? budget.bytes : 0) + bytes > BYTE_LIMIT;
    if (!take(line, overBudget)) continue;
    if (candidate !== null) {
      if (feedback) feedback.extra = true;
      else feedback = { first: candidate, extra: false };
      continue;
    }
    seen.push(bytes);
    budget.lines += 1;
    if (budget.lines > LINE_LIMIT) {
      rejected.push({ reason: `more than ${LINE_LIMIT} lines in one turn`, bytes });
      continue;
    }
    if (overBudget) {
      rejected.push({ reason: `more than ${BYTE_LIMIT} bytes in one turn`, bytes });
      continue;
    }
    budget.bytes += bytes;
    let value: unknown;
    try {
      value = JSON.parse(payload);
    } catch {
      const action = role === "coordinator" ? dispatch.exec(line)?.[1] : undefined;
      rejected.push({ reason: "not JSON", bytes, ...(action && { action }) });
      continue;
    }
    const checked = check(value, role);
    if (typeof checked === "string") {
      const kind =
        typeof value === "object" && value !== null && "kind" in value ? value.kind : null;
      const action = typeof kind === "string" && Object.hasOwn(shapes, kind) ? kind : undefined;
      rejected.push({
        ...(role === "coordinator" && action && { action }),
        reason: kind === "ask" ? "ask: " + checked : checked,
        bytes,
      });
    } else {
      received.set(checked, bytes);
      events.push(checked);
    }
  }
  return {
    ...(feedback && { feedback }),
    events,
    rejected,
    rest: kept.join("\n").replace(/^\n+|\n+$/g, ""),
    seen,
  };
}
