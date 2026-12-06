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

export type HashRoute =
  | { project: null; threadId: null }
  | { project: string; threadId: string | null };

export function parseHash(hash: string): HashRoute {
  const [route, project, section, threadId] = hash
    .replace(/^#\/?/, "")
    .split("/")
    .map((part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return part;
      }
    });
  if (route === "p" && project) {
    return { project, threadId: section === "t" && threadId ? threadId : null };
  }
  return { project: null, threadId: null };
}
