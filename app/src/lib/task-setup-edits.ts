import { AsyncWriteQueue, type AsyncWriteResult } from "@/lib/async-write-queue";

export type TaskSetupTextField = "title" | "brief" | "content";

export interface TaskSetupFieldUpdate {
  projectId: string;
  taskId: string;
  title?: string;
  brief?: string;
  content?: string;
  documentRefs?: string[];
  uploadIds?: string[];
}

export function buildTaskSetupFieldUpdate(input: {
  projectId: string;
  taskId: string;
  field: TaskSetupTextField;
  value: string;
  currentValue: string;
  documentRefs: readonly string[];
  /** Uploads the setup editors created; sent with every save. */
  uploadIds?: readonly string[];
  /** An owned upload lost its pill since the last save, so save even unchanged text. */
  uploadsPending?: boolean;
}): TaskSetupFieldUpdate | null {
  // A title is required, so an emptied one is never saved on blur: its write
  // would store nothing yet count as saved. Go flushes it and the server
  // rejects it there.
  if (input.field === "title" && !input.value) return null;
  if (
    input.value === input.currentValue &&
    input.documentRefs.length === 0 &&
    input.uploadsPending !== true
  ) {
    return null;
  }
  const uploadIds = input.uploadIds ?? [];

  return {
    projectId: input.projectId,
    taskId: input.taskId,
    // An empty brief/content is a real edit: deleting a field's only pill saves "".
    [input.field]: input.value,
    documentRefs: input.documentRefs.length > 0 ? [...input.documentRefs] : undefined,
    uploadIds: uploadIds.length > 0 ? [...uploadIds] : undefined,
  };
}

/** Which of brief and content the setup view has shown with text. */
export interface SetupFieldsShown {
  taskId: string;
  brief: boolean;
  content: boolean;
}

/**
 * A field stays shown for the task once it had text, so a save that empties
 * it keeps its editor mounted and Cmd-Z can bring the text back.
 */
export function nextSetupFieldsShown(
  previous: SetupFieldsShown,
  task: { id: string; brief: string; content: string },
): SetupFieldsShown {
  const same = previous.taskId === task.id;
  const brief = Boolean(task.brief) || (same && previous.brief);
  const content = Boolean(task.content) || (same && previous.content);
  return same && brief === previous.brief && content === previous.content
    ? previous
    : { taskId: task.id, brief, content };
}

export const SETUP_TEXT_FIELDS = ["title", "brief", "content"] as const;

/** The shared text boundary for blur saves and a compound Go flush. */
export class SetupTextWriter {
  private readonly lane;
  private readonly ack = new Map<TaskSetupTextField, string>();
  private readonly submitted = new Map<
    TaskSetupTextField,
    { value: string; input: TaskSetupFieldUpdate; uploadIds: ReadonlySet<string> }
  >();
  private readonly failed = new Set<TaskSetupTextField>();

  constructor(onEnqueue: () => void) {
    this.lane = new AsyncWriteQueue({ onEnqueue });
  }

  baseline(field: TaskSetupTextField, server: string): string {
    return this.submitted.get(field)?.value ?? this.ack.get(field) ?? server;
  }

  async settled(): Promise<AsyncWriteResult> {
    await this.lane.settled();
    return { ok: this.failed.size === 0 };
  }

  failureRevision(): number {
    return this.lane.failureRevision();
  }

  /**
   * A refused field whose editor is back at its saved text (the caller checks,
   * as the editor sees it) holds no unsaved edit any more, so its failure
   * stops blocking `settled()`. A save still in flight for it keeps it.
   */
  clearFailureAtBaseline(field: TaskSetupTextField): void {
    if (!this.submitted.has(field)) this.failed.delete(field);
  }

