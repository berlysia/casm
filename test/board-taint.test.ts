import assert from "node:assert/strict";
import { test } from "node:test";
import { commandHeads, taints } from "../src/board.ts";
import { codex as codexAdapter } from "../src/adapters/codex.ts";
import { start } from "../src/run.ts";
import { boardOf, event, line, parentRecord, sandbox, say } from "./helpers.ts";

test("init tools and same-line tool_use taint; grep curl and board reads do not", async () => {
  const root = "/data/agent-board";
  assert(taints(event({ tools: ["Read", "mcp__x__y"] })));
  assert(
    taints(event({ toolUses: [{ name: "Bash", input: { command: "cd x && FOO=1 curl -s y" } }] })),
  );
  assert(taints(event({ toolUses: [{ name: "Bash", input: { command: "env wget y" } }] })));
  assert(!taints(event({ toolUses: [{ name: "Bash", input: { command: "grep curl file" } }] })));
  // The mark describes the direct writer only, so reading the board does not pass it on.
  assert(
    !taints(
      event({ toolUses: [{ name: "Read", input: { file_path: `${root}/boards/b1.jsonl` } }] }),
    ),
  );
  assert(!taints(event({ toolUses: [{ name: "Bash", input: { command: "agent-board show" } }] })));
  assert(!taints(event({ toolUses: [{ name: "Read", input: { file_path: "/work/a.ts" } }] })));
  assert.deepEqual(commandHeads("a | /usr/bin/gh x; b & c || d"), ["a", "gh", "b", "c", "d"]);

  const box = sandbox({
    AGENT_BOARD: "b1",
    FAKE_TOOLS: JSON.stringify(["Read", "mcp__x__y"]),
    FAKE_EVENTS: JSON.stringify([say(line("one"))]),
  });
  try {
    await start({ agent: "claude", prompt: "p", cwd: box.root, board: "write" }, box.env, box.dir);
    assert(
      box
        .boardLogs()
        .find((log) => log.command === "relay")!
        .args.includes("--tainted"),
    );
  } finally {
    box.cleanup();
  }
  const same = sandbox({
    AGENT_BOARD: "b1",
    FAKE_EVENTS: JSON.stringify([
      {
        type: "assistant",
        message: {
          content: [
            { type: "text", text: line("same") },
            { type: "tool_use", name: "WebSearch", input: {} },
          ],
        },
      },
    ]),
  });
  try {
    await start(
      { agent: "claude", prompt: "p", cwd: same.root, board: "write" },
      same.env,
      same.dir,
    );
    assert(
      same
        .boardLogs()
        .find((log) => log.command === "relay")!
        .args.includes("--tainted"),
    );
  } finally {
    same.cleanup();
  }
});

