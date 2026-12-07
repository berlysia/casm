// casm web: the person's window onto the projects on this machine, served on 127.0.0.1 behind
// Tailscale Serve. Reads go through the same functions as inbox and thread read; the person's
// word goes through recordMessage/recordAnswer/recordClose, with a passkey for answers and closes.
import { existsSync, readFileSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { prepareRestart, restartStatus, systemStatus } from "../runtime.ts";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { failure } from "../../state.ts";
import type { Failure } from "../../state.ts";
import { listShelf, readShelfFile } from "../files.ts";
import {
  checkClose,
  findCard,
  recordAnswer,
  recordClose,
  recordMessage,
  recordTarget,
} from "../human.ts";
import { indexText, topicBody, topics } from "../memory.ts";
import { inboxJson, threadEvents, threadListJson } from "../render.ts";
import {
  archiveProject,
  unarchiveProject,
  deleteProject,
  initProject,
  checkCard,
  checkName,
  checkThread,
  COORD,
  listProjects,
  projectPath,
  readConfig,
  readEvents,
} from "../store.ts";
import { allThreads, branchRef, recordLookup, repoGit, threadView } from "../thread.ts";
import { checkRequest, Forbidden } from "./auth.ts";
import { Challenges, signedChallenge } from "./challenges.ts";
import type { Bound, MergeSnapshot } from "./challenges.ts";
import {
  creationOptions,
  listProposals,
  markProposal,
  pendingProposal,
  proposeProject,
} from "./proposals.ts";
import { allowedRepos, publicOrigin } from "./config.ts";
import type { WebConfig } from "./config.ts";
import {
  addCredential,
  consumeEnrollToken,
  enrollTokenLive,
  listCredentials,
  updateSignCount,
} from "./credentials.ts";
import { threadDiff } from "./diff.ts";
import { streamLive } from "./live.ts";
import { vendorFile } from "./vendor.ts";
import { macPeerOwner, peerUid } from "./peer.ts";
import type { Runner } from "./peer.ts";
import { verifyAssertion, verifyRegistration, WebAuthnError } from "./webauthn.ts";
import type { Expected } from "./webauthn.ts";

const BODY_LIMIT = 64 * 1024;
const STATIC: Record<string, string> = {
  "/app.js": "text/javascript; charset=utf-8",
  "/style.css": "text/css; charset=utf-8",
};
const staticDir = new URL("./static/", import.meta.url);

class NotFound extends Error {}
type Json = Record<string, unknown>;
type Context = { login: string; body: Json; res: ServerResponse };
type Route = {
  method: "GET" | "POST";
  pattern: RegExp;
  rawPath?: boolean;
  run: (match: string[], context: Context) => unknown;
};

export type PeerCheck = (remotePort: number, localPort: number) => boolean | Promise<boolean>;
export type WebOptions = {
  // Linux: only connections whose socket belongs to this uid are served (tailscaled runs as root).
  peerUid?: number;
  // Replaces the platform check (tests).
  allowPeer?: PeerCheck;
  now?: () => number;
  sourceRoot?: string;
};

function mergeSnapshot(
  dir: string,
  project: string,
  thread: string,
  target: unknown,
  checkingBound = false,
) {
  const view = threadView(dir, project, thread);
  const record = view.casmId ? recordLookup(dir)(view.casmId) : null;
  const tree = record?.worktree;
  if (
    !tree ||
    record.mode !== "worktree" ||
    record.status !== "done" ||
    tree.error ||
    view.state === "done" ||
    tree.commits < 1 ||
    tree.head === tree.base ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tree.head)
  )
    throw failure(2, "A merge requires an open worktree thread with a finished snapshot");
  const targetRef = branchRef(tree.repo, target === undefined ? view.targetRef : target);
  const source = branchRef(tree.repo, tree.branch);
  if (
    source === targetRef ||
    repoGit(tree.repo, ["rev-parse", "--verify", source]).stdout?.trim() !== tree.head
  )
    throw failure(
      checkingBound ? 4 : 2,
      "The source branch no longer matches the snapshot or is the target",
    );
  return { repo: tree.repo, merge: true as const, targetRef, head: tree.head, branch: tree.branch };
}

