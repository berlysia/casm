import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { HIDDEN_HOME_PATHS } from "../src/sandbox.ts";
import { inspectReadFile, validateReadRoot } from "../src/project/read-safety.ts";

function fixture(t: TestContext) {
  const home = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "casm-read-")));
  const dir = join(home, "state/casm");
  const runtime = join(home, "run/user");
  const root = join(home, "docs/demo");
  const previous = { HOME: process.env.HOME, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR };
  Object.assign(process.env, { HOME: home, XDG_RUNTIME_DIR: runtime });
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const path = join(root, "notes");
  fs.writeFileSync(path, "notes", { mode: 0o600 });
  assert.equal(validateReadRoot(dir, root), null);
  const read = (file = "notes") => inspectReadFile(dir, root, file);
  assert.equal(read().data?.toString(), "notes");
  return { home, dir, runtime, root, path, read };
}

test("registration and reads refuse protected roots and their ancestors and descendants", (t) => {
  const { home, dir, runtime, root, read } = fixture(t);
  for (const restricted of [
    dir,
    runtime,
    ...HIDDEN_HOME_PATHS.map((path) => join(home, path)),
    join(home, "Library/Keychains"),
    join(home, "Library/Cookies"),
    join(home, "Library/Application Support/1Password"),
    join(root, ".git"),
    join(root, "credentials"),
  ]) {
    const child = join(restricted, "demo");
    fs.mkdirSync(child, { recursive: true, mode: 0o700 });
    for (const invalid of [restricted, child]) {
      fs.writeFileSync(join(invalid, "notes"), "fixture");
      assert.ok(validateReadRoot(dir, invalid), invalid);
      assert.ok(inspectReadFile(dir, invalid, "notes").problem, invalid);
    }
  }
  for (const invalid of [
    "/",
    home,
    join(home, "docs"),
    join(home, ".local/share"),
    join(home, ".local/state"),
    join(home, "Library/Application Support"),
  ]) {
    assert.ok(validateReadRoot(dir, invalid), invalid);
    assert.ok(inspectReadFile(dir, invalid, "notes").problem, invalid);
  }
  assert.ok(read(".git/notes").problem);
  assert.ok(read("credentials/notes").problem);
  for (const file of [
    "notes.pem",
    "id_ed25519",
    "Cookies",
    "1Password",
    "token.json",
    ".env.local",
  ]) {
    fs.writeFileSync(join(root, file), "fixture");
    assert.ok(read(file).problem, file);
  }
  assert.ok(read("../demo/notes").problem);
  assert.ok(read(join(root, "notes")).problem);
});

test("sensitive names are refused at path boundaries for roots and files", (t) => {
  const { dir, root, read } = fixture(t);
  const folders = join(root, "folders");
  for (const name of [
    ".envrc",
    "kubeconfig",
    "htpasswd",
    ".htdigest",
    "apikey.txt",
    "APIKEYS.json",
    ".pgpass",
    ".pypirc",
    "prod-KubeConfig_local.yaml",
  ]) {
    const folder = join(folders, name);
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    assert.match(validateReadRoot(dir, folder)!, /資格情報/, name);
    fs.writeFileSync(join(root, name), "fixture");
    assert.match(read(name).problem!, /資格情報/, name);
  }
  for (const name of ["myapikey.txt", "kubeconfiguration.md", "envrcguide.md"]) {
    fs.writeFileSync(join(root, name), "notes");
    assert.equal(read(name).data?.toString(), "notes", name);
  }
});

test("registration and delivery reject replaced directories and writable paths", (t) => {
  const { dir, root, path, read } = fixture(t);
  fs.chmodSync(root, 0o770);
  assert.ok(validateReadRoot(dir, root));
  assert.ok(read().problem);
  fs.chmodSync(root, 0o700);
  fs.chmodSync(path, 0o660);
  assert.ok(read().problem);
  fs.chmodSync(path, 0o600);
  fs.symlinkSync(path, join(root, "link"));
  assert.ok(read("link").problem);
  fs.linkSync(path, join(root, "hard"));
  assert.ok(read().problem);
  assert.ok(read("hard").problem);
  const moved = root + "-moved";
  fs.renameSync(root, moved);
  fs.symlinkSync(moved, root);
  assert.ok(validateReadRoot(dir, root));
  fs.writeFileSync(join(moved, "other"), "fixture");
  assert.ok(read("other").problem);
});

test("an 8 MiB file is accepted but larger data and private key markers are refused", (t) => {
  const { path, read } = fixture(t);
  fs.truncateSync(path, 8 * 1024 * 1024);
  assert.equal(read().data?.length, 8 * 1024 * 1024);
  fs.appendFileSync(path, "!");
  assert.match(read().problem!, /8 MiB/);
  for (const marker of [
    "-----BEGIN OPENSSH PRIVATE KEY-----",
    "-----BEGIN PGP PRIVATE KEY BLOCK-----",
    "PuTTY-User-Key-File-3:",
  ]) {
    fs.writeFileSync(path, "fixture\n" + marker + "\nfixture");
    assert.match(read().problem!, /秘密鍵/);
  }
});

for (const action of ["swap", "grow", "mtime"]) {
  test("detect " + action + " between the descriptor checks", (t) => {
    const { root, path, read } = fixture(t);
    const original = fs.readSync;
    let injected = false;
    t.mock.method(fs, "readSync", (fd: number, buffer: Buffer, offset: number, length: number) => {
      const count = original(fd, buffer, offset, length, null);
      if (action === "swap") {
        fs.renameSync(root, root + "-before");
        fs.mkdirSync(root, { mode: 0o700 });
        fs.writeFileSync(path, "other");
      } else if (action === "grow") fs.appendFileSync(path, "extra");
      else fs.utimesSync(path, 1, 1);
      injected = true;
      return count;
    });
    assert.match(read().problem!, /変わりました/);
    assert.ok(injected);
  });
}
