import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { atomicWrite, failure } from "../state.ts";
import type { Proof } from "./human.ts";
import { validateReadRoot } from "./read-safety.ts";
import { appendEvents, projectPath, readConfig, type ProjectConfig } from "./store.ts";

type Operation =
  | { action: "list" }
  | { action: "remove"; alias: string }
  | { action: "set"; alias: string; path: string; expiresAt: number };

export function readPathOperation(input: Record<string, unknown>): Operation {
  const { action, alias, path, expiresAt } = input;
  if (action === "list") return { action };
  if (typeof alias !== "string" || !/^[a-z][a-z0-9_-]{0,31}$/.test(alias))
    throw failure(2, "許可枠の名前は英小文字から始まる英小文字・数字・ハイフン・下線の1〜32字です");
  if (action === "remove") return { action, alias };
  if (action !== "set" || typeof path !== "string" || !path.startsWith("/"))
    throw failure(2, "登録にはディレクトリの絶対パスが必要です");
  if (alias === "shared") throw failure(2, "shared は旧設定専用の名前です");
  if (
    typeof expiresAt !== "number" ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= Date.now() ||
    !Number.isFinite(new Date(expiresAt).getTime())
  )
    throw failure(2, "期限には未来の日時を指定してください");
  return { action, alias, path, expiresAt };
}

export function readPathVersion(config: ProjectConfig) {
  return {
    projectId: config.projectId,
    revision: config.revision,
    readPathsRevision: config.readPathsRevision ?? 0,
  };
}

function listing(config: ProjectConfig) {
  const paths = Object.entries(config.allowedReadPaths ?? {}).map(
    ([alias, { path, expiresAt }]) => ({ alias, path, expiresAt: expiresAt as number | null }),
  );
  if (config.sharedReadRoot)
    paths.push({
      alias: "shared",
      path: join(homedir(), ".local/state/shared-tmp", config.sharedReadRoot),
      expiresAt: null,
    });
  return { paths, revision: config.readPathsRevision ?? 0 };
}

// Never probe a requested directory before the person signs, even for an error message.
export function manageReadPaths(
  dir: string,
  name: string,
  operation: Operation,
  proof: Proof,
  expected: ReturnType<typeof readPathVersion>,
) {
  if (proof.assurance !== "tty" && proof.assurance !== "passkey")
    throw failure(13, "端末または passkey で本人確認してください");
  function current() {
    const config = readConfig(dir, name);
    if (
      config.projectId !== expected.projectId ||
      config.revision !== expected.revision ||
      (config.readPathsRevision ?? 0) !== expected.readPathsRevision
    )
      throw failure(4, "許可枠の設定が変わりました。一覧を再取得してください");
    return config;
  }
  if (operation.action === "list") return listing(current());
  const { action, alias } = operation;
  let next: ProjectConfig;
  appendEvents(
    dir,
    name,
    () => {
      const config = current();
      const paths = { ...config.allowedReadPaths };
      const readPathsRevision = expected.readPathsRevision + 1;
      next = { ...config, readPathsRevision, allowedReadPaths: paths };
      const event = {
        ...proof,
        kind: "read-path.changed",
        origin: "human" as const,
        action,
        alias,
        readPathsRevision,
      };
      if (operation.action === "remove") {
        if (alias === "shared" ? !config.sharedReadRoot : !Object.hasOwn(paths, alias))
          throw failure(2, "この名前の許可枠はありません");
        if (alias === "shared") delete next.sharedReadRoot;
        else delete paths[alias];
        return [event];
      }
      // A pending passkey prompt can outlive the requested expiry.
      readPathOperation(operation);
      const { path, expiresAt } = operation;
      const problem = validateReadRoot(dir, path);
      if (problem) throw failure(2, problem);
      const id = randomUUID();
      paths[alias] = { path, expiresAt, id };
      return [{ ...event, id, expiresAt }];
    },
    () =>
      atomicWrite(
        join(projectPath(dir, name), "project.json"),
        JSON.stringify(next, null, 2) + "\n",
      ),
  );
  return listing(next!);
}
