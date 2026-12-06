// casm web: the person's window onto the projects on this machine, served on 127.0.0.1 behind
// Tailscale Serve. Reads go through the same functions as inbox and thread read; the person's
// word goes through recordMessage/recordAnswer/recordClose, with a passkey for answers and closes.
import { readFileSync, statSync } from "node:fs";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import type { AddressInfo } from "node:net";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { failure, keyedLockHeld } from "../../state.ts";
import type { Failure } from "../../state.ts";
import { filesOf, listShelf, shelfPath, shelfRoot } from "../files.ts";
import { verifyConfig, verifyOf } from "../verify.ts";
import type { VerifyView } from "../verify.ts";
import { isOpen } from "../derive.ts";
import type { ThreadView } from "../derive.ts";
import { adoptionTarget } from "../adopt.ts";
import type { Adoption } from "../adopt.ts";
import {
  adoptOpen,
  checkClose,
  findCard,
  recordAnswer,
  recordClose,
  recordMessage,
} from "../human.ts";
import { indexText, topics } from "../memory.ts";
import { inboxJson, threadEvents, threadListJson } from "../render.ts";
import type { InboxJson } from "../render.ts";
import {
  checkCard,
  checkName,
  checkThread,
  COORD,
  listProjects,
  projectPath,
  readConfig,
  readEvents,
} from "../store.ts";
import type { Event } from "../store.ts";
import { allThreads, threadView } from "../thread.ts";
import { checkRequest, Forbidden } from "./auth.ts";
import { Challenges, signedChallenge } from "./challenges.ts";
import type { Bound } from "./challenges.ts";
import { publicOrigin } from "./config.ts";
import type { WebConfig } from "./config.ts";
import {
  addCredential,
  consumeEnrollToken,
  enrollTokenLive,
  listCredentials,
  updateSignCount,
} from "./credentials.ts";
import { threadDiff } from "./diff.ts";
import type { ThreadDiff } from "./diff.ts";
import { vendorFile } from "./vendor.ts";
import { macPeerOwner, peerUid } from "./peer.ts";
import type { Runner } from "./peer.ts";
import { verifyAssertion, verifyRegistration, WebAuthnError } from "./webauthn.ts";
import type { Assertion, Expected, Registration } from "./webauthn.ts";

const BODY_LIMIT = 64 * 1024;
const STATIC: Record<string, string> = {
  "/app.js": "text/javascript; charset=utf-8",
  "/style.css": "text/css; charset=utf-8",
};
const staticDir = new URL("./static/", import.meta.url);

class NotFound extends Error {}
type Json = Record<string, unknown>;
type Context = { login: string; body: Json };
type Route = {
  method: "GET" | "POST";
  pattern: RegExp;
  run: (match: string[], context: Context) => unknown;
};

export type PeerCheck = (remotePort: number, localPort: number) => boolean | Promise<boolean>;
export type WebOptions = {
  // Linux: only connections whose socket belongs to this uid are served (tailscaled runs as root).
  peerUid?: number;
  // Replaces the platform check (tests).
  allowPeer?: PeerCheck;
  now?: () => number;
};

export type InboxResponse = InboxJson & { hub: { running: boolean } };
export type ThreadResponse = {
  view: ThreadView;
  events: Event[];
  diff: ThreadDiff;
  verify: VerifyView | null;
  verifyCommand: string | null;
  images: string[];
};

