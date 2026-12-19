import { decideDiscard, discardSnapshot } from "../discard.ts";
import { pendingDiscard } from "../discard-state.ts";
import { holdReason, recordHold } from "../hold.ts";
import { manageReadPaths, readPathOperation, readPathVersion } from "../read-paths.ts";
import { recordTaintClear, taintClearReason, taintToClear } from "../taint-clear.ts";
import { webUpgrade } from "./upgrade.ts";
import { controlQueue, queueAction } from "../reroute.ts";
import { changeMessage } from "../queue-control.ts";
import { turnAsides } from "./asides.ts";
import { changedMessages, detailOnly, watchQueue } from "./queue.ts";
// casm web: the person's window onto the projects on this machine, served on 127.0.0.1 behind
// Tailscale Serve. Reads go through the same functions as inbox and thread read; the person's
// word goes through recordMessage/recordAnswer/recordClose, with a passkey for answers and closes.
import { inheritedPlan, approveDelivery, deliveryPlan, prepareDelivery } from "../delivery.ts";
import { readFileSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import {
  hubRuntime,
  prepareRestart,
  restartStatus,
  startHub,
  systemStatus,
  webStaticHash,
} from "../runtime.ts";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { failure, keyedLockHeld } from "../../state.ts";
import type { Failure, FailureWait } from "../../state.ts";
import {
  attachmentIds,
  FILE_BYTES,
  filesOf,
  rasterMime,
  shelfBytes,
  shelfEntries,
  retiredShots,
  readShelfFile,
  stageAttachment,
} from "../files.ts";
import {
  checkAnswerText,
  checkClose,
  findCard,
  recordAnswer,
  recordClose,
  recordMessage,
  recordTarget,
} from "../human.ts";
import { deleteTopic, topicSnapshot, topicEntries } from "../memory.ts";
import { verifyConfig, verifyOf, verifyWaitOf } from "../verify.ts";
import { holdUnprepared } from "../decision-ready.ts";
import { markAutomaticDeliveries, settleRechecks } from "../auto-delivery.ts";
import { pendingSummary } from "../thread-state.ts";
import type { ThreadView } from "../types.ts";
import { projectDiagnostics } from "../diagnostics.ts";
import { recordRenew } from "../coordinator.ts";
import {
  decisionsOf,
  deliveryAutomation,
  decisionPolicy,
  isOpen,
  takesText,
} from "../derive.ts";
import { inboxJson, threadEvents, threadListJson } from "../render.ts";
import { cliDefault, listModels } from "../../models.ts";
import { getAdapter } from "../../adapters/index.ts";
import type { CliDefault, ModelCatalog } from "../../models.ts";
import {
  archiveProject,
  unarchiveProject,
  deleteProject,
  initProject,
  checkCard,
  checkCoordinatorChoice,
  checkName,
  checkThread,
  COORD,
  listProjects,
  projectPath,
  readConfig,
  requireActiveProject,
  readEvents,
  setCoordinator,
  setPolicy,
  checkPolicy,
  policyOf,
} from "../store.ts";
import { projectMessages } from "../queue-view.ts";
import { allThreads, threadView, recordLookup } from "../thread.ts";
import { checkRequest, Forbidden } from "./auth.ts";
import { buildWeb, ensureWebBuild } from "./build.ts";
import { Challenges, signedChallenge } from "./challenges.ts";
import type { Bound } from "./challenges.ts";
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
import {
  addSubscription,
  listSubscriptions,
  pushDiagnostic,
  PushForbidden,
  PushGone,
  removeSubscription,
  sendPush,
  vapidKeys,
  vapidPublicKey,
} from "./push.ts";
import { eventPage, postPlace } from "./history.ts";
import { streamLive } from "./live.ts";
import { macPeerOwner, peerUid } from "./peer.ts";
import type { Runner } from "./peer.ts";
import { verifyAssertion, verifyRegistration, WebAuthnError } from "./webauthn.ts";
import type { Expected } from "./webauthn.ts";
import type {
  AssertionCredential,
  ChallengeResponse,
  CredentialDescriptor,
  EnrollOptionsResponse,
  InboxResponse,
  ModelsResponse,
  RegistrationCredential,
  QueueChangeResponse,
  QueueActionResponse,
  ThreadResponse,
} from "./types.ts";

export type {
  AssertionCredential,
  ChallengeResponse,
  EnrollOptionsResponse,
  InboxResponse,
  RegistrationCredential,
  ThreadResponse,
} from "./types.ts";

const BODY_LIMIT = 64 * 1024;
// Served from the source tree at fixed paths: the service worker must sit at the root to cover
// the whole window, and the Home Screen reads the manifest and icon by these names.
const PWA_FILES: Record<string, { file: string; type: string }> = {
  "/sw.js": { file: "sw.js", type: "text/javascript; charset=utf-8" },
  "/manifest.webmanifest": { file: "manifest.webmanifest", type: "application/manifest+json" },
  "/apple-touch-icon.png": { file: "apple-touch-icon.png", type: "image/png" },
  "/icon-512.png": { file: "icon-512.png", type: "image/png" },
};
const staticSource = join(import.meta.dirname, "static");
const MODELS_TTL_MS = 10 * 60 * 1000;

class NotFound extends Error {}
type Json = Record<string, unknown>;
function historyPage(
  projection: ReturnType<typeof projectMessages>,
  all: ReturnType<typeof readEvents>,
  thread: string,
  query: URLSearchParams,
  lookup: ReturnType<typeof recordLookup>,
) {
  const rows = threadEvents(all, thread);
  const raw = eventPage(
    query.get("detail") === "1"
      ? rows
      : rows.filter((e) => !projection.index.withdrawn.has(e.seq) && !detailOnly(e)),
    query,
  );
  const asides = turnAsides(raw.events, rows, lookup);
  const page = {
    ...raw,
    events: raw.events.map((e) => (e.kind === "message" ? projection.message(e) : e)),
    cursor: all.at(-1)?.seq ?? 0,
    ...(Object.keys(asides).length > 0 && { asides }),
    ...(query.has("afterSeq") && {
      queueUpdates: changedMessages(all, Number(query.get("afterSeq")), projection.index)
        .filter((e) => e.thread === thread)
        .map(projection.message),
    }),
  };
  if (page.olderBefore === undefined) return page;
  const refs = new Set(page.events.map((e) => e.replyTo).filter((n) => typeof n === "number"));
  if (!refs.size) return page;
  const replySources = Object.fromEntries(
    all
      .filter((e) => refs.has(e.seq) && e.thread)
      .map((e) => [
        e.seq,
        { thread: e.thread!, label: String(e.text ?? e.question ?? "").slice(0, 200) },
      ]),
  );
  return { ...page, replySources };
}

type Context = { query: URLSearchParams; login: string; body: Json; res: ServerResponse };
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
  env?: NodeJS.ProcessEnv;
  outdir?: string;
  // Replaces the CLIs' model lists (tests); their defaults are read from env.
  listModels?: typeof listModels;
};

