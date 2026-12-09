import { getColumnTable, getTableName } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { sharedState } from "@/server/engine/commit-collector-registry";
import { deferAfterCommit } from "@/server/task-state/effects/deferred-dispatch";

/** Process-local advisory wakes; durable due rows remain the recovery owner. */
const runningPolls = new Map<string, Set<() => Promise<void>>>();
const { resumes, columnJobs } = sharedState("due-work-wakes", () => ({
  resumes: new Map<string, Set<() => void>>(),
  columnJobs: new Map<string, Set<string>>(),
}));

export function pokeDueWorkJob(name: string): void {
  for (const resume of resumes.get(name) ?? []) resume();
  for (const poll of runningPolls.get(name) ?? []) void poll();
}

export function registerDueWorkPoll(
  name: string,
  poll: () => Promise<void>,
  resume?: () => void,
): () => void {
  const polls = runningPolls.get(name) ?? new Set<() => Promise<void>>();
  polls.add(poll);
  runningPolls.set(name, polls);
  const callbacks = resumes.get(name) ?? new Set<() => void>();
  if (resume) {
    callbacks.add(resume);
    resumes.set(name, callbacks);
  }
  return () => {
    polls.delete(poll);
    if (polls.size === 0) runningPolls.delete(name);
    if (resume) {
      callbacks.delete(resume);
      if (callbacks.size === 0) resumes.delete(name);
    }
  };
}

function columnKey(column: PgColumn): string {
  return `${getTableName(getColumnTable(column))}.${column.name}`;
}

export function registerDueWorkColumn(column: PgColumn, name: string): void {
  const key = columnKey(column);
  const names = columnJobs.get(key) ?? new Set<string>();
  names.add(name);
  columnJobs.set(key, names);
}

export function dueWorkJobsForColumns(columns: readonly PgColumn[]): string[] {
  return [...new Set(columns.flatMap((column) => [...(columnJobs.get(columnKey(column)) ?? [])]))];
}

/** Reset the scheduled cadence once the producer's transaction commits. */
export function wakeDueWorkJobs(names: readonly string[]): void {
  const active = [...new Set(names)].filter((name) => resumes.has(name));
  if (active.length === 0) return;
  const wake = () => {
    for (const name of active) for (const resume of resumes.get(name) ?? []) resume();
  };
  const deferred = deferAfterCommit("due-work wake", () => {
    wake();
    return Promise.resolve();
  });
  if (!deferred) wake();
}

export function wakeDueWorkColumns(columns: readonly PgColumn[]): void {
  wakeDueWorkJobs(dueWorkJobsForColumns(columns));
}