type CredentialDescriptor = { type: "public-key"; id: string };
export type ChallengeResponse = {
  challenge: string;
  rpId: string;
  allowCredentials: CredentialDescriptor[];
};
export type EnrollOptionsResponse = {
  challenge: string;
  rp: { id: string; name: string };
  user: { id: string; name: string; displayName: string };
  pubKeyCredParams: { type: "public-key"; alg: number }[];
  authenticatorSelection: { residentKey: "preferred"; userVerification: "required" };
  attestation: "none";
  excludeCredentials: CredentialDescriptor[];
};
export type AssertionCredential = { id: string; response: Omit<Assertion, "id"> };
export type RegistrationCredential = { id: string; response: Omit<Registration, "id"> };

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
  const allowCredentials = (): CredentialDescriptor[] =>
    listCredentials(dir).map((c) => ({ type: "public-key", id: c.id }));

  // Verifies an assertion against a live challenge of the expected kind; returns its bound value.
  const approve = <K extends Bound["kind"]>(
    body: Json,
    kind: K,
  ): { bound: Extract<Bound, { kind: K }>; challenge: string; proof: Json } => {
    const credential = body.credential as
      | { id?: unknown; response?: Partial<Record<keyof AssertionCredential["response"], unknown>> }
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

  const routes: Route[] = [
    {
      method: "GET",
      pattern: /^\/api\/projects$/,
      run: () =>
        listProjects(dir).map((name) => {
          const threads = allThreads(dir, name).filter((v) => v.role === "thread");
          return {
            name,
            threads: threads.length,
            open: threads.filter((v) => v.state !== "done").length,
            cards: allThreads(dir, name).reduce((n, v) => n + v.cards.filter(isOpen).length, 0),
          };
        }),
    },
    {
      method: "GET",
      pattern: /^\/api\/p\/([^/]+)\/inbox$/,
      run: ([name]): InboxResponse => {
        const p = project(name!);
        return {
          ...inboxJson(allThreads(dir, p), readEvents(dir, p)),
          hub: { running: keyedLockHeld(dir, "casm-hub") },
        };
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
      run: ([name, thread]): ThreadResponse => {
        const p = project(name!);
        checkThread(thread!);
        const view = threadView(dir, p, thread!);
        const all = readEvents(dir, p);
        return {
          view,
          events: threadEvents(all, thread!),
          diff: threadDiff(dir, view),
          // The hub's check of the branch, and the pictures the thread put on the shelf.
          verify: verifyOf(all, thread!),
          verifyCommand: verifyConfig(readConfig(dir, p))?.command.join(" ") ?? null,
          images: filesOf(all, thread!)
            .filter((path) => IMAGE.test(path))
            .map((path) => `${thread}/${path}`),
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
      pattern: /^\/api\/p\/([^/]+)\/files$/,
      run: ([name]) => ({ files: listShelf(dir, project(name!)) }),
    },
    {
      method: "POST",
      pattern: /^\/api\/p\/([^/]+)\/say$/,
      run: ([name], { login, body }) => {
        const event = recordMessage(dir, project(name!), COORD, text(body), {
          assurance: "tailnet",
          by: login,
        });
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
        const event = recordMessage(dir, p, thread!, text(body), {
          assurance: "tailnet",
          by: login,
        });
        return { seq: event.seq };
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/p\/([^/]+)\/cards\/([^/]+)\/challenge$/,
      run: ([name, cardId], { body }): ChallengeResponse => {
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
      run: ([name, thread], { body }): ChallengeResponse => {
        const p = project(name!);
        const verdict = body.verdict === undefined || body.verdict === null ? null : body.verdict;
        if (verdict !== null && typeof verdict !== "string") throw failure(2, "Bad verdict");
        const merge = body.merge === true;
        checkClose(thread!, verdict ?? undefined, merge);
        const view = threadView(dir, p, thread!);
        // Refuse before the person signs when the merge cannot happen.
        if (merge) adoptionTarget(dir, view);
        const challenge = challenges.issue({
          kind: "close",
          project: p,
          thread: thread!,
          verdict,
          merge,
        });
        return { challenge, rpId: config.host, allowCredentials: allowCredentials() };
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/p\/([^/]+)\/threads\/([^/]+)\/close$/,
      run: ([name, thread], { login, body }) => {
        const p = project(name!);
        checkThread(thread!);
        const { bound, challenge, proof } = approve(body, "close");
        if (bound.project !== p || bound.thread !== thread)
          throw new WebAuthnError("challenge was issued for another thread");
        let merged: Adoption | undefined;
        if (bound.merge) {
          // The challenge is used up before the merge, so one signature merges at most once.
          if (!challenges.consume(challenge)) throw failure(2, "The challenge was already used");
          merged = adoptOpen(dir, p, thread!);
        }
        const event = recordClose(
          dir,
          p,
          thread!,
          bound.verdict ?? undefined,
          {
            assurance: "passkey",
            by: login,
            ...proof,
            ...(merged === undefined ? {} : { merged }),
          },
          () => {
            if (!bound.merge && !challenges.consume(challenge))
              throw failure(2, "The challenge was already used");
          },
        );
        return { seq: event.seq, ...(merged === undefined ? {} : { merged }) };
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
    const path = new URL(req.url ?? "/", "http://casm.invalid").pathname;
    if (method === "GET" && !path.startsWith("/api/")) return serveStatic(path, res);
    const shelf = /^\/api\/p\/([^/]+)\/shelf\/(.+)$/.exec(path);
    if (method === "GET" && shelf !== null)
      return serveShelfImage(dir, project(decode(shelf[1]!)), decode(shelf[2]!), res);
    const events = /^\/api\/p\/([^/]+)\/events$/.exec(path);
    if (method === "GET" && events !== null) return stream(project(decode(events[1]!)), res);
    for (const route of routes) {
      if (route.method !== method) continue;
      const match = route.pattern.exec(path);
      if (match === null) continue;
      const body = method === "POST" ? await readBody(req) : {};
      const result = route.run(match.slice(1).map(decode), { login, body });
      return reply(res, 200, result);
    }
    throw new NotFound(path);
  }

  function stream(name: string, res: ServerResponse): void {
    const ledger = join(projectPath(dir, name), "events.jsonl");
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
      const now = size();
      if (now !== last) {
        last = now;
        res.write(`event: changed\ndata: ${now}\n\n`);
      } else if (beats % 15 === 0) res.write(": keepalive\n\n");
    }, 1000);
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
// Pictures on the shelf (screenshots a thread put there), raster formats only: no SVG, which can
// carry script.
const IMAGE = /\.(png|jpe?g|webp|gif)$/i;
const IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};
function serveShelfImage(dir: string, name: string, path: string, res: ServerResponse): void {
  const safe = shelfPath(path);
  if (safe === null || !IMAGE.test(safe)) throw new NotFound(path);
  let body: Buffer;
  try {
    body = readFileSync(join(shelfRoot(dir, name), safe));
  } catch {
    throw new NotFound(path);
  }
  sendStatic(res, IMAGE_TYPES[safe.split(".").pop()!.toLowerCase()]!, body);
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
  if (typeof code === "number") return [400, { error: (error as Error).message }];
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
  const server = createNetServer({ pauseOnConnect: true }, (socket) => {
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
        http.closeAllConnections();
        server.close(() => resolve());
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
