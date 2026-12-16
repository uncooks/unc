"use client";

import { useCallback } from "react";
import type { inferRouterInputs } from "@trpc/server";
import type { AppRouter } from "@/server/trpc/router";
import type { BrowserCommandKind } from "@/lib/command-transport";
import type { CommandSurface } from "@/lib/command-contract";
import { jsonValueSchema, isJsonObject, type JsonObject } from "@/lib/json-value";
import { browserCommandRequestHash } from "@/lib/browser-command";
import { useCommandOutbox, useCommandQueueScope } from "@/components/command-outbox-provider";

import { commandDraftOwner, useCommandDraftStore } from "@/components/command-draft-provider";
import type { EnqueueResult } from "@/lib/command-outbox";

type Inputs = inferRouterInputs<AppRouter>["task"];
export type CoordinatorStart = Inputs["spawnCoordinator"];
export interface SubmitCommandRequest<Kind extends BrowserCommandKind> {
  kind: Kind;
  projectId: string;
  taskId?: string;
  ownerRef: string;
  surface: CommandSurface;
  label: string;
  input: Inputs[Kind];
  draft?: JsonObject;
  draftFields?: readonly string[];
  preparation?: Inputs["spawnCoordinator"];
}

export function jsonPayload(input: object): JsonObject {
  const json = jsonValueSchema.parse(JSON.parse(JSON.stringify(input)));
  if (!isJsonObject(json)) throw new Error("Command input must be an object");
  return json;
}

export function useSubmitCommand() {
  const outbox = useCommandOutbox();
  const drafts = useCommandDraftStore();
  const queueKey = useCommandQueueScope();
  return useCallback(
    <Kind extends BrowserCommandKind>(
      request: SubmitCommandRequest<Kind>,
    ): Promise<EnqueueResult> => {
      const payload = jsonPayload(request.input);
      const commandId = payload.commandId;
      if (typeof commandId !== "string") throw new Error("Command id is required");
      const snapshot = drafts.capture(
        commandDraftOwner(request.surface, request.ownerRef, {
          todoSeq: typeof payload.todoSeq === "number" ? payload.todoSeq : undefined,
        }),
        commandId,
        request.draft?.values && isJsonObject(request.draft.values) ? request.draft.values : {},
        request.draftFields,
      );
      return outbox
        .enqueue({
          commandId,
          queueKey,
          kind: request.kind,
          projectId: request.projectId,
          taskId: request.taskId,
          ownerRef: request.ownerRef,
          surface: request.surface,
          label: request.label,
          payload,
          draft: { ...request.draft, ...snapshot },
          requestHash: browserCommandRequestHash({ ...payload, commandId }),
          preparation: request.preparation ? jsonPayload(request.preparation) : undefined,
        })
        .then((result) => {
          // A folded click joins a live command and leaves its own draft unused.
          if (!result.ok || result.id !== commandId) drafts.forget(commandId);
          return result;
        });
    },
    [outbox, queueKey, drafts],
  );
}
