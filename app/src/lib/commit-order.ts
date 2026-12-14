/** Oldest-to-newest commit chronology with a stable id tie-break. */
export function sortCommitsChronologically<T extends { createdAt: Date; id: string }>(
  commits: T[],
): T[] {
  return commits.sort((a, b) => {
    const byTime = a.createdAt.getTime() - b.createdAt.getTime();
    return byTime !== 0 ? byTime : a.id.localeCompare(b.id);
  });
}
