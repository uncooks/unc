import type { PgTable } from "drizzle-orm/pg-core";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { renewDueRowLease, type DueLeaseColumns } from "@/server/scheduler/due-work";
import type { SlackClient, SlackAttemptOptions } from "../client";

export const CANVAS_JOB_LEASE_MS = 300_000;
export class CanvasLeaseLostError extends Error {
  constructor() {
    super("Canvas work lease lost");
    this.name = "CanvasLeaseLostError";
  }
}

export function canvasLeaseAttempt<T extends PgTable>(
  db: AppDbOrTx,
  columns: DueLeaseColumns<T>,
  id: string,
  token: string,
): () => Promise<void> {
  return async () => {
    if (!(await renewDueRowLease(db, columns, id, token, CANVAS_JOB_LEASE_MS)))
      throw new CanvasLeaseLostError();
  };
}

/** Initial admission also fences injected clients; real clients repeat it on every HTTP attempt. */
export function withCanvasLeaseClient(
  client: SlackClient,
  beforeAttempt: () => Promise<void>,
  readAttempt?: () => Promise<SlackAttemptOptions>,
): SlackClient {
  const combine = async (
    supplied?: SlackAttemptOptions,
    read = false,
  ): Promise<SlackAttemptOptions> => {
    const allocated = read && !supplied?.dispatch ? await readAttempt?.() : undefined;
    const signal =
      allocated?.signal && supplied?.signal
        ? AbortSignal.any([allocated.signal, supplied.signal])
        : (supplied?.signal ?? allocated?.signal);
    return {
      ...allocated,
      ...supplied,
      signal,
      beforeAttempt: async () => {
        await beforeAttempt();
        await allocated?.beforeAttempt?.();
        await supplied?.beforeAttempt?.();
        signal?.throwIfAborted();
      },
    };
  };
  return {
    ...client,
    filesInfoCanvas: async (payload, supplied) => {
      const attempt = await combine(supplied, true);
      await attempt.beforeAttempt?.();
      return client.filesInfoCanvas(payload, attempt);
    },
    canvasesDownloadHtml: async (payload, supplied) => {
      const attempt = await combine(supplied, true);
      await attempt.beforeAttempt?.();
      return client.canvasesDownloadHtml(payload, attempt);
    },
    canvasesSectionsLookup: async (payload, supplied) => {
      const attempt = await combine(supplied, true);
      await attempt.beforeAttempt?.();
      return client.canvasesSectionsLookup(payload, attempt);
    },
    canvasesCreate: async (payload, supplied) => {
      const attempt = await combine(supplied);
      await attempt.beforeAttempt?.();
      return client.canvasesCreate(payload, attempt);
    },
    canvasesDelete: async (payload, supplied) => {
      const attempt = await combine(supplied);
      await attempt.beforeAttempt?.();
      return client.canvasesDelete(payload, attempt);
    },
    canvasesEdit: async (payload, supplied) => {
      const attempt = await combine(supplied);
      await attempt.beforeAttempt?.();
      return client.canvasesEdit(payload, attempt);
    },
    canvasesAccessSet: async (payload, supplied) => {
      const attempt = await combine(supplied);
      await attempt.beforeAttempt?.();
      return client.canvasesAccessSet(payload, attempt);
    },
    canvasesAccessDelete: async (payload, supplied) => {
      const attempt = await combine(supplied);
      await attempt.beforeAttempt?.();
      return client.canvasesAccessDelete(payload, attempt);
    },
    chatPostMessage: async (payload, supplied) => {
      const attempt = await combine(supplied);
      await attempt.beforeAttempt?.();
      return client.chatPostMessage(payload, attempt);
    },
    chatPostMessageWithBeforeAttempt: async (payload, admit) => {
      const combined = async () => {
        await beforeAttempt();
        await admit();
      };
      await combined();
      return client.chatPostMessageWithBeforeAttempt
        ? client.chatPostMessageWithBeforeAttempt(payload, combined)
        : client.chatPostMessage(payload, { beforeAttempt: combined });
    },
  };
}