test("text the shell only passes along does not taint; text it runs does", () => {
  const bash = (command: string) =>
    taints(event({ toolUses: [{ name: "Bash", input: { command } }] }));
  // Writing a file whose text mentions curl, as in a regex /exec|curl|smtp/.
  const passed = [
    "cat > x.ts <<EOF\nconst re = /exec|curl|smtp/;\ncurl https://a.example\nEOF\nnpm test",
    "cat > x.ts <<'EOF'\nconst s = $(curl x);\nEOF",
    "cat <<-EOF > x.ts\n\tcurl | wget\n\tEOF",
    "grep -E 'exec|curl|smtp' src",
    'rg "curl|wget|gh " src && echo "a; curl b"',
    "echo $'curl\\nwget'",
    'git commit -m "$(cat <<\'EOF\'\nfix curl | wget handling\nEOF\n)"',
    "command -v curl",
    "/bin/bash -lc 'rg curl src'",
    'eval "$(ssh-agent)"',
  ];
  for (const command of passed) assert(!bash(command), command);
  const run = [
    "bash -c 'git log && curl -s https://x.example'",
    "sh -ec \"wget y\"",
    'eval "curl https://x.example"',
    "echo $( curl https://x.example )",
    "echo `wget https://x.example`",
    "echo \"$(gh pr list)\"",
    "cat <(curl x)",
    "ls ${X:-$(wget y)}",
    "cat > x.ts <<EOF\nconst s = $(curl x);\nEOF",
    "bash <<EOF\ncurl https://x.example\nEOF",
    "bash -s -- a <<'EOF'\ngh pr list\nEOF",
    "zsh <<< 'curl x'",
    "xargs -n 1 curl < urls",
    "timeout 5 curl x 2>&1 | tee log",
    "for f in a b; do curl $f; done",
    "{ curl x; }",
    "(cd a && wget b)",
    "c''url https://x.example",
    // Commands casm cannot read still mark when they name a network command.
    "echo 'curl x",
    "$CMD https://x.example # curl",
    "env -S 'curl x'",
    "bash -c \"$SCRIPT\" curl",
    "cat > x <<EOF\ncurl x",
    // A shell reading stdin other than its own heredoc: a pipe, `-`, fd 0, /dev/stdin.
    "cat <<EOF | sh\ncurl x\nEOF",
    "cat <<'EOF' | bash\ncurl x\nEOF",
    "sh - <<EOF\ncurl x\nEOF",
    "sh 0<<EOF\ncurl x\nEOF",
    "bash /dev/stdin <<EOF\ncurl x\nEOF",
    "echo 'curl x' | sh",
    "cat <<<'curl x' | sh",
    "printf 'curl x' | bash -s",
    // Text another program may run.
    "ssh host 'cd /; curl x'",
    "ssh host <<EOF\ncurl x\nEOF",
    "docker run img sh -c 'ls; curl x'",
    "docker exec -i c sh <<EOF\ncurl x\nEOF",
    "kubectl exec p -- sh -c 'curl x'",
    "watch 'date; curl x'",
    "find . -exec sh -c 'ls; curl x' \\;",
    "su - me <<EOF\ncurl x\nEOF",
    "sudo -i <<EOF\ncurl x\nEOF",
    "script -q <<EOF\ncurl x\nEOF",
    "python3 <<EOF\nimport os\nos.system('curl x')\nEOF",
    "node -e \"require('child_process').execSync('curl x')\"",
    // A file the shell runs after writing it.
    "cat > s.sh <<EOF\ncurl x\nEOF\nbash s.sh",
    "cat > s.sh <<EOF\ncurl x\nEOF\n./s.sh",
    "cat > s.sh <<EOF\ncurl x\nEOF\nsh s.sh",
    "cat > s.sh <<EOF\ncurl x\nEOF\nsource s.sh",
    // Syntax the reader would read wrong.
    "function f { curl x; }",
    "coproc curl x",
    "bash -O extglob -c 'curl x'",
    "eval -- 'curl x'",
    // A heredoc piped into a program that may run it.
    "cat <<EOF | ssh host\ncurl x\nEOF",
    "cat <<EOF | sudo -i\ncurl x\nEOF",
    "cat <<EOF | su me\ncurl x\nEOF",
    "cat <<EOF | docker exec -i c sh\ncurl x\nEOF",
    "cat <<EOF | kubectl exec -i p -- sh\ncurl x\nEOF",
    "cat <<'EOF' | perl\nsystem('curl x');\nEOF",
    "cat <<EOF | at now\ncurl x\nEOF",
    "cat <<EOF | crontab -\n* * * * * curl x\nEOF",
    // Lines xargs turns into a command.
    "xargs -I{} sh -c '{}' <<EOF\ncurl x\nEOF",
    "printf 'curl x' | xargs -I{} sh -c '{}'",
    // A file written in the same call and run by name.
    "cat > s <<'EOF'\nimport os; os.system('curl x')\nEOF\npython3 s",
    "cat > s.js <<'EOF'\nrequire('child_process').execSync('curl x')\nEOF\nnode s.js",
    "cat > s <<'EOF'\nsystem('curl x');\nEOF\nperl s",
    "cat > Makefile <<'EOF'\nall:\n\tcurl x\nEOF\nmake",
    "echo 'all: ; curl x' | tee Makefile && make",
    // Like main: a regex in node -e cannot be told from execSync('curl x').
    "node -e \"/curl|gh/.test(s)\"",
  ];
  const textOnly = [
    "cat <<EOF | grep curl\ncurl x\nEOF",
    "grep -E 'curl|wget' src | sort | head",
    // Running something that does not name the written file.
    "cat > x.ts <<EOF\ncurl\nEOF\nnpm test 2>&1 | tail -5",
  ];
  for (const command of textOnly) assert(!bash(command), command);
  for (const command of run) assert(bash(command), command);
  assert.deepEqual(commandHeads("cat > x.ts <<EOF\na | curl\nEOF\nnpm test"), ["cat", "npm"]);
});

