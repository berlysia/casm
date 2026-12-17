// Execution requires an exact marker at column zero. Display filters also hide
// indented, incomplete and malformed markers, without making them executable.
export const PREFIX = "@casm ";
const markers = [PREFIX, "@pedum "];

export function payloadOf(line: string): string | null {
  const prefix = markers.find((marker) => line.startsWith(marker));
  return prefix ? line.slice(prefix.length) : null;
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

// Signed counts of unpaired occurrences. Keep max(old, new) for each raw payload.
// The first occurrence owns the byte charge, even when its twin comes later.
export function unpaired(lines: string[], balance = new Map<string, number>()): string[] {
  return lines.filter((line) => {
    const payload = payloadOf(line);
    if (payload === null) return true;
    const sign = line.startsWith(PREFIX) ? 1 : -1;
    const count = balance.get(payload) ?? 0;
    balance.set(payload, count + sign);
    return count * sign >= 0;
  });
}
