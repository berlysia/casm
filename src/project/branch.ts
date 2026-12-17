// Only the two exact names belonging to this session can be used as local work branches.
export function workBranches(id: string): string[] {
  const suffix = id.slice(0, 8);
  return /^[0-9a-f]{8}$/.test(suffix) ? ["casm/" + suffix, "pedum/" + suffix] : [];
}
