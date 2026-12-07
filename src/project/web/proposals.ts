// Project creation requests await the owner's passkey approval in the web window.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { acquireKeyedLock, atomicWrite, failure, isMissing, privateRead } from "../../state.ts";
import { textProblem } from "../protocol.ts";
import { checkName, listProjects, projectSettings } from "../store.ts";
import { allowedRepos, webDir } from "./config.ts";
import type { WebConfig } from "./config.ts";

type ProjectInput = { name?: unknown; repo?: unknown; coordinator?: unknown; agents?: unknown };
export function creationOptions(dir: string, config: WebConfig, input: ProjectInput) {
  if (typeof input.repo !== "string" || !allowedRepos(dir, config).includes(input.repo))
    throw failure(2, "許可されたリポジトリではありません");
  if (typeof input.name !== "string") throw failure(2, "Project name is required");
  const name = checkName(input.name);
  if (name === "help") throw failure(2, 'Project name "help" is reserved');
  return { name, repo: input.repo, ...projectSettings(input.coordinator, input.agents) };
}

type Resolution = "approved" | "rejected";
export type Proposal = ReturnType<typeof creationOptions> & {
  id: string;
  why: string;
  from: string;
  createdAt: string;
  status: "pending" | Resolution;
  resolvedAt?: string;
};
const path = (dir: string): string => join(webDir(dir), "project-proposals.json");

function readProposals(dir: string): Proposal[] {
  try {
    return JSON.parse(privateRead(path(dir))) as Proposal[];
  } catch (error) {
    if (isMissing(error as NodeJS.ErrnoException)) return [];
    throw error;
  }
}

function locked<T>(dir: string, run: (list: Proposal[]) => T): T {
  const release = acquireKeyedLock(dir, "web-proposals");
  try {
    return run(readProposals(dir));
  } finally {
    release();
  }
}

export function listProposals(dir: string): Proposal[] {
  return locked(dir, (list) => list);
}

function save(dir: string, list: Proposal[]): void {
  atomicWrite(path(dir), JSON.stringify(list, null, 2) + "\n");
}

export function proposeProject(
  dir: string,
  config: WebConfig,
  input: ProjectInput & { why?: unknown; from: string },
): Proposal {
  const options = creationOptions(dir, config, input);
  const why = input.why;
  if (typeof why !== "string" || !why.trim() || [...why].length > 300 || textProblem(why, false))
    throw failure(2, "why must be 1–300 characters without control characters");
  return locked(dir, (list) => {
    const release = acquireKeyedLock(dir, `project:${options.name}`);
    try {
      const pending = list.filter((p) => p.status === "pending");
      if (
        pending.some((p) => p.name === options.name) ||
        listProjects(dir, "all").includes(options.name)
      )
        throw failure(2, "Project or pending proposal already exists");
      if (pending.length >= 20) throw failure(2, "Too many pending proposals (20)");
      const proposal: Proposal = {
        ...options,
        id: randomUUID(),
        from: input.from,
        why,
        createdAt: new Date().toISOString(),
        status: "pending",
      };
      list.push(proposal);
      save(dir, list);
      return proposal;
    } finally {
      release();
    }
  });
}

export function pendingProposal(list: Proposal[], id: unknown): Proposal {
  const proposal = list.find((p) => p.id === id && p.status === "pending");
  if (!proposal) throw failure(2, "Pending proposal not found");
  return proposal;
}

// Hold the proposal lock through project creation so rejection and approval cannot both win.
export function markProposal(
  dir: string,
  id: string,
  status: Resolution,
  apply?: (proposal: Proposal) => void,
): Proposal {
  return locked(dir, (list) => {
    const proposal = pendingProposal(list, id);
    proposal.status = status;
    proposal.resolvedAt = new Date().toISOString();
    save(dir, list);
    try {
      apply?.(proposal);
    } catch (error) {
      proposal.status = "pending";
      delete proposal.resolvedAt;
      save(dir, list);
      throw error;
    }
    return proposal;
  });
}
