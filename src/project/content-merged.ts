// Prove the final state of every path independently of merge drivers and rename heuristics.
import { createHash } from "node:crypto";
import { filesOf, retiredShots, shelfBytes, shelfPathOf } from "./files.ts";
import { git } from "./git.ts";
import type { DeliveryPlan, Event } from "./types.ts";

function raster(data: Buffer) {
  return (
    data.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) ||
    data.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex")) ||
    /^GIF8[79]a/.test(data.toString("latin1", 0, 6)) ||
    (data.toString("latin1", 0, 4) === "RIFF" && data.toString("latin1", 8, 12) === "WEBP")
  );
}

export function contentMerged(
  dir: string,
  project: string,
  thread: string,
  events: Event[],
  plan: DeliveryPlan,
  tip: string,
  env: NodeJS.ProcessEnv,
) {
  const { repo, head } = plan;
  const run = (...args: string[]) => git(repo, args, { ...env, GIT_NO_REPLACE_OBJECTS: "1" });
  const fork = run("merge-base", "--all", head, tip);
  if (fork === head || fork === tip || fork.includes("\n")) return null;
  const raw = run(
    "diff-tree",
    "--no-commit-id",
    "-r",
    "--raw",
    "--no-abbrev",
    "--no-renames",
    "--ignore-submodules=none",
    "-z",
    fork,
    head,
  );
  if (!raw || raw.includes("\uFFFD")) return null;
  const fields = raw.split("\0");
  const paths = fields.filter((_, i) => i % 2 === 1);
  // Literal pathspecs include a replacement directory at a deleted file's path.
  const target = new Map<string, string>();
  const entries = run("--literal-pathspecs", "ls-tree", "-z", tip, "--", ...paths);
  for (const entry of entries.split("\0")) {
    if (!entry) continue;
    const tab = entry.indexOf("\t");
    target.set(entry.slice(tab + 1), entry.slice(0, tab));
  }

  const retired = retiredShots(events);
  const excluded: { path: string; shelf: string; blob: string }[] = [];
  for (const [index, path] of paths.entries()) {
    const [, mode, , blob, status] = fields[index * 2]!.split(" ");
    const actual = target.get(path);
    if (status === "D" && !actual) continue;
    if (actual === mode + " " + (mode === "160000" ? "commit" : "blob") + " " + blob) continue;
    if (
      actual ||
      status !== "A" ||
      mode !== "100644" ||
      !blob ||
      !/^shots\/.+\.(png|jpe?g|gif|webp)$/i.test(path)
    )
      return null;

    // file.put can rename a file. Bind both the latest receipt and the live shelf bytes
    // to the exact Git blob, never just a basename or an extension.
    const shelf = filesOf(events, thread, true).find((name) => {
      if (!/\.(png|jpe?g|gif|webp)$/i.test(name)) return false;
      const put = events.findLast(
        (e) => e.kind === "file.put" && e.thread === thread && shelfPathOf(e) === name,
      );
      const receipt = retired.get(name);
      if (receipt && receipt.put === put?.seq)
        return (blob.length === 64 ? receipt.blob256 : receipt.blob) === blob;
      const data = shelfBytes(dir, project, name);
      return (
        data &&
        raster(data) &&
        createHash("sha256").update(data).digest("hex") === put?.sha256 &&
        createHash(blob.length === 64 ? "sha256" : "sha1")
          .update("blob " + data.length + "\0")
          .update(data)
          .digest("hex") === blob
      );
    });
    if (!shelf) return null;
    excluded.push({ path, shelf, blob });
  }
  return paths.length > excluded.length ? { fork, excluded } : null;
}