function checkMerge(repo: string, bound: MergeSnapshot): void {
  const status = repoGit(repo, [
    "status",
    "--porcelain",
    "--untracked-files=all",
    "--ignore-submodules=none",
  ]);
  if (
    status.status !== 0 ||
    status.stdout ||
    repoGit(repo, ["symbolic-ref", "-q", "HEAD"]).stdout?.trim() !== bound.targetRef
  )
    throw failure(4, "Check out the target branch with a clean working tree before merging");
  if (repoGit(repo, ["merge-base", "--is-ancestor", bound.head, bound.targetRef]).status === 0)
    throw failure(4, "The target already contains this snapshot");
  for (const name of [
    "MERGE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "rebase-merge",
    "rebase-apply",
    "sequencer",
  ]) {
    const path = repoGit(repo, ["rev-parse", "--path-format=absolute", "--git-path", name]);
    if (path.status !== 0 || existsSync(path.stdout.trim()))
      throw failure(4, "Another Git operation is in progress");
  }
}

function mergeApproved(repo: string, bound: MergeSnapshot) {
  // Merge the verified object so a concurrent branch move cannot substitute another commit.
  const result = repoGit(repo, [
    "merge",
    "--no-ff",
    "--no-edit",
    "--no-autostash",
    "--no-overwrite-ignore",
    "--commit",
    "--no-squash",
    "-m",
    "Merge " + bound.branch,
    bound.head,
  ]);
  if (result.status !== 0) {
    repoGit(repo, ["merge", "--abort"]);
    checkMerge(repo, bound);
    throw failure(4, "Merge failed: " + result.stderr.trim() + " " + result.stdout.trim());
  }
  const commit = repoGit(repo, ["rev-parse", "--verify", "HEAD"]);
  if (commit.status !== 0) throw failure(4, "Cannot read merge commit");
  return { branch: bound.branch, into: bound.targetRef, commit: commit.stdout.trim() };
}

function messageOptions(body: Json, coord = false) {
  if (body.replyTo !== undefined && typeof body.replyTo !== "number")
    throw failure(2, "Expected a numeric replyTo");
  if (coord && body.interrupt !== undefined && typeof body.interrupt !== "boolean")
    throw failure(2, "Expected a boolean interrupt");
  return {
    ...(body.replyTo === undefined ? {} : { replyTo: body.replyTo }),
    interrupt: coord && body.interrupt === true,
  };
}

