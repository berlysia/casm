// One-time WebAuthn challenges, kept in memory only (a restart drops them). Each is bound to what
// it approves; the answer uses the bound value, never what the request body says.
import { createHash, randomBytes } from "node:crypto";

import type { DeliveryPlan } from "../types.ts";

import type { PolicyInput } from "../store.ts";

export type Bound =
  | { kind: "discard"; project: string; projectId: string; thread: string; proposal: number; head: string; remote: string }
  | {
      kind: "policy";
      project: string;
      projectId: string;
      revision: number;
      policyRevision: number;
      policy: PolicyInput;
    }
  | ({
      kind: "read-paths";
      project: string;
      operation: ReturnType<typeof import("../read-paths.ts").readPathOperation>;
    } & ReturnType<typeof import("../read-paths.ts").readPathVersion>)
  | { kind: "memory.delete"; project: string; topic: string; version: string }
  | {
      kind: "queue.action";
      project: string;
      projectId: string;
      thread: string;
      input: import("../types.ts").QueueAction;
    }
  | { kind: "hold.release"; project: string; projectId: string; thread: string; seq: number }
  | {
      kind: "taint.clear";
      project: string;
      projectId: string;
      thread: string;
      through: number;
      reason: string;
    }
  | { kind: "hold.set"; project: string; projectId: string; thread: string; reason: string | null }
  | { kind: "hub.start" }
  | { kind: "coordinator.renew"; project: string; casmId: string }
  | { kind: "system.upgrade"; plan: import("./upgrade.ts").Plan; opId: string }
  | { kind: "system.restart"; target: "web" | "hub"; generation: string | null; opId: string }
  | {
      kind: "card";
      project: string;
      card: string;
      // null: the person answers in their own words only. The words are bound too, so the
      // passkey covers what is written as well as the option.
      option: number | null;
      text: string | null;
      cardSha256: string;
    }
  | { kind: "close"; project: string; thread: string; verdict: string | null; plan?: DeliveryPlan }
  | { kind: "enroll"; token: string }
  | {
      kind: "project.create";
      name: string;
      repo: string;
      coordinator: "claude" | "codex" | "agy";
      coordinatorModel?: string;
      coordinatorEffort?: string;
      agents: string[];
      proposalId: string | null;
    }
  | { kind: "project.archive"; project: string; projectId: string; revision: number }
  | { kind: "project.unarchive"; project: string; projectId: string; revision: number }
  | {
      kind: "project.delete";
      project: string;
      projectId: string;
      revision: number;
      confirmName: string;
    }
  | { kind: "proposal.reject"; proposalId: string }
  | {
      kind: "coordinator.switch";
      project: string;
      agent: "claude" | "codex" | "agy";
      model: string | null;
      effort: string | null;
    };

export const CHALLENGE_TTL_MS = 60 * 1000;

export class Challenges {
  private readonly live = new Map<string, { bound: Bound; expiresAt: number }>();
  private readonly now: () => number;
  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  issue(bound: Bound): string {
    this.sweep();
    const nonce = randomBytes(32).toString("base64url");
    const challenge =
      bound.kind === "close" && bound.plan
        ? Buffer.concat([
            Buffer.from(bound.plan.id, "hex"),
            Buffer.from(nonce, "base64url"),
          ]).toString("base64url")
        : createHash("sha256")
            .update(JSON.stringify(bound))
            .update(nonce)
            .digest()
            .toString("base64url");
    this.live.set(challenge, { bound, expiresAt: this.now() + CHALLENGE_TTL_MS });
    return challenge;
  }
  // The bound value of a live challenge, without using it up.
  peek(challenge: string): Bound | null {
    this.sweep();
    return this.live.get(challenge)?.bound ?? null;
  }
  // Uses the challenge up; false when it was already used or has expired.
  consume(challenge: string): boolean {
    this.sweep();
    return this.live.delete(challenge);
  }
  private sweep(): void {
    const now = this.now();
    for (const [key, entry] of this.live) if (entry.expiresAt <= now) this.live.delete(key);
  }
}

// The challenge the browser signed, read from clientDataJSON (checked again by verifyAssertion).
export function signedChallenge(clientDataJSON: string): string | null {
  try {
    const data = JSON.parse(Buffer.from(clientDataJSON, "base64url").toString("utf8")) as {
      challenge?: unknown;
    };
    return typeof data.challenge === "string" ? data.challenge : null;
  } catch {
    return null;
  }
}
