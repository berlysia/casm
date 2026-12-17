export function isMarkdownLinkAllowed(href: string | null): boolean {
  try {
    const { protocol } = new URL((href ?? "").trim());
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

export function clip(text: unknown, max: number): string {
  const value = String(text ?? "");
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

// Browsers may break a line after the hyphen of a thread or card id (`t-0123abcd`, `c-12`).
// Odd entries are the ids, so the caller can keep each one on a single line.
export function splitIds(text: string): string[] {
  return text.split(/(?<![\w-])(t-[0-9a-f]{8}|c-\d+)(?![\w-])/);
}

// A number such as #18190 is also how people write a pull request or an issue, and a short one is
// far more often that than a post: one to three digits count only right after a word for a post.
const REF =
  /(?<![\w-])(?:t-[0-9a-f]{8}|c-\d+)(?![\w-])|(?<![\w#&/])#[1-9]\d{0,14}(?!\w|-\w|\.\d)/g;
const NUMBER_LIST = /(?:#\d+\s*(?:[,、，・/と]|and|or)?\s*)+$/;
const ELSEWHERE =
  /(?:\bPRs?|\bpull requests?|\bissues?|\bGitHub|プルリク(?:エスト)?|イシュー)\s*の?\s*(?:番号)?\s*[（(「]?\s*$/i;
const POST_WORD =
  /(?:投稿|発言|コメント|返信|報告|メッセージ|\bseq)\s*(?:番号)?\s*[（(「]?\s*$/i;

function namesPost(ref: string, before: string): boolean {
  // In 「PR #889、#890」 the word before the list speaks for every number in it.
  const lead = before.slice(-60).replace(NUMBER_LIST, "");
  if (ELSEWHERE.test(lead)) return false;
  return ref.length > 4 || POST_WORD.test(lead);
}

// splitIds for a post's own text, where a post's number (#18190) is a reference too.
export function splitRefs(text: string): string[] {
  const parts: string[] = [];
  let from = 0;
  for (const match of text.matchAll(REF)) {
    const ref = match[0];
    if (ref.startsWith("#") && !namesPost(ref, text.slice(0, match.index))) continue;
    parts.push(text.slice(from, match.index), ref);
    from = match.index + ref.length;
  }
  parts.push(text.slice(from));
  return parts;
}

// A project name has no spaces. Ending each part at a - _ . or / lets it wrap between words
// rather than inside one.
export function nameParts(name: string): string[] {
  return name.split(/(?<=[-_./])(?=.)/);
}

const words =
  typeof Intl === "object" && "Segmenter" in Intl
    ? new Intl.Segmenter("ja", { granularity: "word" })
    : undefined;
const trailing = /^(?:[\p{Script=Hiragana}ー]+|[\p{Pe}\p{Pf}\p{Po}\s]+)$/u;
const opening = /[\p{Ps}\p{Pi}]$/u;
// Latin words, numbers and ids such as t-0123abcd are segmented at their hyphens.
const ascii = (before: string, after: string) => /[\w-]$/.test(before) && /^[\w-]/.test(after);

// Japanese text may break between any two characters. These are the phrases that should stay
// whole: each word keeps the kana and punctuation after it, an opening bracket stays with the
// word it opens, and an id stays whole. Without a segmenter the text is one part, as before.
export function phrases(text: string): string[] {
  if (!words) return [text];
  const parts: string[] = [];
  for (const { segment } of words.segment(text)) {
    const last = parts.at(-1);
    if (
      last !== undefined &&
      (trailing.test(segment) || opening.test(last) || ascii(last, segment))
    )
      parts[parts.length - 1] = last + segment;
    else parts.push(segment);
  }
  return parts;
}

export function formatTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString("ja-JP", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function chatTime(iso: string | null | undefined, now = new Date()): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  if (date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" });
  }
  return formatTime(iso);
}
