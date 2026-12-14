import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { findRecord, saveRecord } from "../../src/state.ts";
import { createWorktree, snapshot } from "../../src/worktree.ts";
import { shelfRoot } from "../../src/project/files.ts";
import { recordAnswer } from "../../src/project/human.ts";
import { verifyKey } from "../../src/project/verify.ts";
import { append, initProject, setVerify } from "../../src/project/store.ts";
import { initGitRepo, parentRecord } from "../helpers.ts";

export const questions = "t-0000000a";
export const review = "t-0000000b";

export function seed(dir: string, repo: string) {
  mkdirSync(repo);
  initGitRepo(repo, process.env);
  initProject(dir, { name: "demo", repo });
  const verify = { command: ["pnpm", "test"] };
  setVerify(dir, "demo", verify);

  function thread(id: string, title: string) {
    const handle = parentRecord(dir, null, "codex");
    const record = findRecord(dir, handle)!;
    append(dir, "demo", {
      kind: "thread.created",
      origin: "human",
      agent: "codex",
      thread: id,
      casmId: record.casmId,
      handle,
      title,
    });
    return record;
  }
  function work(id: string, title: string, file: string, content: string) {
    const record = thread(id, title);
    record.mode = "worktree";
    record.worktree = createWorktree(dir, repo, record.casmId, process.env);
    writeFileSync(join(record.worktree.path, file), content);
    snapshot(record, process.env);
    if (record.worktree.error) throw new Error(record.worktree.error);
    saveRecord(dir, record);
    return { casmId: record.casmId, head: record.worktree.head };
  }
  thread("coord", "調整役");
  const proposal = work(questions, "配色の相談", "proposal.txt", "choose a palette\n");
  const palette = work(review, "配色の変更", "palette.txt", "ocean blue\n");

  function ask(id: string, casmId: string, question: string) {
    return append(dir, "demo", {
      kind: "ask",
      origin: "agent",
      thread: id,
      casmId,
      turn: 1,
      question,
      options: [
        { label: "青", consequence: "海の色を使う" },
        { label: "白", consequence: "白地にする" },
      ],
      recommended: 0,
    });
  }
  const previous = ask(questions, proposal.casmId, "背景の色は？");
  recordAnswer(dir, "demo", `c-${previous.seq}`, "2", { assurance: "tty" });
  ask(review, palette.casmId, "試作の色は？");
  const reviewTurn = { thread: review, casmId: palette.casmId, turn: 2 };
  append(dir, "demo", { ...reviewTurn, kind: "state", origin: "agent", state: "review_ready" });
  append(dir, "demo", { ...reviewTurn, kind: "turn.finished", origin: "hub", status: "done" });
  append(dir, "demo", {
    kind: "thread.reviewed",
    thread: review,
    origin: "agent",
    from: "coord",
    head: palette.head,
    checks: "報告・テストを確認",
  });
  ask(questions, proposal.casmId, "見出しの色は？");

  const coord = { thread: "coord", origin: "agent" } as const;
  append(dir, "demo", {
    ...coord,
    kind: "reply",
    text: "**配色案**\n\n[仕様書](https://example.org/spec) / [無効なリンク](javascript:void(0))",
  });
  append(dir, "demo", {
    ...coord,
    kind: "reply",
    text:
      "長い出力の例\n\n```\n" +
      "x".repeat(400) +
      "\n```\n\n| 列 |\n|---|\n| " +
      "長いセル".repeat(80) +
      " |",
  });
  append(dir, "demo", {
    ...coord,
    kind: "message",
    vouched: true,
    from: "codex:local",
    text: "手元で確認しました",
  });
  const check = { thread: "coord", origin: "hub", about: review } as const;
  const started = append(dir, "demo", {
    ...check,
    kind: "verify.started",
    commit: palette.head,
    command: verify.command.join(" "),
    commandKey: verifyKey(verify),
  });
  append(dir, "demo", {
    ...check,
    kind: "verify.finished",
    started: started.seq,
    ok: true,
    exitCode: 0,
  });

  const shelf = join(shelfRoot(dir, "demo"), review);
  // casm stores shelf files owner-only and refuses to serve any other mode.
  mkdirSync(join(shelf, "shots"), { recursive: true, mode: 0o700 });
  writeFileSync(join(shelf, "notes.txt"), "確認メモ\n", { mode: 0o600 });
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgSDkBAAGUAS3P+bxAAAAAAElFTkSuQmCC",
    "base64",
  );
  writeFileSync(join(shelf, "shots", "palette.png"), png, { mode: 0o600 });
  for (const path of ["notes.txt", "shots/palette.png"]) {
    append(dir, "demo", { kind: "file.put", origin: "agent", thread: review, path });
  }
}