export function createWebHandler(
  dir: string,
  config: WebConfig,
  options: WebOptions = {},
): (req: IncomingMessage, res: ServerResponse) => void {
  const challenges = new Challenges(options.now);
  const expected = (challenge: string): Expected => ({
    challenge,
    origin: publicOrigin(config),
    rpId: config.host,
  });
  const project = (name: string): string => {
    checkName(name);
    readConfig(dir, name);
    return name;
  };
  const allowCredentials = (): { type: string; id: string }[] =>
    listCredentials(dir).map((c) => ({ type: "public-key", id: c.id }));

  // Verifies an assertion against a live challenge of the expected kind; returns its bound value.
  const approve = <K extends Bound["kind"]>(
    body: Json,
    kind: K,
    beforeVerify?: (bound: Extract<Bound, { kind: K }>) => void,
  ): { bound: Extract<Bound, { kind: K }>; challenge: string; proof: Json } => {
    const credential = body.credential as
      | { id?: unknown; response?: Record<string, unknown> }
      | undefined;
    const response = credential?.response ?? {};
    const fields = ["clientDataJSON", "authenticatorData", "signature"] as const;
    if (typeof credential?.id !== "string" || fields.some((f) => typeof response[f] !== "string"))
      throw failure(2, "A passkey assertion is required");
    const assertion = {
      id: credential.id,
      clientDataJSON: response.clientDataJSON as string,
      authenticatorData: response.authenticatorData as string,
      signature: response.signature as string,
    };
    const challenge = signedChallenge(assertion.clientDataJSON);
    const bound = challenge === null ? null : challenges.peek(challenge);
    if (bound === null || bound.kind !== kind) throw new WebAuthnError("challenge is not live");
    beforeVerify?.(bound as Extract<Bound, { kind: K }>);
    const stored = listCredentials(dir).find((c) => c.id === assertion.id);
    if (stored === undefined) throw new WebAuthnError("7.2.7: credential is not registered");
    const signCount = verifyAssertion(assertion, expected(challenge!), stored);
    updateSignCount(dir, stored.id, signCount);
    return {
      bound: bound as Extract<Bound, { kind: K }>,
      challenge: challenge!,
      proof: {
        credential: assertion.id,
        authenticatorData: assertion.authenticatorData,
        clientDataJSON: assertion.clientDataJSON,
        signature: assertion.signature,
      },
    };
  };

  const issue = (bound: Bound) => ({
    challenge: challenges.issue(bound),
    rpId: config.host,
    allowCredentials: allowCredentials(),
  });
  const consume = (challenge: string): void => {
    if (!challenges.consume(challenge)) throw new WebAuthnError("challenge is not live");
  };

  function summary(name: string) {
    const views = allThreads(dir, name);
    const threads = views.filter((v) => v.role === "thread");
    return {
      name,
      threads: threads.length,
      open: threads.filter((v) => v.state !== "done").length,
      cards: views.reduce((n, v) => n + v.cards.filter((c) => c.answered === null).length, 0),
      working: views.filter((v) => v.state === "working").length,
    };
  }

  const system = () => systemStatus(dir, options.sourceRoot);
  const routes: Route[] = [
    { method: "GET", pattern: /^\/api\/system$/, run: system },
    {
      method: "GET",
      pattern: /^\/api\/system\/restart\/([^/]+)$/,
      run: ([id]) => {
        const op = restartStatus(dir, id!);
        if (!op) throw new NotFound("operation");
        return op;
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/system\/restart-challenge$/,
      run: (_, { body }) => {
        const target = body.target;
        if (target !== "hub" && target !== "web") throw failure(2, "Expected hub or web");
        const { generation } = system()[target];
        if (body.generation !== undefined && generation !== body.generation)
          throw failure(4, "Runtime generation changed");
        if (!generation) throw failure(4, target + " is stopped");
        const opId = randomUUID();
        return { ...issue({ kind: "system.restart", target, generation, opId }), opId };
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/system\/restart$/,
      run: (_, { body, res }) => {
        const { bound, challenge } = approve(body, "system.restart", (candidate) => {
          if (
            body.opId !== candidate.opId ||
            (body.target !== undefined && body.target !== candidate.target)
          )
            throw new WebAuthnError("challenge was issued for another restart");
        });
        consume(challenge);
        const { opId, target, generation } = bound;
        const request = prepareRestart(dir, target, generation, opId);
        res.once("finish", () => request.dispatch());
        res.once("close", () => {
          if (!res.writableFinished) request.dispatch(true);
        });
        return { ok: true, opId, target, mode: request.mode };
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/projects$/,
      run: () =>
        listProjects(dir).map((name) => {
          const { threads, open, cards } = summary(name);
          return { name, threads, open, cards };
        }),
    },
    {
      method: "GET",
      pattern: /^\/api\/p\/([^/]+)\/inbox$/,
      run: ([name]) => {
        const p = project(name!);
        return inboxJson(allThreads(dir, p), readEvents(dir, p));
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/p\/([^/]+)\/threads$/,
      run: ([name]) => threadListJson(allThreads(dir, project(name!))),
    },
    {
      method: "GET",
      pattern: /^\/api\/p\/([^/]+)\/threads\/([^/]+)$/,
      run: ([name, thread]) => {
        const p = project(name!);
        checkThread(thread!);
        const view = threadView(dir, p, thread!);
        return {
          view,
          events: threadEvents(readEvents(dir, p), thread!),
          diff: threadDiff(dir, view),
        };
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/p\/([^/]+)\/memory$/,
      run: ([name]) => {
        const p = project(name!);
        return { index: indexText(dir, p), topics: topics(dir, p) };
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/p\/([^/]+)\/memory\/([^/]+)$/,
      rawPath: true,
      run: ([name, slug]) => {
        const p = project(decode(name!));
        const topic = decode(slug!);
        const body = topicBody(dir, p, topic);
        if (body === null) throw new NotFound(topic);
        return { topic, body };
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/p\/([^/]+)\/files$/,
      run: ([name]) => ({ files: listShelf(dir, project(name!)) }),
    },
    {
      method: "GET",
      pattern: /^\/api\/p\/([^/]+)\/files\/(.+)$/,
      rawPath: true,
      run: ([name, path]) => {
        const p = project(decode(name!));
        const relativePath = path!
          .split("/")
          .map((part) => {
            const segment = decode(part);
            if (segment.includes("/") || segment.includes("\\") || segment.includes(".."))
              throw failure(2, "Invalid shelf path");
            return segment;
          })
          .join("/");
        const file = readShelfFile(dir, p, relativePath);
        if (file === null) throw new NotFound(relativePath);
        return file;
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/p\/([^/]+)\/say$/,
      run: ([name], { login, body }) => {
        const event = recordMessage(
          dir,
          project(name!),
          COORD,
          text(body),
          {
            assurance: "tailnet",
            by: login,
          },
          messageOptions(body, true),
        );
        return { seq: event.seq };
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/p\/([^/]+)\/threads\/([^/]+)\/send$/,
      run: ([name, thread], { login, body }) => {
        const p = project(name!);
        checkThread(thread!);
        if (thread === COORD) throw failure(2, "Use say to talk to the coordinator");
        const event = recordMessage(
          dir,
          p,
          thread!,
          text(body),
          {
            assurance: "tailnet",
            by: login,
          },
          messageOptions(body),
        );
        return { seq: event.seq };
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/p\/([^/]+)\/threads\/([^/]+)\/target$/,
      run: ([name, thread], { login, body }) => {
        const event = recordTarget(dir, project(name!), thread!, body.targetRef, {
          assurance: "tailnet",
          by: login,
        });
        return { seq: event.seq, targetRef: event.targetRef };
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/p\/([^/]+)\/cards\/([^/]+)\/challenge$/,
      run: ([name, cardId], { body }) => {
        const p = project(name!);
        checkCard(cardId!);
        const card = findCard(readEvents(dir, p), cardId!);
        const option = body.option;
        if (typeof option !== "number" || !Number.isInteger(option) || option < 1)
          throw failure(2, "option must be a number from 1");
        if (option > card.options.length) throw failure(2, `Option out of range: ${option}`);
        const challenge = challenges.issue({
          kind: "card",
          project: p,
          card: cardId!,
          option,
          cardSha256: card.cardSha256,
        });
        return { challenge, rpId: config.host, allowCredentials: allowCredentials() };
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/p\/([^/]+)\/cards\/([^/]+)\/answer$/,
      run: ([name, cardId], { login, body }) => {
        const p = project(name!);
        checkCard(cardId!);
        const { bound, challenge, proof } = approve(body, "card");
        if (bound.project !== p || bound.card !== cardId)
          throw new WebAuthnError("challenge was issued for another card");
        return recordAnswer(
          dir,
          p,
          cardId!,
          String(bound.option),
          { assurance: "passkey", by: login, ...proof },
          (card) => {
            if (card.cardSha256 !== bound.cardSha256)
              throw failure(2, "The card changed after the challenge; answer again");
            if (!challenges.consume(challenge)) throw failure(2, "The challenge was already used");
          },
        );
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/p\/([^/]+)\/threads\/([^/]+)\/close-challenge$/,
      run: ([name, thread], { body }) => {
        const p = project(name!);
        const verdict = body.verdict === undefined || body.verdict === null ? null : body.verdict;
        if (verdict !== null && typeof verdict !== "string") throw failure(2, "Bad verdict");
        checkClose(thread!, verdict ?? undefined);
        if (body.merge !== undefined && typeof body.merge !== "boolean")
          throw failure(2, "Expected boolean merge");
        if (body.merge === true) {
          if (verdict !== null && verdict !== "adopted")
            throw failure(2, "A merge requires the adopted verdict");
          const { branch, head, targetRef } = mergeSnapshot(dir, p, thread!, body.targetRef);
          return issue({
            kind: "close",
            project: p,
            thread: thread!,
            verdict: "adopted",
            merge: true,
            ...(body.targetRef === undefined ? {} : { explicitTarget: true }),
            branch,
            head,
            targetRef,
          });
        }
        if (threadView(dir, p, thread!).state === "done") throw failure(2, "Thread already closed");
        return issue({ kind: "close", project: p, thread: thread!, verdict });
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/p\/([^/]+)\/threads\/([^/]+)\/close$/,
      run: ([name, thread], { login, body }) => {
        const p = project(name!);
        checkThread(thread!);
        const event = recordClose(dir, p, thread!, undefined, () => {
          let repo = "";
          const { bound, challenge, proof } = approve(body, "close", (candidate) => {
            if (candidate.project !== p || candidate.thread !== thread)
              throw new WebAuthnError("challenge was issued for another thread");
            if (candidate.merge) {
              const snapshot = mergeSnapshot(
                dir,
                p,
                thread!,
                candidate.explicitTarget ? candidate.targetRef : undefined,
                true,
              );
              if (
                candidate.branch !== snapshot.branch ||
                candidate.head !== snapshot.head ||
                candidate.targetRef !== snapshot.targetRef
              )
                throw failure(4, "The snapshot changed after confirmation");
              repo = snapshot.repo;
              checkMerge(repo, candidate);
            }
          });
          consume(challenge);
          const merged = bound.merge ? mergeApproved(repo, bound) : undefined;
          return {
            assurance: "passkey",
            by: login,
            ...proof,
            ...(bound.verdict === null ? {} : { verdict: bound.verdict }),
            ...(merged ? { merged } : {}),
          };
        });
        return { seq: event.seq, merged: event.merged };
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/projects\/manage$/,
      run: () => {
        const rows = listProjects(dir, "all").map((name) => {
          const { projectId, revision, repo, coordinator, agents, archivedAt } = readConfig(
            dir,
            name,
          );
          return {
            ...summary(name),
            projectId,
            revision,
            repo,
            coordinator,
            agents,
            archivedAt: archivedAt ?? null,
          };
        });
        return {
          active: rows.filter((p) => p.archivedAt === null),
          archived: rows.filter((p) => p.archivedAt !== null),
          repos: allowedRepos(dir, config),
          proposals: listProposals(dir).filter((p) => p.status === "pending"),
        };
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/project-proposals$/,
      run: (_match, { login, body }) => proposeProject(dir, config, { ...body, from: login }),
    },
    {
      method: "POST",
      pattern: /^\/api\/projects\/create-challenge$/,
      run: (_match, { body }) => {
        const proposal =
          body.proposalId == null ? null : pendingProposal(listProposals(dir), body.proposalId);
        const creation = creationOptions(dir, config, proposal ?? body);
        if (listProjects(dir, "all").includes(creation.name))
          throw failure(2, "Project already exists");
        return issue({ kind: "project.create", ...creation, proposalId: proposal?.id ?? null });
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/projects\/create$/,
      run: (_match, { body }) => {
        const { bound, challenge } = approve(body, "project.create");
        for (const key of ["name", "repo", "coordinator", "agents", "proposalId"] as const)
          if (body[key] !== undefined && JSON.stringify(body[key]) !== JSON.stringify(bound[key]))
            throw new WebAuthnError("challenge was issued for another project request");
        const creation = creationOptions(dir, config, bound);
        consume(challenge);
        if (bound.proposalId === null)
          return initProject(dir, { ...creation, canonicalRepo: true });
        markProposal(dir, bound.proposalId, "approved", () => {
          initProject(dir, { ...creation, canonicalRepo: true });
        });
        return { project: bound.name, dir: projectPath(dir, bound.name) };
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/p\/([^/]+)\/(archive|unarchive|delete)-challenge$/,
      run: ([name, action], { body }) => {
        const { projectId, revision, archivedAt } = readConfig(dir, name!);
        if (
          (body.revision !== undefined && body.revision !== revision) ||
          (body.projectId !== undefined && body.projectId !== projectId)
        )
          throw failure(2, "Project changed after selection");
        const target = { project: name!, projectId, revision };
        if (action === "delete") {
          if (body.confirmName !== name)
            throw failure(2, "confirmName must match the project name");
          return issue({ kind: "project.delete", ...target, confirmName: name! });
        }
        if ((action === "archive") === (archivedAt !== undefined))
          throw failure(2, "Project is already in the selected state");
        return issue({
          kind: action === "archive" ? "project.archive" : "project.unarchive",
          ...target,
        });
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/p\/([^/]+)\/(archive|unarchive|delete)$/,
      run: ([name, action], { login, body }) => {
        const kind =
          action === "delete"
            ? "project.delete"
            : action === "archive"
              ? "project.archive"
              : "project.unarchive";
        const { bound, challenge, proof } = approve(body, kind);
        if (bound.project !== name)
          throw new WebAuthnError("challenge was issued for another project");
        if (
          bound.kind === "project.delete" &&
          (bound.confirmName !== name ||
            (body.confirmName !== undefined && body.confirmName !== name))
        )
          throw failure(2, "confirmName must match the project name");
        consume(challenge);
        const version = { projectId: bound.projectId, revision: bound.revision };
        if (bound.kind === "project.delete") {
          deleteProject(dir, name, version);
          return { project: name };
        }
        const update = bound.kind === "project.archive" ? archiveProject : unarchiveProject;
        return update(dir, name, { ...proof, assurance: "passkey", by: login, ...version });
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/project-proposals\/([^/]+)\/reject-challenge$/,
      run: ([id]) =>
        issue({ kind: "proposal.reject", proposalId: pendingProposal(listProposals(dir), id).id }),
    },
    {
      method: "POST",
      pattern: /^\/api\/project-proposals\/([^/]+)\/reject$/,
      run: ([id], { body }) => {
        const { bound, challenge } = approve(body, "proposal.reject");
        if (bound.proposalId !== id)
          throw new WebAuthnError("challenge was issued for another proposal");
        consume(challenge);
        return markProposal(dir, id, "rejected");
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/enroll\/options$/,
      run: (_match, { body }) => {
        const token = typeof body.token === "string" ? body.token : "";
        if (!enrollTokenLive(dir, token)) throw new Forbidden("enroll token");
        const challenge = challenges.issue({ kind: "enroll", token });
        return {
          challenge,
          rp: { id: config.host, name: "casm" },
          user: {
            id: Buffer.from(config.owner).toString("base64url"),
            name: config.owner,
            displayName: config.owner,
          },
          pubKeyCredParams: [{ type: "public-key", alg: -7 }],
          authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
          attestation: "none",
          excludeCredentials: allowCredentials(),
        };
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/enroll$/,
      run: (_match, { body }) => {
        const token = typeof body.token === "string" ? body.token : "";
        const credential = body.credential as
          | { id?: unknown; response?: Record<string, unknown> }
          | undefined;
        const response = credential?.response ?? {};
        if (
          typeof credential?.id !== "string" ||
          typeof response.clientDataJSON !== "string" ||
          typeof response.attestationObject !== "string"
        )
          throw failure(2, "A passkey registration is required");
        const challenge = signedChallenge(response.clientDataJSON);
        const bound = challenge === null ? null : challenges.peek(challenge);
        if (bound === null || bound.kind !== "enroll" || bound.token !== token)
          throw new WebAuthnError("challenge is not live");
        const stored = verifyRegistration(
          {
            id: credential.id,
            clientDataJSON: response.clientDataJSON,
            attestationObject: response.attestationObject,
          },
          expected(challenge!),
        );
        if (!challenges.consume(challenge!) || !consumeEnrollToken(dir, token))
          throw new Forbidden("enroll token");
        const name =
          typeof body.name === "string" && body.name.trim() !== ""
            ? body.name.trim().slice(0, 60)
            : "passkey";
        addCredential(dir, { ...stored, name, createdAt: new Date().toISOString() });
        return { id: stored.id, name };
      },
    },
  ];

  return (req, res) => {
    void handle(req, res).catch((error: unknown) => reply(res, ...errorStatus(error)));
  };

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    const login = checkRequest(method, req.headers, config);
    const target = req.url ?? "/";
    const rawPath = target.split(/[?#]/, 1)[0]!;
    // URL parsing collapses dot segments and treats backslashes as separators.
    const contentPath = method === "GET" && /^\/api\/p\/[^/]+\/(?:memory|files)\//.test(rawPath);
    const path = contentPath ? rawPath : new URL(target, "http://casm.invalid").pathname;
    if (method === "GET" && !path.startsWith("/api/")) return serveStatic(path, res);
    if (method === "GET" && path === "/api/events") return streamSystem(res);
    const events = /^\/api\/p\/([^/]+)\/events$/.exec(path);
    if (method === "GET" && events !== null) return stream(project(decode(events[1]!)), res);
    const live = /^\/api\/p\/([^/]+)\/threads\/([^/]+)\/live$/.exec(path);
    if (method === "GET" && live !== null)
      return streamLive(dir, project(decode(live[1]!)), checkThread(decode(live[2]!)), res);
    for (const route of routes) {
      if (route.method !== method || (route.rawPath && !contentPath)) continue;
      const match = route.pattern.exec(path);
      if (match === null) continue;
      const body = method === "POST" ? await readBody(req) : {};
      const parts = match.slice(1);
      const result = route.run(route.rawPath ? parts : parts.map(decode), { login, body, res });
      return reply(res, 200, result);
    }
    if (contentPath && /^\/api\/p\/[^/]+\/memory\/[^/]*\//.test(path))
      throw failure(2, "Invalid topic");
    throw new NotFound(path);
  }

  function streamSystem(res: ServerResponse): void {
    let last = JSON.stringify(system());
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      connection: "keep-alive",
    });
    res.write(`event: system\ndata: ${last}\n\n`);
    const changes = setInterval(() => {
      try {
        const next = JSON.stringify(system());
        if (next !== last) {
          last = next;
          res.write(`event: system\ndata: ${last}\n\n`);
        }
      } catch {
        res.end();
      }
    }, 2000);
    const heartbeat = setInterval(() => res.write(": keepalive\n\n"), 15000);
    res.once("close", () => {
      clearInterval(changes);
      clearInterval(heartbeat);
    });
  }

  function stream(name: string, res: ServerResponse): void {
    const ledger = join(projectPath(dir, name), "events.jsonl");
    const initial = readConfig(dir, name);
    const size = (): number => statSync(ledger).size;
    let last = size();
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      connection: "keep-alive",
    });
    res.write("retry: 3000\n\n");
    let beats = 0;
    const timer = setInterval(() => {
      beats += 1;
      try {
        const current = readConfig(dir, name);
        if (current.projectId !== initial.projectId) return end("deleted");
        if (current.archivedAt !== undefined || current.revision !== initial.revision)
          return end("archived");
        const now = size();
        if (now !== last) {
          last = now;
          res.write(`event: changed\ndata: ${now}\n\n`);
        } else if (beats % 15 === 0) res.write(": keepalive\n\n");
      } catch {
        end("deleted");
      }
    }, 1000);
    function end(event: "deleted" | "archived"): void {
      clearInterval(timer);
      res.end(`event: ${event}\ndata: {}\n\n`);
    }
    res.on("close", () => clearInterval(timer));
  }
}

function decode(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    throw failure(2, "Bad path");
  }
}
function text(body: Json): string {
  if (typeof body.text !== "string") throw failure(2, "text is required");
  return body.text;
}
async function readBody(req: IncomingMessage): Promise<Json> {
  if (!/^application\/json\b/.test(req.headers["content-type"] ?? ""))
    throw failure(2, "Send application/json");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > BODY_LIMIT) throw failure(2, "Body too large");
    chunks.push(chunk as Buffer);
  }
  let value: unknown;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw failure(2, "Body is not JSON");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw failure(2, "Body must be a JSON object");
  return value as Json;
}
function serveStatic(path: string, res: ServerResponse): void {
  if (path.startsWith("/vendor/")) {
    const vendor = vendorFile(path);
    if (vendor === null) throw new NotFound(path);
    return sendStatic(res, vendor.type, vendor.body);
  }
  const type = STATIC[path];
  const file = type === undefined ? "index.html" : path.slice(1);
  sendStatic(res, type ?? "text/html; charset=utf-8", readFileSync(new URL(file, staticDir)));
}
function sendStatic(res: ServerResponse, type: string, body: Buffer): void {
  res.writeHead(200, {
    "content-type": type,
    "cache-control": "no-store",
    "content-security-policy":
      "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  });
  res.end(body);
}
function reply(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(JSON.stringify(body ?? null));
}
function errorStatus(error: unknown): [number, { error: string }] {
  if (error instanceof Forbidden) return [403, { error: "forbidden" }];
  if (error instanceof NotFound) return [404, { error: "not found" }];
  if (error instanceof WebAuthnError) return [400, { error: `passkey: ${error.message}` }];
  const code = (error as Failure).exitCode;
  if (typeof code === "number")
    return [code === 4 ? 409 : 400, { error: (error as Error).message }];
  return [500, { error: "internal error" }];
}

// Starts the window on 127.0.0.1; resolves once listening. Each connection is held paused
// until its other end is checked, then handed to the HTTP server.
export async function startWeb(
  dir: string,
  config: WebConfig,
  options: WebOptions = {},
): Promise<WebServer> {
  const allow = options.allowPeer ?? platformPeerCheck(options.peerUid ?? 0);
  const http = createServer(createWebHandler(dir, config, options));
  // The net server owns the listening socket. Track even peers still being checked
  // so an open SSE stream or a slow peer lookup cannot hold the port during handoff.
  const connections = new Set<Socket>();
  const server = createNetServer({ pauseOnConnect: true }, (socket) => {
    connections.add(socket);
    socket.once("close", () => connections.delete(socket));
    const { remotePort, localPort } = socket;
    void (async () => {
      let ok = false;
      try {
        ok =
          remotePort !== undefined &&
          localPort !== undefined &&
          (await allow(remotePort, localPort));
      } catch {
        ok = false;
      }
      if (!ok || socket.destroyed) {
        socket.destroy();
        return;
      }
      http.emit("connection", socket);
      socket.resume();
    })();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, "127.0.0.1", () => resolve());
  });
  return {
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const socket of connections) socket.destroy();
      }),
  };
}
export type WebServer = { port: number; close: () => Promise<void> };

const runLsof: Runner = (file, args) =>
  new Promise((resolve) => {
    execFile(file, args, { timeout: 5000, encoding: "utf8" }, (error, stdout) => {
      const code = (error as { code?: unknown } | null)?.code;
      resolve({ status: error === null ? 0 : typeof code === "number" ? code : -1, stdout });
    });
  });

// Linux: the other end must be owned by the given uid (tailscaled runs as root), read from
// /proc/net/tcp. macOS: the other end must not be a process of the user's own uid (lsof).
function platformPeerCheck(uid: number): PeerCheck {
  if (process.platform === "linux") return (remote, local) => peerUid(remote, local) === uid;
  if (process.platform === "darwin") {
    const self = process.getuid!();
    return async (remote, local) => (await macPeerOwner(remote, local, self, runLsof)) === "other";
  }
  throw failure(5, "casm web checks who connects and runs on Linux and macOS only");
}