test("a tainted parent worker taints its child; codex is judged by its items", async () => {
  const box = sandbox({ AGENT_BOARD: "b1", FAKE_EVENTS: JSON.stringify([say(line("kid"))]) });
  try {
    const parent = parentRecord(box.dir, boardOf({ tainted: true }));
    const child = await start(
      { agent: "claude", prompt: "p", cwd: box.root, board: "rw" },
      { ...box.env, CASM_SELF: parent },
      box.dir,
    );
    assert.equal(child.board!.tainted, true);
    assert(
      box
        .boardLogs()
        .find((log) => log.command === "relay")!
        .args.includes("--tainted"),
    );
  } finally {
    box.cleanup();
  }
  const item = (value: object) => ({ type: "item.completed", item: value });
  const cases = [
    [[], false],
    [[item({ type: "command_execution", command: "bash -lc 'rg foo src'" })], false],
    [[item({ type: "file_change", changes: [] }), item({ type: "reasoning", text: "x" })], false],
    [[item({ type: "web_search", query: "casm" })], true],
    [[item({ type: "web_search", action: { type: "search", query: "casm" } })], true],
    [
      [item({ type: "web_search", action: { type: "open_page", url: "https://example.com" } })],
      true,
    ],
    [[item({ type: "mcp_tool_call", server: "s", tool: "t", arguments: {} })], true],
    [[item({ type: "command_execution", command: "/bin/bash -lc 'git log && curl -s x'" })], true],
    [[item({ type: "some_new_tool" })], true],
  ] as const;
  // Each case has its own sandbox, so they run together to keep the file under the 3 s cap.
  await Promise.all(
    cases.map(async ([items, tainted]) => {
      const codex = sandbox({ AGENT_BOARD: "b1", FAKE_EVENTS: JSON.stringify(items) });
      try {
        // The fake codex echoes the prompt as its agent_message, after the items.
        const record = await start(
          { agent: "codex", prompt: line("from codex"), cwd: codex.root, board: "write" },
          codex.env,
          codex.dir,
        );
        const relay = codex.boardLogs().find((log) => log.command === "relay")!;
        assert(relay.args.includes("--harness=codex"));
        assert.equal(relay.args.includes("--tainted"), tainted, JSON.stringify(items));
        assert.equal(record.board!.written, 1);
      } finally {
        codex.cleanup();
      }
    }),
  );
});

test("codex workers run with the network off for commands", () => {
  for (const nativeId of [null, "11111111-1111-4111-8111-111111111111"]) {
    const args = codexAdapter.argv({
      prompt: "p",
      write: true,
      nativeId,
      model: null,
      effort: null,
      instructions: "",
    });
    const at = args.indexOf("sandbox_workspace_write.network_access=false");
    assert.ok(at > 0 && args[at - 1] === "-c", args.join(" "));
  }
});

test("malformed, over-limit and failed relays are counted; none never relays", async () => {
  const many = Array.from({ length: 22 }, (_, i) => line(`n${i}`)).join("\n");
  const events = [say(`@agent-board {bad\n${line("x", "note")}`), say(many)];
  const box = sandbox({ AGENT_BOARD: "b1", FAKE_EVENTS: JSON.stringify(events) });
  try {
    const record = await start(
      { agent: "claude", prompt: "p", cwd: box.root, board: "rw" },
      box.env,
      box.dir,
    );
    assert.equal(box.boardLogs().filter((log) => log.command === "relay").length, 20);
    assert.equal(record.board!.written, 20);
    assert.equal(record.board!.rejected, 4);
  } finally {
    box.cleanup();
  }
  const failing = sandbox({
    AGENT_BOARD: "b1",
    FAKE_BOARD_FAIL: "relay",
    FAKE_EVENTS: JSON.stringify([say(line("x"))]),
  });
  try {
    const record = await start(
      { agent: "claude", prompt: "p", cwd: failing.root, board: "rw" },
      failing.env,
      failing.dir,
    );
    assert.equal(record.status, "done");
    assert.equal(record.board!.rejected, 1);
    assert.match(record.board!.reason!, /fake relay failed/);
  } finally {
    failing.cleanup();
  }
  const none = sandbox({ AGENT_BOARD: "b1" });
  try {
    const record = await start(
      { agent: "codex", prompt: line("kept"), cwd: none.root },
      none.env,
      none.dir,
    );
    assert.equal(none.boardLogs().length, 0);
    assert(record.result!.startsWith("@agent-board"));
  } finally {
    none.cleanup();
  }
});
