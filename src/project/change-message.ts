// Only explicit titles and versioned paths are suitable for publication. In particular,
// the default thread title may be the first line of a private prompt.
function line(value: string) {
  return value
    .replace(/[\p{Cc}\p{Cf}\s]+/gu, " ")
    .trim()
    .replaceAll("@", "＠");
}

function changeType(paths: string[], summary: string) {
  if (paths.length && paths.every((p) => p.startsWith("docs/") || /\.mdx?$/i.test(p)))
    return "docs";
  if (paths.length && paths.every((p) => p.startsWith(".github/workflows/"))) return "ci";
  if (paths.length && paths.every((p) => /^tests?\/|\.(test|spec)\./.test(p))) return "test";
  if (/修正|不具合|解消|バグ|\bfix(es)?\b/i.test(summary)) return "fix";
  if (/整理|リファクタ|\brefactor\b/i.test(summary)) return "refactor";
  if (/追加|対応|実装|導入|\b(add|support|implement)\b/i.test(summary)) return "feat";
  return "chore";
}

export function changeMessage(
  title: string | undefined,
  files: string[],
  thread: string,
  turn?: number,
) {
  const paths = files.filter(Boolean).map(line);
  const summary =
    line(title ?? "") ||
    (paths.length ? paths[0] + (paths.length > 1 ? " ほか" : "") + " を更新" : "作業結果を統合");
  const scope = (paths.find((p) => p.startsWith("src/")) ?? paths[0])
    ?.replace(/^src\//, "")
    .split("/")[0]
    ?.split(".")[0];
  const area = scope && /^[a-z0-9_-]{1,24}$/i.test(scope) ? "(" + scope + ")" : "";
  const type = changeType(paths, summary);
  const subject =
    /^(feat|fix|refactor|docs|chore|perf|test|ci|build|style|revert)(\([\w./-]+\))?!?: .+/.test(
      summary,
    )
      ? summary
      : type + (scope === type ? "" : area) + ": " + summary;
  const chars = Array.from(subject);
  const titleLine = chars.length > 72 ? chars.slice(0, 71).join("") + "…" : subject;
  const changes =
    paths
      .slice(0, 6)
      .map((p) => "- " + p.slice(0, 150))
      .join("\n") + (paths.length > 6 ? "\nほか " + (paths.length - 6) + " ファイル" : "");
  const body = [
    changes,
    "Casm-Thread: " + thread + (turn === undefined ? "" : "\nCasm-Turn: " + turn),
  ]
    .filter(Boolean)
    .join("\n\n");
  return { subject: titleLine, body, changes };
}

const quote = (value: string) =>
  value.replaceAll("`", "｀").replaceAll("<", "＜").replaceAll(">", "＞");

export function pullBody(message: ReturnType<typeof changeMessage>, verification: string) {
  return [
    "## 変更内容",
    quote(message.subject),
    message.changes && "~~~text\n" + quote(message.changes) + "\n~~~",
    "## 検証",
    verification,
  ]
    .filter(Boolean)
    .join("\n\n");
}