  submitSetupFieldWrite(
    key: TaskSetupTextField | "flush",
    input: TaskSetupFieldUpdate,
    save: (input: TaskSetupFieldUpdate) => Promise<void>,
  ): Promise<AsyncWriteResult> {
    const fields = SETUP_TEXT_FIELDS.filter((field) => input[field] !== undefined);
    if (fields.length === 0) fields.push("content");
    const uploadIds = new Set<string>();
    for (const field of fields) {
      const previous = this.submitted.get(field);
      for (const id of previous?.uploadIds ?? []) uploadIds.add(id);
    }
    for (const id of input.uploadIds ?? []) uploadIds.add(id);
    for (const field of fields) {
      const value = input[field];
      if (value !== undefined) this.submitted.set(field, { value, input, uploadIds });
    }
    return this.lane.enqueue(key, async () => {
      try {
        await save({ ...input, uploadIds: uploadIds.size ? [...uploadIds] : undefined });
        for (const field of fields) {
          const value = input[field];
          if (value !== undefined) this.ack.set(field, value);
          this.failed.delete(field);
        }
      } catch (error) {
        for (const field of fields) this.failed.add(field);
        throw error;
      } finally {
        for (const field of fields) {
          if (this.submitted.get(field)?.input === input) this.submitted.delete(field);
        }
      }
    });
  }
}

/** One entry per registration, so a late release never drops a newer one. */
const setupTextWriters = new Map<string, Set<{ writer: SetupTextWriter }>>();

/**
 * Lists a setup view's text writer under its task until the writer is idle
 * after the returned release. Queued blur saves are on the writer before they
 * reach the mutation cache, so a reader of the task waits here first.
 */
export function registerSetupTextWriter(taskId: string, writer: SetupTextWriter): () => void {
  const entries = setupTextWriters.get(taskId) ?? new Set();
  const entry = { writer };
  entries.add(entry);
  setupTextWriters.set(taskId, entries);
  return () => {
    void writer.settled().then(() => {
      entries.delete(entry);
      if (entries.size === 0 && setupTextWriters.get(taskId) === entries) {
        setupTextWriters.delete(taskId);
      }
    });
  };
}

/**
 * Resolves once every setup text writer of `taskId` has written its queue:
 * false when one of them holds a text save the server refused, so the editor
 * shows text the task does not have.
 */
export async function setupTextWritesSettled(taskId: string): Promise<boolean> {
  const entries = [...(setupTextWriters.get(taskId) ?? [])];
  const results = await Promise.all(entries.map(({ writer }) => writer.settled()));
  return results.every((result) => result.ok);
}

const setupConfigQueues = new Map<string, Set<{ queue: AsyncWriteQueue }>>();

/**
 * Lists a setup view's configuration queue (Type, workflow and the other
 * settings) under `taskId` until its queued writes have settled after the
 * returned release, so a cross-project move reads the task only after them.
 */
export function registerSetupConfigQueue(taskId: string, queue: AsyncWriteQueue): () => void {
  const entries = setupConfigQueues.get(taskId) ?? new Set();
  const entry = { queue };
  entries.add(entry);
  setupConfigQueues.set(taskId, entries);
  return () => {
    void queue.settled().then(() => {
      entries.delete(entry);
      if (entries.size === 0 && setupConfigQueues.get(taskId) === entries) {
        setupConfigQueues.delete(taskId);
      }
    });
  };
}

/** The configuration queues of `taskId` and their failure counts, captured when a move starts. */
export interface SetupConfigWitness {
  queues: { queue: AsyncWriteQueue; failures: number }[];
}

export function captureSetupConfigQueues(taskId: string): SetupConfigWitness {
  const queues = new Set([...(setupConfigQueues.get(taskId) ?? [])].map(({ queue }) => queue));
  return { queues: [...queues].map((queue) => ({ queue, failures: queue.failureRevision() })) };
}

/**
 * Resolves once every captured configuration queue has drained: false when
 * one of them failed a write since capture (Go's barrier semantics: an earlier
 * refusal, already shown and reverted, does not hold a later reader). The
 * captured queues are compared, not the registry, so a setup view unmounting
 * during the wait cannot hide its failure.
 */
export async function setupConfigWritesSettled(witness: SetupConfigWitness): Promise<boolean> {
  await Promise.all(witness.queues.map(({ queue }) => queue.settled()));
  return witness.queues.every(({ queue, failures }) => queue.failureRevision() === failures);
}
