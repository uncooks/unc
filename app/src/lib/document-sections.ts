/** A heading as the reader sees it: its level (1–6) and its plain text. */
export interface SectionHeading {
  level: number;
  title: string;
}

/** One section a document's section strip offers. */
export interface DocumentSection {
  /** The heading's position in the input. */
  index: number;
  title: string;
  /** The next level down inside the section, joined with ` · `; empty when there is none. */
  detail: string;
}

const MAX_LEVEL = 6;

/**
 * The sections a reader navigates a document by: the headings at the
 * shallowest level that has at least two of them.
 *
 * A level holding a single heading is a title rather than a set of sections
 * (`# Handbook` above its `##` parts), so it is passed over for the next level
 * down. With no level holding two, there is nothing to navigate between and
 * the result is empty. Headings with blank text (a `##` being typed) count for
 * nothing.
 */
export function documentSections(headings: readonly SectionHeading[]): DocumentSection[] {
  const kept = headings
    .map((heading, index) => ({ ...heading, title: heading.title.trim(), index }))
    .filter((heading) => heading.title.length > 0);
  let level = 0;
  for (let candidate = 1; candidate <= MAX_LEVEL; candidate++) {
    if (kept.filter((heading) => heading.level === candidate).length >= 2) {
      level = candidate;
      break;
    }
  }
  if (level === 0) return [];
  const sections: DocumentSection[] = [];
  kept.forEach((heading, position) => {
    if (heading.level !== level) return;
    const inside: typeof kept = [];
    for (const next of kept.slice(position + 1)) {
      if (next.level <= level) break;
      inside.push(next);
    }
    const sublevel = Math.min(...inside.map((next) => next.level));
    sections.push({
      index: heading.index,
      title: heading.title,
      detail: inside
        .filter((next) => next.level === sublevel)
        .map((next) => next.title)
        .join(" · "),
    });
  });
  return sections;
}
