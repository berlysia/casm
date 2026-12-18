import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { projectAppendix } from "../src/project/instructions.ts";
import {
  MAX_PROJECT_INSTRUCTIONS,
  loadProjectInstructions,
} from "../src/project/project-instructions.ts";
import { readConfig, setInstructions } from "../src/project/store.ts";
import { newThread } from "../src/project/thread.ts";
import { cancel, resume, start, wait } from "../src/run.ts";
import { until } from "./helpers.ts";
import { projectBox, settle } from "./project-helpers.ts";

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
    assert.match(loaded, /^\[casm project\] プロジェクトの指示。/);
    const common = loaded.indexOf("共通の指示 https://example.test/common.md");
    const project = loaded.indexOf("プロジェクトの指示\n</document>");
    assert.ok(common > 0 && project > common, loaded);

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
    assert.doesNotMatch(first, /読めなかった/);
    online = false;
    const offline = (await loadProjectInstructions(box.dir, "demo", box.env, fetcher))!;
    assert.match(offline, /版 1/);
    assert.match(offline, /今回読めなかった。前回の写し/);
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
    assert.match(loaded, /バイトを超えたため載せていない/);
    assert.ok(Buffer.byteLength(loaded) < 1000);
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
  const box = projectBox({ CASM_LOCK_SETTLE_MS: "2000" });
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
    assert.match(argsOf(2), /この worker はプロジェクトのスレッドである/);
    setInstructions(box.dir, "demo", []);
    await resume(created.handle, "removed", 30, box.env, box.dir);
    assert.match(argsOf(3), /この worker はプロジェクトのスレッドである/);
    assert.doesNotMatch(argsOf(3), /版 2 の指示/);
  } finally {
    box.cleanup();
  }
});

test("opencode redelivers the full role after a worker-only change without project sources", async () => {
  const box = projectBox({ CASM_LOCK_SETTLE_MS: "2000" });
  try {
    box.setResult("ok");
    const config = join(box.root, ".config", "casm");
    mkdirSync(config, { recursive: true });
    const role = join(config, "worker-instructions.md");
    writeFileSync(role, "worker v1");
    const created = await newThread(box.dir, box.env, {
      project: "demo",
      agent: "opencode",
      model: "opencode-go/test",
      brief: "x",
      origin: "human",
      mode: "read-only",
    });
    await settle(box.dir);
    const prompt = (index: number): string => box.logs()[index]!.args.at(-1)!;
    assert.match(prompt(0), /^worker v1\n\n\[casm project\]/);
    writeFileSync(role, "worker v2");
    await resume(created.handle, "changed", 30, box.env, box.dir);
    assert.match(prompt(1), /^worker v2\n\n\[casm project\]/);
    await resume(created.handle, "unchanged", 30, box.env, box.dir);
    assert.doesNotMatch(prompt(2), /worker v2|\[casm project\]/);
  } finally {
    box.cleanup();
  }
});

test("agy redelivers the coordinator role after a failed first turn", async () => {
  const box = projectBox({ CASM_LOCK_SETTLE_MS: "2000" });
  try {
    box.setResult("ok");
    const failed = await start(
      {
        agent: "agy",
        prompt: "first",
        cwd: box.repo,
        project: { name: "demo", role: "coordinator", thread: "coord" },
      },
      { ...box.env, FAKE_AGY_EXIT: "1" },
      box.dir,
    );
    assert.equal(failed.status, "failed");
    const retry = await resume(failed.aliases[0]!, "retry", 30, box.env, box.dir);
    assert.equal(retry.status, "done");
    const prompts = box.logs().map((log) => log.args.at(-1)!);
    assert.match(prompts[0]!, /このプロジェクトの調整役である/);
    assert.equal(prompts[1], prompts[0]!.replace(/first$/, "retry"));
  } finally {
    box.cleanup();
  }
});

