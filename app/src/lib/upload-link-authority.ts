"use client";

import { hashKey, type QueryKey } from "@tanstack/react-query";

// An upload id survives adoption by a task. Neither a previous preview nor
// an HTTP read issued before user-stream admission can authorize navigation.
let socket: Pick<WebSocket, "readyState"> | null = null;
let revision = 0;
let unscoped = 0;
let all = 0;
const projects = new Map<string, number>();
const drafts = new Map<string, number>();
const tasks = new Map<string, number>();
const listeners = new Set<() => void>();

export function subscribeUploadLinks(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function invalidateUploadLinks(projectId?: string) {
  unscoped = ++revision;
  if (projectId) projects.set(projectId, revision);
  else {
    all = revision;
    projects.clear();
    drafts.clear();
    tasks.clear();
  }
  for (const listener of listeners) listener();
}

// A creation can adopt an open draft. An edit can replace the saved
// repository/base without changing the project's remotes.
export function invalidateTaskUploads(projectId: string, taskId: string, created: boolean) {
  unscoped = ++revision;
  tasks.set(taskId, revision);
  if (created) drafts.set(projectId, revision);
  for (const listener of listeners) listener();
}

export function setUploadSocket(next: typeof socket) {
  if (socket === next) return;
  socket = next;
  invalidateUploadLinks();
}

// A list notice may be the only evidence of private adoption. Don't
// restart unknown-scope reads: check their answers against the opening
// revision once we know which project and whether this is a draft.
export function invalidateDraftUploads(projectId: string) {
  drafts.set(projectId, ++revision);
  for (const listener of listeners) listener();
}

export function uploadOpeningRevision() {
  return revision;
}

/**
 * Keeps each opening's read apart from the others of the same upload. The hash
 * covers the key: an exact cache lookup hashes the key it wants with every
 * query's own function, so one that ignores the key answers any lookup.
 */
export function uploadViewerKeyHash(opening: number | null, issued: number) {
  return (queryKey: QueryKey) => hashKey([queryKey, opening, issued]);
}

interface UploadScope {
  projectId: string;
  taskId: string | null;
  isDraft: boolean;
}

export function uploadRevision(scope?: UploadScope) {
  if (!scope) return unscoped;
  const { projectId, taskId, isDraft } = scope;
  const owner = isDraft ? drafts.get(projectId) : taskId ? tasks.get(taskId) : undefined;
  return Math.max(all, projects.get(projectId) ?? 0, owner ?? 0);
}

export function uploadLinkCurrent(scope: UploadScope, issued: number) {
  return socket?.readyState === WebSocket.OPEN && issued >= uploadRevision(scope);
}
