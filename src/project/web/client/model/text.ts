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
