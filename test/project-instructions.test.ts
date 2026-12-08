import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  MAX_PROJECT_INSTRUCTIONS,
  loadProjectInstructions,
  takeUnseen,
} from "../src/project/project-instructions.ts";
import { readConfig, setInstructions } from "../src/project/store.ts";
import { newThread } from "../src/project/thread.ts";
import { resume, wait } from "../src/run.ts";
import { projectBox } from "./project-helpers.ts";

function writeCommon(home: string, lines: string[]): void {
  mkdirSync(join(home, ".config", "casm"), { recursive: true });
  writeFileSync(join(home, ".config", "casm", "project-instructions.txt"), `${lines.join("\n")}\n`);
}

test("project instructions join the common list and the project's own, in that order", async () => {
  const box = projectBox();
  try {
    const own = join(box.root, "own.md");
    writeFileSync(own, "プロジェクトの指示");
    writeCommon(box.root, ["# common", "", "https://example.test/common.md"]);
    setInstructions(box.dir, "demo", [own]);
    const fetcher = async (url: string): Promise<string> => `共通の指示 ${url}`;
    const loaded = (await loadProjectInstructions(box.dir, "demo", box.env, fetcher))!;
    assert.match(loaded.text, /^\[casm project\] プロジェクトの指示。/);
    const common = loaded.text.indexOf("共通の指示 https://example.test/common.md");
    const project = loaded.text.indexOf("プロジェクトの指示\n</document>");
    assert.ok(common > 0 && project > common, loaded.text);

    setInstructions(box.dir, "demo", []);
    assert.equal(readConfig(box.dir, "demo").instructions, undefined);
    writeCommon(box.root, []);
    assert.equal(await loadProjectInstructions(box.dir, "demo", box.env, fetcher), null);
  } finally {
    box.cleanup();
  }
});

test("a source that cannot be read falls back to its last copy and says so", async () => {
  const box = projectBox();
  try {
    writeCommon(box.root, ["https://example.test/common.md"]);
    let online = true;
    const fetcher = async (): Promise<string> => {
      if (!online) throw new Error("offline");
      return "版 1";
    };
    const first = (await loadProjectInstructions(box.dir, "demo", box.env, fetcher))!;
    assert.doesNotMatch(first.text, /読めなかった/);
    online = false;
    const offline = (await loadProjectInstructions(box.dir, "demo", box.env, fetcher))!;
    assert.match(offline.text, /版 1/);
    assert.match(offline.text, /今回読めなかった。前回の写し/);
  } finally {
    box.cleanup();
  }
});

test("instructions past the size limit are left out with a note", async () => {
  const box = projectBox();
  try {
    const big = join(box.root, "big.md");
    writeFileSync(big, "あ".repeat(MAX_PROJECT_INSTRUCTIONS));
    setInstructions(box.dir, "demo", [big]);
    const loaded = (await loadProjectInstructions(box.dir, "demo", box.env))!;
    assert.match(loaded.text, /バイトを超えたため載せていない/);
    assert.ok(Buffer.byteLength(loaded.text) < 1000);
  } finally {
    box.cleanup();
  }
});

test("takeUnseen reports each version once per session", () => {
  const box = projectBox();
  try {
    assert.equal(takeUnseen(box.dir, "demo", "a", "h1"), true);
    assert.equal(takeUnseen(box.dir, "demo", "a", "h1"), false);
    assert.equal(takeUnseen(box.dir, "demo", "b", "h1"), true);
    assert.equal(takeUnseen(box.dir, "demo", "a", "h2"), true);
  } finally {
    box.cleanup();
  }
});

test("claude threads get the current instructions on every turn", async () => {
  const box = projectBox();
  try {
    box.setResult("ok");
    const own = join(box.root, "own.md");
    writeFileSync(own, "版 1 の指示");
    setInstructions(box.dir, "demo", [own]);
    const created = await newThread(box.dir, box.env, {
      project: "demo",
      agent: "claude",
      brief: "x",
      origin: "human",
      mode: "read-only",
    });
    await wait(created.handle, 10, box.dir);
    const system = (index: number): string => {
      const args = box.logs()[index]!.args;
      return args[args.indexOf("--append-system-prompt") + 1]!;
    };
    assert.match(system(0), /\[casm project\] この worker はプロジェクトのスレッドである。/);
    assert.match(system(0), /版 1 の指示/);
    writeFileSync(own, "版 2 の指示");
    await resume(created.handle, "more", 30, box.env, box.dir);
    assert.match(system(1), /版 2 の指示/);
    assert.doesNotMatch(system(1), /版 1 の指示/);
  } finally {
    box.cleanup();
  }
});

test("agy threads get the instructions again only when they changed", async () => {
  const box = projectBox();
  try {
    box.setResult("ok");
    const own = join(box.root, "own.md");
    writeFileSync(own, "版 1 の指示");
    setInstructions(box.dir, "demo", [own]);
    const created = await newThread(box.dir, box.env, {
      project: "demo",
      agent: "agy",
      brief: "x",
      origin: "human",
      mode: "read-only",
    });
    await wait(created.handle, 10, box.dir);
    const argsOf = (index: number): string => box.logs()[index]!.args.join("\n");
    assert.match(argsOf(0), /版 1 の指示/);
    await resume(created.handle, "unchanged", 30, box.env, box.dir);
    assert.doesNotMatch(argsOf(1), /版 1 の指示/);
    writeFileSync(own, "版 2 の指示");
    await resume(created.handle, "changed", 30, box.env, box.dir);
    assert.match(argsOf(2), /版 2 の指示/);
  } finally {
    box.cleanup();
  }
});

test("project instructions is the person's to set; reading is open", async () => {
  const box = projectBox();
  const saved = process.env.XDG_STATE_HOME;
  try {
    const { main } = await import("../src/cli.ts");
    process.env.XDG_STATE_HOME = dirname(box.dir);
    assert.equal(await main(["project", "instructions", "demo", "--", "/tmp/rules.md"]), 13);
    assert.equal(await main(["project", "instructions", "demo"]), 0);
    assert.equal(await main(["project", "instructions", "demo", "--", "relative.md"]), 2);
    assert.equal(
      readFileSync(join(box.dir, "projects", "demo", "project.json"), "utf8").includes(
        "instructions",
      ),
      false,
    );
  } finally {
    if (saved === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = saved;
    box.cleanup();
  }
});
