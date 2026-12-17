// Execution requires an exact marker at column zero. Display filters also hide
// indented, incomplete and malformed markers, without making them executable.
export const PREFIX = "@casm ";
const markers = [PREFIX, "@pedum "];

export function payloadOf(line: string): string | null {
  const prefix = markers.find((marker) => line.startsWith(marker));
  return prefix ? line.slice(prefix.length) : null;
}

// Only spaces and tabs are JSON whitespace within a split line.
function trimPayload(text: string): string {
  let start = 0;
  let end = text.length;
  while (text[start] === " " || text[start] === "\t") start++;
  while (end > start && (text[end - 1] === " " || text[end - 1] === "\t")) end--;
  return text.slice(start, end);
}

// Normalize only for matching. A rejected indentation must never consume an
// executable line with the same payload. A split line cannot contain a newline.
function matchKey(line: string): string | null {
  const payload = payloadOf(line);
  if (payload !== null) return trimPayload(payload);
  const indented = payloadOf(line.trimStart());
  return indented === null ? null : "\n" + trimPayload(indented);
}

export function hiddenControl(line: string, partial = false): boolean {
  const text = line.trimStart();
  return markers.some((prefix) => {
    const name = prefix.trimEnd();
    return (
      (partial && text.startsWith("@") && name.startsWith(text)) ||
      (text.startsWith(name) && /^(?:\s|$)/.test(text.slice(name.length)))
    );
  });
}

// Signed counts keep max(old, new). A twin or live echo has already paid
// its byte charge. A new over-budget line can only match its exact replay.
export type Matching = {
  balance?: Map<string, number>;
  echoes?: Map<string, number>;
  taken?: string[];
};

export function matcher({ balance = new Map(), echoes = new Map(), taken }: Matching = {}) {
  function consumeEcho(key: string): boolean {
    const left = echoes.get(key) ?? 0;
    if (!left) return false;
    echoes.set(key, left - 1);
    return true;
  }

  return (line: string, overBudget = false): boolean => {
    const key = matchKey(line)!;
    const sign = line.trimStart().startsWith(PREFIX) ? 1 : -1;
    const count = balance.get(key) ?? 0;
    // A rejected live line and its shorter correction may both be echoed.
    const exact = "\n\n" + line;
    if (echoes.size && consumeEcho(exact)) return false;
    if (overBudget && count * sign >= 0 && !echoes.get(key)) {
      taken?.push(exact);
      return true;
    }
    balance.set(key, count + sign);
    if (count * sign < 0 || consumeEcho(key)) return false;
    taken?.push(key);
    return true;
  };
}
