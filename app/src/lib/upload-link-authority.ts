"use client";

// An upload id survives adoption by a task. Neither a previous preview nor
// an HTTP read issued before user-stream admission can authorize navigation.
let socket: Pick<WebSocket, "readyState"> | null = null;
let revision = 0;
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
  revision++;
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
  revision++;
  tasks.set(taskId, revision);
  if (created) drafts.set(projectId, revision);
  for (const listener of listeners) listener();
}

export function setUploadSocket(next: typeof socket) {
  if (socket === next) return;
  socket = next;
  invalidateUploadLinks();
}

export function uploadRevision(projectId?: string, taskId?: string | null) {
  if (!projectId) return revision;
  const owner = taskId ? tasks.get(taskId) : drafts.get(projectId);
  return Math.max(all, projects.get(projectId) ?? 0, owner ?? 0);
}

export function uploadLinkCurrent(projectId: string, issued: number, taskId?: string | null) {
  return socket?.readyState === WebSocket.OPEN && issued >= uploadRevision(projectId, taskId);
}
