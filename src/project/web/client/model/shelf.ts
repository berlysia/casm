export type ShelfFile = { path: string; bytes: number; at: string | null; thread: string };
export type ShelfGroup = {
  id: string;
  title: string;
  // The thread that put the files here. Files a person added have none.
  thread?: string;
  files: ShelfFile[];
};

const PERSON = "human";
const ATTACHMENT = /^human\/att\/[^/]+\//;

// The thread whose directory holds the path, if a thread owns it.
export function shelfOwner(path: string): string | undefined {
  const owner = path.split("/", 1)[0]!;
  return owner === PERSON ? undefined : owner;
}

// The path inside its group: no owner directory, and no content hash for attachments.
export function shelfName(path: string): string {
  return ATTACHMENT.test(path) ? path.replace(ATTACHMENT, "") : path.split("/").slice(1).join("/");
}

export function newestFirst(files: readonly ShelfFile[]): ShelfFile[] {
  return files.toSorted(
    (a, b) => (b.at ?? "").localeCompare(a.at ?? "") || a.path.localeCompare(b.path),
  );
}

// Files people added come first, then one group per thread, the most recently updated first.
export function groupShelf(
  files: readonly ShelfFile[],
  titles: ReadonlyMap<string, string>,
  filter = "",
): ShelfGroup[] {
  const needle = filter.trim().toLowerCase();
  const common: ShelfGroup = { id: "common", title: "プロジェクト共通", files: [] };
  const attached: ShelfGroup = { id: "attached", title: "会話への添付", files: [] };
  const threads = new Map<string, ShelfGroup>();
  for (const file of newestFirst(files)) {
    const thread = shelfOwner(file.path);
    const title = thread && (titles.get(thread) || thread);
    if (needle && ![file.path, title].some((text) => text?.toLowerCase().includes(needle)))
      continue;
    if (!thread) {
      (ATTACHMENT.test(file.path) ? attached : common).files.push(file);
      continue;
    }
    // Files arrive newest first, so the map keeps the groups in the same order.
    const group = threads.get(thread) ?? { id: thread, title: title!, thread, files: [] };
    group.files.push(file);
    threads.set(thread, group);
  }
  return [common, attached, ...threads.values()].filter((group) => group.files.length > 0);
}
