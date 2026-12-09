"use client";

import { createContext, useContext, type ReactNode } from "react";

const EMPTY: ReadonlySet<string> = new Set();

const WithdrawnCommitsContext = createContext<ReadonlySet<string>>(EMPTY);

/**
 * Ids of the task's commit artifacts the branch reconcile withdrew
 * (`refData.rewriteRetired`). A transcript row is built from its
 * `ArtifactCreated` event, which never changes; this is how it learns the row
 * it points at stopped counting, e.g. the pre-amend commit an amend replaced.
 */
export function WithdrawnCommitsProvider({
  ids,
  children,
}: {
  ids: ReadonlySet<string>;
  children?: ReactNode;
}) {
  return <WithdrawnCommitsContext value={ids}>{children}</WithdrawnCommitsContext>;
}

export function useWithdrawnCommitArtifactIds(): ReadonlySet<string> {
  return useContext(WithdrawnCommitsContext);
}
