import type { ThreadView } from "../../../types.ts";
import type { ThreadDiff } from "../../types.ts";

// Lines of git diff --stat, without the summary line.
export function diffFiles(stat: NonNullable<ThreadDiff>["files"] | null | undefined) {
  return (stat ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.includes("|"))
    .map((line) => {
      const bar = line.lastIndexOf("|");
      return { path: line.slice(0, bar).trim(), stat: line.slice(bar + 1).trim() };
    });
}

type PatchFile = { path: string; lines: string[] };

export function patchFiles(
  patch: NonNullable<ThreadDiff>["patch"] | null | undefined,
): PatchFile[] {
  const files: PatchFile[] = [];
  let current: PatchFile | undefined;
  for (const line of (patch ?? "").split("\n")) {
    if (line.startsWith("diff --git ")) {
      const match = / b\/(.+)$/.exec(line);
      current = { path: match?.[1] ?? line.slice(11), lines: [] };
      files.push(current);
    }
    if (!current) {
      current = { path: "", lines: [] };
      files.push(current);
    }
    current.lines.push(line);
  }
  return files;
}

export function diffCounts(lines: readonly string[]): { add: number; del: number } {
  let add = 0;
  let del = 0;
  for (const line of lines) {
    if (line.startsWith("+") && !line.startsWith("+++")) add += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) del += 1;
  }
  return { add, del };
}

export function canMerge(view: Pick<ThreadView, "state">, diff: ThreadDiff): boolean {
  return Boolean(diff) && view.state !== "done" && view.state !== "working";
}
