export const HOME_HASH = "#/";

export function projectBase(project: string): string {
  return `/api/p/${encodeURIComponent(project)}`;
}

export function projectHash(project: string): string {
  return `#/p/${encodeURIComponent(project)}`;
}

export function threadHash(project: string, id: string): string {
  return `${projectHash(project)}/t/${encodeURIComponent(id)}`;
}

// A post's permanent address: its conversation and its ledger seq, which never changes.
export function postHash(project: string, owner: string, seq: number): string {
  return `${owner === "coord" ? projectHash(project) : threadHash(project, owner)}?seq=${seq}`;
}

// The post a permanent address asks for, from the router's search.
export function postSeq(search: Record<string, unknown>): number | undefined {
  const value = typeof search.seq === "string" ? Number(search.seq) : search.seq;
  return Number.isSafeInteger(value) && (value as number) > 0 ? (value as number) : undefined;
}
