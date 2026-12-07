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