function messageOptions(body: Json, coord = false) {
  if (body.workResult !== undefined && (coord || typeof body.workResult !== "number"))
    throw failure(2, "Expected a numeric workResult for a worker");
  if (body.replyTo != null && typeof body.replyTo !== "number")
    throw failure(2, "Expected a numeric replyTo");
  if (coord && body.interrupt !== undefined && typeof body.interrupt !== "boolean")
    throw failure(2, "Expected a boolean interrupt");
  return {
    ...(body.workResult === undefined ? {} : { workResult: body.workResult }),
    ...(body.replyTo == null ? {} : { replyTo: body.replyTo }),
    ...(body.attachments === undefined ? {} : { attachments: attachmentIds(body.attachments) }),
    interrupt: coord && body.interrupt === true,
  };
}

// What a card answer carries: an option, the person's own words, or both (one at the least).
function cardReply(body: Json): { option: number | null; text: string | null } {
  const { option, text } = body;
  if (option != null && (typeof option !== "number" || !Number.isInteger(option) || option < 1))
    throw failure(2, "option must be a number from 1");
  if (text != null && typeof text !== "string") throw failure(2, "text must be a string");
  const words = typeof text === "string" && text !== "" ? checkAnswerText(text) : null;
  const chosen = typeof option === "number" ? option : null;
  if (chosen === null && words === null) throw failure(2, "Answer with an option or text");
  return { option: chosen, text: words };
}

