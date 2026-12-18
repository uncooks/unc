"use client";

// An upload id survives adoption by a task. Neither a previous preview nor
// an HTTP read issued before user-stream admission can authorize navigation.
let socket: Pick<WebSocket, "readyState"> | null = null;
let revision = 0;
let all = 0;
const projects = new Map<string, number>();
const listeners = new Set<() => void>();

export function subscribeUploadLinks(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function invalidateUploadLinks(projectId?: string) {
  revision++;
  if (projectId) projects.set(projectId, revision);
  else all = revision;
  for (const listener of listeners) listener();
}

export function setUploadSocket(next: typeof socket) {
  if (socket === next) return;
  socket = next;
  invalidateUploadLinks();
}

export function uploadRevision(projectId?: string) {
  return projectId ? Math.max(all, projects.get(projectId) ?? 0) : revision;
}

export function uploadLinkCurrent(projectId: string, issued: number) {
  return socket?.readyState === WebSocket.OPEN && issued >= uploadRevision(projectId);
}
