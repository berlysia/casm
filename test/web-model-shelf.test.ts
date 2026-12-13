import assert from "node:assert/strict";
import { test } from "node:test";
import { groupShelf, shelfName, shelfOwner } from "../src/project/web/client/model/shelf.ts";

const file = (path: string, at: string | null = null) => ({
  path,
  at,
  bytes: 1,
  thread: path.split("/", 1)[0]!,
});
const files = [
  file("human/docs/spec.md"),
  file("human/att/" + "a".repeat(64) + "/写真.png"),
  file("t-00000001/a.png", "2026-12-01T00:00:00Z"),
  file("t-00000002/old.png", "2026-11-01T00:00:00Z"),
  file("t-00000002/new.png", "2026-12-02T00:00:00Z"),
  file("t-00000003/undated.txt"),
];
const titles = new Map([["t-00000001", "配色の見直し"]]);
const shape = (filter?: string) =>
  groupShelf(files, titles, filter).map((g) => [g.title, g.files.map((f) => shelfName(f.path))]);

test("the shelf groups files by thread, newest first, after the files people added", () => {
  assert.deepEqual(shape(), [
    ["プロジェクト共通", ["docs/spec.md"]],
    ["会話への添付", ["写真.png"]],
    ["t-00000002", ["new.png", "old.png"]],
    ["配色の見直し", ["a.png"]],
    ["t-00000003", ["undated.txt"]],
  ]);
  assert.equal(shelfOwner("human/docs/spec.md"), undefined);
  assert.equal(shelfOwner("t-00000001/a.png"), "t-00000001");
});

test("the filter matches paths and thread titles and drops empty groups", () => {
  assert.deepEqual(shape("OLD"), [["t-00000002", ["old.png"]]]);
  assert.deepEqual(shape("配色"), [["配色の見直し", ["a.png"]]]);
  assert.deepEqual(shape("none"), []);
});