export async function createWebHandler(
  dir: string,
  config: WebConfig,
  options: WebOptions = {},
): Promise<(req: IncomingMessage, res: ServerResponse) => void> {
  async function loadAssets(build: typeof buildWeb) {
    const { dir: buildDir, assets: manifest } = await build(options);
    return {
      indexHtml: readFileSync(join(buildDir, "index.html")),
      assets: new Map(
        Object.entries(manifest).map(([path, type]) => [
          path,
          { type, body: readFileSync(join(buildDir, path.slice(1))) },
        ]),
      ),
    };
  }
  let staticHash = webStaticHash(options.sourceRoot);
  let current = await loadAssets(ensureWebBuild);
  const upgrades = webUpgrade(
    dir,
    () => /data-revision="([a-f0-9]{40,64})"/.exec(current.indexHtml.toString())?.[1] ?? null,
    options.sourceRoot,
    options.env,
  );
  let rebuilding: Promise<void> | undefined;
  let previous: typeof current | undefined;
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
  const allowCredentials = (): CredentialDescriptor[] =>
    listCredentials(dir).map((c) => ({ type: "public-key", id: c.id }));

  // Verifies an assertion against a live challenge of the expected kind; returns its bound value.
  const approve = <K extends Bound["kind"]>(
    body: Json,
    kind: K,
    beforeVerify?: (bound: Extract<Bound, { kind: K }>) => void,
  ): { bound: Extract<Bound, { kind: K }>; challenge: string; proof: Json } => {
    const credential = body.credential as
      | { id?: unknown; response?: Partial<Record<keyof AssertionCredential["response"], unknown>> }
      | undefined;
    const response = credential?.response ?? {};
    const fields = ["clientDataJSON", "authenticatorData", "signature"] as const;
    if (typeof credential?.id !== "string" || fields.some((f) => typeof response[f] !== "string"))
      throw failure(
        2,
        kind === "project.create"
          ? "作成にはパスキーでの確認が必要です"
          : "A passkey assertion is required",
      );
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
    const outstanding = [
      ...new Set(
        views.flatMap((v) =>
          v.delivery ? [v.delivery.label] : v.cloneOutstanding ? [v.cloneOutstanding] : [],
        ),
      ),
    ];
    return {
      name,
      // Only when there is something: the project rows keep their earlier shape otherwise.
      ...(outstanding.length > 0 && { outstanding }),
      threads: threads.length,
      open: threads.filter((v) => v.state !== "done").length,
      cards: views.reduce((n, v) => n + v.cards.filter(isOpen).length, 0),
      working: views.filter((v) => v.state === "working").length,
    };
  }

  // Each CLI's model list, fetched on first use and kept for MODELS_TTL_MS; a CLI that is missing
  // or fails gives an empty list (the window still takes a typed id).
  const modelEnv = options.env ?? process.env;
  const lister = options.listModels ?? listModels;
  const modelLists = new Map<string, { at: number; list: Promise<ModelCatalog> }>();
  const clock = options.now ?? Date.now;
  const modelsOf = (agent: string): Promise<ModelCatalog> => {
    const cached = modelLists.get(agent);
    if (cached && clock() - cached.at < MODELS_TTL_MS) return cached.list;
    const list = lister(agent, modelEnv).catch((): ModelCatalog => ({ models: [] }));
    modelLists.set(agent, { at: clock(), list });
    return list;
  };
  const models = async (): Promise<ModelsResponse> => {
    const agents = ["claude", "codex", "agy"] as const;
    const lists = await Promise.all(agents.map(modelsOf));
    return {
      agents: agents.map((agent, i) => {
        const { models: list, default: named } = lists[i]!;
        // The CLI's own answer (codex) comes first; otherwise its settings, or null for unknown.
        const fallback: CliDefault = named ?? cliDefault(agent, modelEnv);
        // agy settings name the model by its display name; show the id when the list has it.
        const id = list.find((m) => m.label === fallback.model || m.id === fallback.model)?.id;
        return {
          agent,
          models: list,
          efforts: [...getAdapter(agent).capabilities.efforts],
          default: { ...fallback, model: id ?? fallback.model },
        };
      }),
    };
  };
  function approveCreation(body: Json) {
    try {
      return approve(body, "project.create", (request) => {
        for (const key of [
          "name",
          "repo",
          "coordinator",
          "coordinatorModel",
          "coordinatorEffort",
          "agents",
          "proposalId",
        ] as const)
          if (body[key] !== undefined && JSON.stringify(body[key]) !== JSON.stringify(request[key]))
            throw failure(2, "作成内容がパスキーの確認時と異なります。もう一度やり直してください");
      });
    } catch (error) {
      if (error instanceof WebAuthnError)
        throw failure(2, "パスキーを確認できませんでした。もう一度作成をお試しください");
      throw error;
    }
  }

  function projectCreation(input: Json) {
    if (typeof input.name !== "string") throw failure(2, "プロジェクト名を入力してください");
    try {
      checkName(input.name);
    } catch {
      throw failure(
        2,
        "プロジェクト名は半角の小文字英数字で始め、小文字英数字とハイフンで40文字以内にしてください",
      );
    }
    if (input.name === "help") throw failure(2, "プロジェクト名に「help」は使えません");
    const creation = creationOptions(dir, config, input);
    const model = input.coordinatorModel ?? "";
    const effort = input.coordinatorEffort ?? "";
    if (typeof model !== "string") throw failure(2, "モデル名は文字列で入力してください");
    if (typeof effort !== "string") throw failure(2, "調整役の effort を選び直してください");
    try {
      checkCoordinatorChoice({
        agent: creation.coordinator,
        ...(model && { model }),
        ...(effort && { effort }),
      });
    } catch {
      const efforts = getAdapter(creation.coordinator).capabilities.efforts;
      if (effort && !efforts.includes(effort))
        throw failure(
          2,
          efforts.length
            ? `調整役の effort は ${efforts.join("、")} から選んでください`
            : "この調整役では effort を指定できません",
        );
      throw failure(2, "半角英数字で始まる100文字以内のモデル ID を入力してください");
    }
    return {
      ...creation,
      ...(model && { coordinatorModel: model }),
      ...(effort && { coordinatorEffort: effort }),
    };
  }
  function pendingReasons(p: string, events: ReturnType<typeof readEvents>, views: ThreadView[]) {
    let diagnostics: ReturnType<typeof projectDiagnostics> | undefined;
    return (view: ThreadView) => {
      diagnostics ??= projectDiagnostics(dir, p, events, views);
      return pendingSummary(view, diagnostics.threads[view.thread]?.block);
    };
  }
  function readyDecisions(
    p: string,
    events: ReturnType<typeof readEvents>,
    config: ReturnType<typeof readConfig>,
    views: ThreadView[],
    pending = pendingReasons(p, events, views),
  ) {
    const wait = hubRuntime(dir)?.sshWait;
    return holdUnprepared(
      decisionsOf(
        events,
        views,
        decisionPolicy(config, events),
        wait?.state.locked
          ? { operations: wait.operations[p] ?? [], command: wait.state.command }
          : null,
        pending,
      ),
      events,
      views,
      config,
    );
  }
  const system = () => systemStatus(dir, options.sourceRoot);
  const routes: Route[] = [
    {
      method: "GET",
      pattern: /^\/api\/p\/([^/]+)\/(decisions(?:\/summary)?)$/,
      run: ([name, resource]) => {
        const p = project(name!);
        const events = readEvents(dir, p);
        const config = readConfig(dir, p);
        const views = allThreads(dir, p, events);
        const result = readyDecisions(p, events, config, views);
        return resource === "decisions/summary"
          ? { counts: result.counts, cursor: result.cursor }
          : result;
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/p\/([^/]+)\/policy$/,
      run: ([name]) => policyOf(readConfig(dir, name!)),
    },
    {
      method: "POST",
      pattern: /^\/api\/p\/([^/]+)\/policy-challenge$/,
      run: ([name], { body }) => {
        const projectConfig = requireActiveProject(dir, name!);
        const policy = checkPolicy(body);
        return issue({
          kind: "policy",
          project: name!,
          projectId: projectConfig.projectId,
          revision: projectConfig.revision,
          policyRevision: projectConfig.policyRevision ?? 0,
          policy,
        });
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/p\/([^/]+)\/policy$/,
      run: ([name], { body, login }) => {
        const { bound, challenge, proof } = approve(body, "policy", (candidate) => {
          if (candidate.project !== name)
            throw new WebAuthnError("challenge was issued for another project");
        });
        consume(challenge);
        return setPolicy(
          dir,
          name!,
          bound.policy,
          { ...proof, assurance: "passkey", by: login },
          bound,
        );
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/p\/([^/]+)\/read-paths-challenge$/,
      run: ([name], { body }) => {
        const version = readPathVersion(readConfig(dir, name!));
        const operation = readPathOperation(body);
        if (body.revision !== undefined && body.revision !== version.readPathsRevision)
          throw failure(4, "許可枠の設定が変わりました。一覧を再取得してください");
        return issue({ kind: "read-paths", project: name!, operation, ...version });
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/p\/([^/]+)\/read-paths$/,
      run: ([name], { body, login }) => {
        const { bound, challenge, proof } = approve(body, "read-paths", (candidate) => {
          if (candidate.project !== name)
            throw new WebAuthnError("challenge was issued for another project");
        });
        consume(challenge);
        return manageReadPaths(
          dir,
          name!,
          bound.operation,
          { ...proof, assurance: "passkey", by: login },
          bound,
        );
      },
    },
    { method: "GET", pattern: /^\/api\/system$/, run: system },
    {
      method: "GET",
      pattern: /^\/api\/push$/,
      run: () => ({ publicKey: vapidPublicKey(dir), devices: listSubscriptions(dir).length }),
    },
    {
      method: "POST",
      pattern: /^\/api\/push\/subscribe$/,
      run: (_match, { body }) => {
        addSubscription(dir, body as Parameters<typeof addSubscription>[1]);
        return { devices: listSubscriptions(dir).length };
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/push\/unsubscribe$/,
      run: (_match, { body }) => ({ removed: removeSubscription(dir, body.endpoint) }),
    },
    {
      method: "POST",
      pattern: /^\/api\/push\/test$/,
      run: async (_match, { body }) => {
        const subscription = listSubscriptions(dir).find((s) => s.endpoint === body.endpoint);
        if (!subscription) throw failure(2, "この端末の通知は登録されていません");
        try {
          await sendPush(vapidKeys(dir), subscription, {
            title: "casm",
            body: "通知のテストです",
            url: publicOrigin(config) + "/",
            tag: "test",
          });
        } catch (error) {
          process.stderr.write(`casm web push test: ${pushDiagnostic(error)}\n`);
          if (error instanceof PushGone || error instanceof PushForbidden) {
            removeSubscription(dir, subscription.endpoint);
            throw failure(2, "この端末の通知は無効になっていました。もう一度オンにしてください");
          }
          throw failure(1, "テスト通知を送れませんでした");
        }
        return { sent: true };
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/system\/hub\/start-challenge$/,
      run: () => {
        if (keyedLockHeld(dir, "casm-hub") || system().hub.running)
          throw failure(4, "hub は起動中です");
        return issue({ kind: "hub.start" });
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/system\/hub\/start$/,
      run: async (_, { body }) => {
        const { challenge } = approve(body, "hub.start");
        consume(challenge);
        if (keyedLockHeld(dir, "upgrade")) throw failure(4, "更新中です");
        await startHub(dir, options.env);
        return { ok: true };
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/p\/([^/]+)\/coordinator\/renew-challenge$/,
      run: ([name], { body }) => {
        const p = name!;
        requireActiveProject(dir, p);
        const view = threadView(dir, p, COORD);
        if (!view.casmId || view.state !== "failed" || body.casmId !== view.casmId)
          throw failure(4, "調整役の状態が変わりました");
        return issue({ kind: "coordinator.renew", project: p, casmId: view.casmId });
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/p\/([^/]+)\/coordinator\/renew$/,
      run: ([name], { body, login }) => {
        const { bound, challenge, proof } = approve(body, "coordinator.renew", (candidate) => {
          if (candidate.project !== name)
            throw new WebAuthnError("challenge was issued for another project");
        });
        consume(challenge);
        return recordRenew(
          dir,
          options.env ?? process.env,
          bound.project,
          { ...proof, assurance: "passkey", by: login },
          bound.casmId,
        );
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/system\/upgrade$/,
      run: () => ({ job: upgrades.status() }),
    },
    {
      method: "POST",
      pattern: /^\/api\/system\/upgrade-check$/,
      run: (_, { body }) => {
        if (Object.keys(body).length) throw failure(2, "Unexpected parameters");
        return upgrades.check();
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/system\/upgrade-challenge$/,
      run: async (_, { body }) => {
        if (Object.keys(body).some((k) => k !== "to")) throw failure(2, "Unexpected parameters");
        const { from, to, web, hub, reason, needed } = await upgrades.check();
        if (!web || reason || !needed || body.to !== to)
          throw failure(4, reason || "更新対象が変わりました。再確認してください");
        const opId = randomUUID();
        return { ...issue({ kind: "system.upgrade", plan: { from, to, web, hub }, opId }), opId };
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/system\/upgrade$/,
      run: (_, { body }) => {
        if (Object.keys(body).some((k) => k !== "opId" && k !== "credential"))
          throw failure(2, "Unexpected parameters");
        const { bound, challenge } = approve(body, "system.upgrade", (candidate) => {
          if (body.opId !== candidate.opId)
            throw new WebAuthnError("challenge was issued for another upgrade");
        });
        consume(challenge);
        upgrades.start(bound.plan, bound.opId);
        return { opId: bound.opId };
      },
    },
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
        if (keyedLockHeld(dir, "upgrade")) throw failure(4, "更新中です");
        const { generation } = system()[target];
        if (body.generation !== undefined && generation !== body.generation)
          throw failure(4, "稼働状態が変わりました。再確認してください");
        if (!generation) throw failure(4, "サービスは停止中です");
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
        if (keyedLockHeld(dir, "upgrade")) throw failure(4, "更新中です");
        const request = prepareRestart(dir, target, generation, opId);
        res.once("finish", () => request.dispatch());
        res.once("close", () => {
          if (!res.writableFinished) request.dispatch(true);
        });
        return { ok: true, opId, target, mode: request.mode };
      },
    },
    { method: "GET", pattern: /^\/api\/models$/, run: models },
    {
      method: "POST",
      pattern: /^\/api\/p\/([^/]+)\/coordinator-challenge$/,
      run: ([name], { body }) => {
        const p = project(name!);
        const choice = {
          agent: body.agent as string,
          ...(body.model == null || body.model === "" ? {} : { model: body.model as string }),
          ...(body.effort == null || body.effort === "" ? {} : { effort: body.effort as string }),
        };
        const agent = checkCoordinatorChoice(choice);
        return issue({
          kind: "coordinator.switch",
          project: p,
          agent,
          model: choice.model ?? null,
          effort: choice.effort ?? null,
        });
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/p\/([^/]+)\/coordinator$/,
      run: ([name], { body }) => {
        const { bound, challenge } = approve(body, "coordinator.switch");
        if (bound.project !== name)
          throw new WebAuthnError("challenge was issued for another project");
        consume(challenge);
        const next = setCoordinator(
          dir,
          bound.project,
          {
            agent: bound.agent,
            ...(bound.model === null ? {} : { model: bound.model }),
            ...(bound.effort === null ? {} : { effort: bound.effort }),
          },
          "human",
        );
        return {
          agent: next.coordinator,
          model: next.coordinatorModel ?? null,
          effort: next.coordinatorEffort ?? null,
        };
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/projects$/,
      run: () =>
        listProjects(dir).map((name) => {
          const { threads, open, cards, outstanding } = summary(name);
          return { name, threads, open, cards, ...(outstanding && { outstanding }) };
        }),
    },
    {
      method: "GET",
      pattern: /^\/api\/p\/([^/]+)\/inbox$/,
      run: ([name]): InboxResponse => {
        const p = project(name!);
        const metadata = readConfig(dir, p);
        const all = readEvents(dir, p);
        const threads = allThreads(dir, p, all);
        const policy = decisionPolicy(metadata, all);
        const mode = policy.delivery.mode;
        const authorized = policy.authorized;
        const pending = pendingReasons(p, all, threads);
        // Only reviewed deliveries can be jump targets. Keep their IDs on the
        // same snapshot as the conversation, even when a stale gate remains.
        const candidates = new Set(
          threads
            .filter((view) => view.delivery?.review && view.delivery.owner === "人")
            .map((view) => view.thread),
        );
        // One decision list labels what the hub takes in alone and counts what needs the person.
        const decided = readyDecisions(p, all, metadata, threads, pending);
        const approvalThreads = candidates.size
          ? decided.items.flatMap((item) =>
              item.kind === "delivery" &&
              !item.recheck &&
              item.thread &&
              candidates.has(item.thread)
                ? [item.thread]
                : [],
            )
          : undefined;
        // The conversation shows a recheck exactly where the decision list does.
        settleRechecks(all, threads, metadata);
        for (const view of threads) {
          if (!view.delivery || metadata.archivedAt) continue;
          view.delivery.automation = deliveryAutomation(
            all,
            view,
            mode,
            authorized,
            mode === "auto" && verifyOf(all, view.thread)?.state === "running",
            pending,
          );
        }
        if (!metadata.archivedAt) markAutomaticDeliveries(all, threads, metadata, decided);
        return {
          ...(metadata.archivedAt && {
            archived: { projectId: metadata.projectId, revision: metadata.revision },
          }),
          ...inboxJson(threads, all),
          ...(approvalThreads && { approvalThreads }),
          hub: { running: keyedLockHeld(dir, "casm-hub") },
          coordinator: {
            agent: metadata.coordinator,
            model: metadata.coordinatorModel ?? null,
            effort: metadata.coordinatorEffort ?? null,
          },
        };
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/p\/([^/]+)\/diagnostics$/,
      run: ([name]) => projectDiagnostics(dir, name!),
    },
    {
      method: "GET",
      pattern: /^\/api\/p\/([^/]+)\/threads$/,
      run: ([name]) => {
        const p = project(name!);
        const events = readEvents(dir, p);
        const settings = readConfig(dir, p);
        const list = settleRechecks(events, allThreads(dir, p, events), settings);
        if (!settings.archivedAt)
          markAutomaticDeliveries(
            events,
            list,
            settings,
            readyDecisions(p, events, settings, list),
          );
        return threadListJson(list);
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/p\/([^/]+)\/posts\/([1-9]\d{0,14})$/,
      run: ([name, seq]) => {
        const place = postPlace(readEvents(dir, project(name!)), Number(seq));
        if (!place) throw new NotFound(seq);
        return place;
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/p\/([^/]+)\/threads\/([^/]+)\/events$/,
      run: ([name, thread], { query }) => {
        const p = project(name!);
        const all = readEvents(dir, p);
        const lookup = recordLookup(dir);
        return historyPage(
          projectMessages(dir, p, all, lookup),
          all,
          checkThread(thread!),
          query,
          lookup,
        );
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/p\/([^/]+)\/threads\/([^/]+)$/,
      run: async ([name, thread], { query }): Promise<ThreadResponse> => {
        const p = project(name!);
        checkThread(thread!);
        const all = readEvents(dir, p);
        const lookup = recordLookup(dir);
        const projection = projectMessages(dir, p, all, lookup);
        const view = projection.messages(projection.view(thread!));
        if (thread !== COORD && view.createdSeq === null) throw new NotFound(thread);
        return {
          view,
          ...historyPage(projection, all, thread!, query, lookup),
          ...(query.size > 0 &&
            view.state === "done" && {
              closedVerdict: String(
                all.findLast((e) => e.thread === thread && e.kind === "thread.closed")?.verdict ??
                  "",
              ),
            }),
          diff: await threadDiff(dir, view),
          // The hub's check of the branch, and the pictures the thread put on the shelf.
          verify: verifyOf(all, thread!),
          verifyWaiting: (verifyWaitOf(all, thread!)?.reason as string | undefined) ?? null,
          verifyCommand: verifyConfig(readConfig(dir, p))?.command.join(" ") ?? null,
          images: filesOf(all, thread!).filter((path) => IMAGE.test(path)),
        };
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/p\/([^/]+)\/memory$/,
      run: ([name]) => {
        const p = project(name!);
        return { topics: topicEntries(dir, p, readEvents(dir, p)) };
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/p\/([^/]+)\/memory\/([^/]+)$/,
      rawPath: true,
      run: ([name, slug]) => {
        const p = project(decode(name!));
        const topic = decode(slug!);
        const snapshot = topicSnapshot(dir, p, topic, readEvents(dir, p));
        if (!snapshot) throw new NotFound(topic);
        return snapshot;
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/p\/([^/]+)\/memory\/([^/]+)\/delete-challenge$/,
      run: ([name, slug], { body }) => {
        const p = project(name!);
        requireActiveProject(dir, p);
        const snapshot = topicSnapshot(dir, p, slug!, readEvents(dir, p));
        if (!snapshot) throw new NotFound(slug!);
        if (body.version !== snapshot.version)
          throw failure(2, "記憶が更新されました。内容を確認し直してください。");
        return issue({
          kind: "memory.delete",
          project: p,
          topic: slug!,
          version: snapshot.version,
        });
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/p\/([^/]+)\/memory\/([^/]+)\/delete$/,
      run: ([name, slug], { body, login }) => {
        const { bound, challenge, proof } = approve(body, "memory.delete", (candidate) => {
          if (candidate.project !== name || candidate.topic !== slug)
            throw new WebAuthnError("challenge was issued for another topic");
        });
        consume(challenge);
        deleteTopic(dir, bound.project, bound.topic, {
          ...proof,
          assurance: "passkey",
          by: login,
          version: bound.version,
        });
        return { topic: bound.topic };
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/p\/([^/]+)\/attachments\/copy$/,
      run: ([name], { body }) => {
        const p = project(name!);
        if (typeof body.path !== "string") throw failure(2, "Shelf path required");
        const data = shelfBytes(dir, p, body.path);
        if (data === null) throw new NotFound(body.path);
        return { attachment: stageAttachment(dir, p, body.path, data) };
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/p\/([^/]+)\/files$/,
      run: ([name]) => {
        const p = project(name!);
        const events = readEvents(dir, p);
        const retired = [...retiredShots(events)].map(([path, e]) => [path, e.commit]);
        return {
          files: shelfEntries(dir, p, events),
          ...(retired.length && { retired: Object.fromEntries(retired) }),
        };
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/p\/([^/]+)\/files\/(.+)$/,
      rawPath: true,
      run: ([name, path]) => {
        const p = project(decode(name!));
        const relativePath = decodeShelfPath(path!);
        const file = readShelfFile(dir, p, relativePath);
        if (file === null) throw new NotFound(relativePath);
        return file;
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/p\/([^/]+)\/threads\/([^/]+)\/messages\/action-challenge$/,
      run: ([name, thread], { body }) => {
        const p = project(name!);
        return issue({
          kind: "queue.action",
          project: p,
          projectId: readConfig(dir, p).projectId,
          thread: checkThread(thread!),
          input: queueAction(body.action, body.seqs, body.waitDelivery),
        });
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/p\/([^/]+)\/threads\/([^/]+)\/messages\/action$/,
      run: ([name, thread], { login, body }): QueueActionResponse => {
        const p = project(name!);
        const { bound, challenge, proof } = approve(body, "queue.action", (candidate) => {
          if (candidate.project !== p || candidate.thread !== thread)
            throw new WebAuthnError("challenge was issued for another thread");
        });
        consume(challenge);
        return controlQueue(
          dir,
          p,
          bound.thread,
          bound.input,
          { ...proof, assurance: "passkey", by: login },
          bound.projectId,
        );
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/p\/([^/]+)\/threads\/([^/]+)\/messages\/(\d+)\/(withdraw|promote)$/,
      run: ([name, thread, seq, action], { login }): QueueChangeResponse =>
        changeMessage(
          dir,
          project(name!),
          checkThread(thread!),
          Number(seq),
          action as "withdraw" | "promote",
          login,
        ),
    },
    {
      method: "GET",
      pattern: /^\/api\/p\/([^/]+)\/threads\/([^/]+)\/messages\/(\d+)$/,
      run: ([name, thread, seq]) => {
        const all = readEvents(dir, project(name!));
        const id = checkThread(thread!);
        const original = all.find(
          (e) => e.kind === "message" && e.thread === id && e.seq === Number(seq),
        );
        if (!original) throw new NotFound(seq);
        return { message: projectMessages(dir, name!, all, recordLookup(dir)).message(original) };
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
      pattern: /^\/api\/p\/([^/]+)\/threads\/([^/]+)\/hold-challenge$/,
      run: ([name, thread], { body }) => {
        const p = project(name!);
        const id = checkThread(thread!, false);
        // Setting a hold is signed too: a same-host process reaching the page through Tailscale
        // Serve passes the tailnet checks, and must not stop automatic delivery in the person's name.
        if (body.hold === true)
          return issue({
            kind: "hold.set",
            project: p,
            projectId: readConfig(dir, p).projectId,
            thread: id,
            reason: holdReason(body.reason) ?? null,
          });
        const held = threadView(dir, p, id).deliveryHold;
        if (!held || body.seq !== held.seq) throw failure(4, "納品前確認の指定が変わりました");
        return issue({
          kind: "hold.release",
          project: p,
          projectId: readConfig(dir, p).projectId,
          thread: id,
          seq: held.seq,
        });
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/p\/([^/]+)\/threads\/([^/]+)\/hold$/,
      run: ([name, thread], { login, body }) => {
        const p = project(name!);
        if (body.hold === true) {
          const { bound, challenge, proof } = approve(body, "hold.set", (candidate) => {
            if (candidate.project !== p || candidate.thread !== thread)
              throw new WebAuthnError("challenge was issued for another thread");
          });
          consume(challenge);
          const event = recordHold(
            dir,
            p,
            bound.thread,
            true,
            bound.reason ?? undefined,
            { ...proof, assurance: "passkey", by: login },
            bound,
          );
          return { seq: event.seq, hold: true };
        }
        if (body.hold !== false) throw failure(2, "Expected a boolean hold");
        const { bound, challenge, proof } = approve(body, "hold.release", (candidate) => {
          if (candidate.project !== p || candidate.thread !== thread)
            throw new WebAuthnError("challenge was issued for another thread");
        });
        consume(challenge);
        const event = recordHold(
          dir,
          p,
          bound.thread,
          false,
          undefined,
          { ...proof, assurance: "passkey", by: login },
          bound,
        );
        return { seq: event.seq, hold: false };
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/p\/([^/]+)\/threads\/([^/]+)\/taint-clear-challenge$/,
      run: ([name, thread], { body }) => {
        const p = project(name!);
        const id = checkThread(thread!, false);
        // Bound to the newest mark the page showed: a mark arriving before the passkey refuses.
        const found = taintToClear(readEvents(dir, p), id);
        if (body.through !== found.through)
          throw failure(4, "外部参照の印が変わりました。画面を読み直してから取り消してください");
        return issue({
          kind: "taint.clear",
          project: p,
          projectId: readConfig(dir, p).projectId,
          thread: id,
          through: found.through,
          reason: taintClearReason(body.reason),
        });
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/p\/([^/]+)\/threads\/([^/]+)\/taint-clear$/,
      run: ([name, thread], { login, body }) => {
        const p = project(name!);
        const { bound, challenge, proof } = approve(body, "taint.clear", (candidate) => {
          if (candidate.project !== p || candidate.thread !== thread)
            throw new WebAuthnError("challenge was issued for another thread");
        });
        consume(challenge);
        const event = recordTaintClear(
          dir,
          p,
          bound.thread,
          bound.reason,
          { ...proof, assurance: "passkey", by: login },
          bound,
        );
        return { seq: event.seq, through: event.through };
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
      run: ([name, cardId], { body }): ChallengeResponse => {
        const p = project(name!);
        checkCard(cardId!);
        const card = findCard(readEvents(dir, p), cardId!);
        const { option, text } = cardReply(body);
        if (option !== null && option > card.options.length)
          throw failure(2, `Option out of range: ${option}`);
        if (text !== null && !takesText(card))
          throw failure(2, "This card takes an option number only");
        const challenge = challenges.issue({
          kind: "card",
          project: p,
          card: cardId!,
          option,
          text,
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
        // A card about a step that can be undone is answered like a message: the tailnet login
        // is enough. Only an irreversible one needs the passkey.
        if (body.credential === undefined) {
          const { option, text } = cardReply(body);
          return recordAnswer(
            dir,
            p,
            cardId!,
            option === null ? null : String(option),
            { assurance: "tailnet", by: login },
            (card) => {
              if (card.irreversible) throw failure(2, "This card needs a passkey");
              if (body.cardSha256 !== undefined && body.cardSha256 !== card.cardSha256)
                throw failure(2, "The card changed; answer again");
            },
            text,
          );
        }
        const { bound, challenge, proof } = approve(body, "card");
        if (bound.project !== p || bound.card !== cardId)
          throw new WebAuthnError("challenge was issued for another card");
        return recordAnswer(
          dir,
          p,
          cardId!,
          bound.option === null ? null : String(bound.option),
          { assurance: "passkey", by: login, ...proof },
          (card) => {
            if (card.cardSha256 !== bound.cardSha256)
              throw failure(2, "The card changed after the challenge; answer again");
            if (!challenges.consume(challenge)) throw failure(2, "The challenge was already used");
          },
          // Older challenges bound no words.
          bound.text ?? null,
        );
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/p\/([^/]+)\/threads\/([^/]+)\/discard((?:-challenge|-reject)?)$/,
      run: ([name, id, action], { login, body }) => {
        const p = project(name!);
        const thread = id!;
        checkThread(thread, false);
        const { projectId } = readConfig(dir, p);
        const item = pendingDiscard(readEvents(dir, p), thread);
        if (!item || item.kind !== "discard.proposed") throw failure(4, "閉じる案がありません");
        if (action) {
          if (body.proposal !== item.seq) throw failure(4, "閉じる案が変わりました");
          if (action === "-reject")
            return { seq: decideDiscard(dir, p, thread, item.seq, false,
              { assurance: "tailnet", by: login }, options.env).seq };
          return issue({ kind: "discard", project: p, projectId, thread, proposal: item.seq,
            head: String(item.head), remote: discardSnapshot(dir, p, item, options.env) });
        }
        const { bound, challenge, proof } = approve(body, "discard", (candidate) => {
          if (candidate.project !== p || candidate.projectId !== projectId ||
              candidate.thread !== thread || candidate.proposal !== item.seq || candidate.head !== item.head)
            throw new WebAuthnError("閉じる案が変わりました");
        });
        consume(challenge);
        return { seq: decideDiscard(dir, p, thread, item.seq, true,
          { ...proof, assurance: "passkey", by: login }, options.env, bound.remote).seq };
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/p\/([^/]+)\/threads\/([^/]+)\/close-challenge$/,
      run: ([name, thread], { body }): ChallengeResponse => {
        const p = project(name!);
        const verdict = body.verdict === undefined || body.verdict === null ? null : body.verdict;
        if (verdict !== null && typeof verdict !== "string") throw failure(2, "Bad verdict");
        checkClose(thread!, verdict ?? undefined);
        if (body.merge !== undefined && typeof body.merge !== "boolean")
          throw failure(2, "Expected boolean merge");
        const view = threadView(dir, p, thread!);
        if (body.merge === true || ((verdict === null || verdict === "adopted") && view.branch)) {
          if (verdict !== null && verdict !== "adopted")
            throw failure(2, "A delivery requires the adopted verdict");
          if (body.targetRef !== undefined)
            throw failure(2, "Use thread target for intermediate integration");
          const plan = body.planId
            ? deliveryPlan(dir, p, thread!, options.env)
            : prepareDelivery(dir, p, thread!, options.env);
          if (
            body.planId !== undefined &&
            body.planId !== plan.id &&
            (typeof body.planId !== "string" ||
              !inheritedPlan(dir, p, thread!, body.planId, plan, options.env))
          )
            throw failure(4, "納品案が変わりました");
          const delivery = threadView(dir, p, thread!).delivery;
          return {
            ...(delivery?.head === plan.head &&
              delivery.syncedHeads && { syncedHeads: delivery.syncedHeads }),
            ...(delivery?.recheck && { recheck: delivery.recheck }),
            ...issue({ kind: "close", project: p, thread: thread!, verdict: "adopted", plan }),
            plan,
          };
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
        const { bound, challenge, proof } = approve(body, "close", (candidate) => {
          if (candidate.project !== p || candidate.thread !== thread)
            throw new WebAuthnError("challenge was issued for another thread");
        });
        consume(challenge);
        const evidence = { assurance: "passkey" as const, by: login, ...proof };
        const event = bound.plan
          ? approveDelivery(dir, p, thread!, bound.plan, evidence, options.env)
          : recordClose(dir, p, thread!, bound.verdict ?? undefined, evidence);
        return { seq: event.seq, ...(bound.plan && { planId: bound.plan.id }) };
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
          reposConfigured: Boolean(config.repos?.length || config.repoRoots?.length),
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
        const creation = projectCreation(proposal ?? body);
        if (listProjects(dir, "all").includes(creation.name))
          throw failure(2, "同じ名前のプロジェクトがあります。別の名前を指定してください");
        return issue({ kind: "project.create", ...creation, proposalId: proposal?.id ?? null });
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/projects\/create$/,
      run: (_match, { body }) => {
        const { bound, challenge } = approveCreation(body);
        const creation = projectCreation(bound);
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
      run: (_match, { body }): EnrollOptionsResponse => {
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
          | {
              id?: unknown;
              response?: Partial<Record<keyof RegistrationCredential["response"], unknown>>;
            }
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
    const contentPath =
      method === "GET" && /^\/api\/p\/[^/]+\/(?:memory|files|shelf)\//.test(rawPath);
    const memoryPost = method === "POST" && /^\/api\/p\/[^/]+\/memory\//.test(rawPath);
    const path =
      contentPath || memoryPost ? rawPath : new URL(target, "http://casm.invalid").pathname;
    if (method === "GET" && path === "/api/events") return streamSystem(res);
    if (target.startsWith("/assets/") && target.split("?", 1)[0] !== path) throw new NotFound(path);
    if (method === "GET" && !path.startsWith("/api/")) {
      if (path === "/" || path === "/enroll") {
        const hash = webStaticHash(options.sourceRoot);
        if (hash !== staticHash && !keyedLockHeld(dir, "upgrade")) {
          // A source deletion can change the hash without advancing the newest input mtime.
          rebuilding ??= loadAssets(buildWeb)
            .then((next) => {
              previous = current;
              current = next;
              staticHash = hash;
            })
            .finally(() => {
              rebuilding = undefined;
            });
          await rebuilding;
        }
        return sendStatic(res, "text/html; charset=utf-8", current.indexHtml);
      }
      const pwa = Object.hasOwn(PWA_FILES, path) ? PWA_FILES[path]! : undefined;
      if (pwa) return sendStatic(res, pwa.type, readFileSync(join(staticSource, pwa.file)));
      const asset = current.assets.get(path) ?? previous?.assets.get(path);
      if (asset === undefined) throw new NotFound(path);
      return sendStatic(res, asset.type, asset.body, "private, max-age=31536000, immutable");
    }
    const shelf = /^\/api\/p\/([^/]+)\/shelf\/(.+)$/.exec(path);
    if (method === "GET" && shelf !== null)
      return serveShelf(dir, project(decode(shelf[1]!)), decodeShelfPath(shelf[2]!), res);
    const upload = /^\/api\/p\/([^/]+)\/attachments\/upload$/.exec(path);
    if (method === "POST" && upload) {
      const p = project(decode(upload[1]!));
      const name = new URL(target, "http://casm.invalid").searchParams.get("name");
      if (!name || name.length > 512)
        throw failure(2, "A filename of 1–512 characters is required");
      if (req.headers["content-type"] !== "application/octet-stream")
        throw failure(2, "Send application/octet-stream");
      return reply(res, 200, {
        attachment: stageAttachment(dir, p, name, await readBytes(req, FILE_BYTES)),
      });
    }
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
      const result = await route.run(route.rawPath ? parts : parts.map(decode), {
        query: new URL(target, "http://casm.invalid").searchParams,
        login,
        body,
        res,
      });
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
    // The Hub records SSH waiting in its runtime state, independently of the ledger.
    const sshWait = () => {
      const wait = hubRuntime(dir)?.sshWait;
      return wait?.state.locked && Object.hasOwn(wait.operations, name)
        ? JSON.stringify([wait.state.command, wait.operations[name]])
        : "";
    };
    let last = size();
    let all = readEvents(dir, name);
    const queueChanges = watchQueue(dir, name, all);
    let lastSsh = sshWait();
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
        const metadata = readConfig(dir, name);
        if (metadata.projectId !== initial.projectId) return end("deleted");
        if (metadata.archivedAt !== undefined || metadata.revision !== initial.revision)
          return end("archived");
        const now = size();
        const ssh = sshWait();
        if (now !== last) all = readEvents(dir, name);
        const changes = queueChanges(all, now !== last);
        if (changes) res.write(`event: queue\ndata: ${JSON.stringify(changes)}\n\n`);
        if (changes || now !== last || ssh !== lastSsh) {
          last = now;
          lastSsh = ssh;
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
  const data = await readBytes(req, BODY_LIMIT);
  let value: unknown;
  try {
    value = JSON.parse(data.toString("utf8"));
  } catch {
    throw failure(2, "Body is not JSON");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw failure(2, "Body must be a JSON object");
  return value as Json;
}
async function readBytes(req: IncomingMessage, limit: number): Promise<Buffer> {
  if (Number(req.headers["content-length"]) > limit) throw failure(2, "Body too large");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += (chunk as Buffer).length;
    if (size > limit) throw failure(2, "Body too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks, size);
}
function decodeShelfPath(raw: string) {
  return raw
    .split("/")
    .map((part) => {
      const segment = decode(part);
      if (segment.includes("/") || segment.includes("\\") || segment === "..")
        throw failure(2, "Invalid shelf path");
      return segment;
    })
    .join("/");
}
const IMAGE = /\.(png|jpe?g|webp|gif)$/i;
function serveShelf(dir: string, project: string, path: string, res: ServerResponse): void {
  const data = shelfBytes(dir, project, path);
  if (data === null) throw new NotFound(path);
  const image = rasterMime(path, data);
  const name = path.split("/").at(-1)!;
  const fallback = name.replace(/[^A-Za-z0-9._-]/g, "_");
  const filename =
    'filename="' +
    fallback +
    '"' +
    (fallback === name ? "" : "; filename*=UTF-8''" + encodeURIComponent(name));
  res.writeHead(200, {
    "content-type": image ?? "application/octet-stream",
    "content-disposition": (image ? "inline; " : "attachment; ") + filename,
    "x-content-type-options": "nosniff",
    "content-security-policy": "sandbox; default-src 'none'",
    "cache-control": "no-store",
  });
  res.end(data);
}
function sendStatic(
  res: ServerResponse,
  type: string,
  body: Buffer,
  cacheControl = "no-store",
): void {
  res.writeHead(200, {
    "content-type": type,
    "cache-control": cacheControl,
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
function errorStatus(error: unknown): [number, { error: string; wait?: FailureWait }] {
  if (error instanceof Forbidden) return [403, { error: "forbidden" }];
  if (error instanceof NotFound) return [404, { error: "not found" }];
  if (error instanceof WebAuthnError) return [400, { error: `passkey: ${error.message}` }];
  const code = (error as Failure).exitCode;
  if (typeof code === "number") {
    // A held session clears by itself; the window retries and words it without the handle.
    const wait = (error as Failure).wait ?? ((error as Failure).lock ? "busy" : undefined);
    return [code === 4 ? 409 : 400, { error: (error as Error).message, ...(wait && { wait }) }];
  }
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
  const http = createServer(await createWebHandler(dir, config, options));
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