test("agy retries changed instructions after failure until a turn succeeds", async () => {
  const box = projectBox({ CASM_LOCK_SETTLE_MS: "2000" });
  try {
    box.setResult("ok");
    const own = join(box.root, "own.md");
    writeFileSync(own, "version one");
    setInstructions(box.dir, "demo", [own]);
    const created = await newThread(box.dir, box.env, {
      project: "demo",
      agent: "agy",
      brief: "x",
      origin: "human",
      mode: "read-only",
    });
    await settle(box.dir);
    writeFileSync(own, "version two");
    const fail = { ...box.env, FAKE_AGY_EXIT: "1" };
    const failed = await resume(created.handle, "changed", 30, fail, box.dir);
    assert.equal(failed.status, "failed");
    const retry = await resume(created.handle, "retry", 30, box.env, box.dir);
    assert.equal(retry.status, "done");
    await resume(created.handle, "unchanged", 30, box.env, box.dir);
    const prompts = box.logs().map((log) => log.args.at(-1)!);
    for (const prompt of prompts.slice(1, 3)) {
      assert.match(prompt, /この worker はプロジェクトのスレッドである/);
      assert.match(prompt, /version two/);
    }
    assert.doesNotMatch(prompts[3]!, /version two|\[casm project\]/);
  } finally {
    box.cleanup();
  }
});

for (const outcome of ["failure", "timeout", "interruption"] as const) {
  test(`agy resends the current role after ${outcome} while delivering a change`, async () => {
    const box = projectBox({ CASM_LOCK_SETTLE_MS: "2000" });
    try {
      box.setResult("ok");
      const own = join(box.root, "own.md");
      writeFileSync(own, "version A");
      setInstructions(box.dir, "demo", [own]);
      const { handle } = await newThread(box.dir, box.env, {
        project: "demo",
        agent: "agy",
        brief: "first",
        origin: "human",
        mode: "read-only",
      });
      assert.equal((await wait(handle, 10, box.dir)).record.status, "done");
      writeFileSync(own, "version B");
      const hanging = { ...box.env, FAKE_AGY_HANG_AFTER_INIT: "1" };
      if (outcome === "interruption") {
        await resume(handle, "changed", 30, hanging, box.dir, undefined, true);
        await until(() => box.logs().length === 2, 5000);
        const stopped = await cancel(handle, box.env, box.dir, { interrupted: true });
        assert.equal(stopped.status, "done");
        assert.equal(stopped.reason, "interrupted");
        assert.equal(stopped.deliveredRoleSha256, undefined);
      } else {
        const timeout = outcome === "timeout";
        const env = timeout ? hanging : { ...box.env, FAKE_AGY_EXIT: "1" };
        const failed = await resume(handle, "changed", timeout ? 1 : 30, env, box.dir);
        assert.equal(failed.status, "failed");
        if (timeout) assert.equal(failed.reason, "timeout");
        writeFileSync(own, "version A");
      }
      assert.match(box.logs()[1]!.args.at(-1)!, /version B/);
      const retry = await resume(handle, "retry", 30, box.env, box.dir);
      assert.equal(retry.status, "done");
      const prompt = box.logs()[2]!.args.at(-1)!;
      assert.match(prompt, outcome === "interruption" ? /version B/ : /version A/);
      assert.match(prompt, /この worker はプロジェクトのスレッドである/);
    } finally {
      box.cleanup();
    }
  });
}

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

test("project threads are told to limit the load they put on the host", () => {
  const thread = projectAppendix({ name: "demo", thread: "t-00000001", role: "thread" });
  assert.match(
    thread,
    /同時に動かすプロセスをホストの CPU コア数まで、負荷をかけるコマンド 1 回の実行時間を 60 秒まで/,
  );
  assert.match(thread, /先に時計・タイムアウト・待ち時間の差し替えやモックで再現できないか試す/);
  assert.match(thread, /起動したプロセスの停止は同じコマンドの中で済ませる/);
  assert.match(thread, /止まったことを確かめられないときは、その旨を報告に書く/);
  assert.match(
    thread,
    /リポジトリ全体のテストは、60 秒以内に終わると分かっているときだけ走らせる。それより長いときは、変更に関係するファイルだけを指定して走らせる。/,
  );
  assert.doesNotMatch(thread, /並列でも順にでも走らせない/);
  const coord = projectAppendix({ name: "demo", thread: "coord", role: "coordinator" });
  assert.doesNotMatch(coord, /CPU コア数/);
});

test("CI access denial stops the worker and both roles explain settings in card options", () => {
  const thread = projectAppendix({ name: "demo", thread: "t-00000001", role: "thread" });
  const coord = projectAppendix({ name: "demo", thread: "coord", role: "coordinator" });
  assert.match(thread, /認証用ソケット.*拒否のエラー文.*すぐに state blocked.*鍵の解除を待たず、裏で待つ処理も残さない/);
  assert.match(coord, /担当に GitHub を読ませない。抜粋がないとき.*人に ask/);
  for (const role of [thread, coord]) {
    assert.match(role, /選べばそのまま進める案だけ.*誰がどの設定をどう変えるか.*consequence/);
  }
});
