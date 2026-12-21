"use client";

import { useEffect, useMemo, useSyncExternalStore } from "react";
import { hashKey, useQueryClient, type QueryCache } from "@tanstack/react-query";
import { trpc } from "@/components/providers";
import { useChatVerbose } from "@/components/chat-verbose";
import { commandOverlay } from "@/lib/command-overlay";
import type { CommandOverlayEntry } from "@/lib/command-contract";
import type { CommandReconciliation, CommandEvidence } from "@/lib/command-reconciliation";
import { jsonValueSchema } from "@/lib/json-value";
import {
  parseUiEventBatchMessage,
  UI_WIRE_CAPABILITY_PARAMS,
  UI_WIRE_EVENT_TAIL_PARAM,
  type UiEventWire,
} from "@/lib/ui-event-wire";
import { mergeTaskCatchUpEvents } from "@/hooks/use-task-ui-events";
import { isClientCacheGeneration } from "@/lib/client-cache/generation";

export function chatCommandEvidence(
  taskId: string,
  events: readonly UiEventWire[],
  floor?: string | null,
) {
  return {
    taskId,
    eventIds: events.map((event) => event.id),
    commandIds: events.flatMap((event) => {
      if (
        event.payload.type === "UserChatDeliveryRetried" ||
        event.payload.type === "UserChatRouteRetried"
      )
        return [event.payload.attemptId];
      if (
        ![
          "UserChat",
          "UserApprovePlan",
          "UserRejectPlan",
          "UserPlanComments",
          "SystemInput",
          "UserDiffComments",
          "UserResultDecision",
        ].includes(event.payload.type) ||
        !("commandId" in event.payload)
      )
        return [];
      return typeof event.payload.commandId === "string" ? [event.payload.commandId] : [];
    }),
    eventsVisibleAfterId: floor,
  };
}

/** Sorted, space-joined attempt ids of this task's accepted agent commands. */
export function pendingAgentAttemptKey(
  entries: readonly CommandOverlayEntry[],
  taskId: string | undefined,
): string {
  if (!taskId) return "";
  const ids = new Set<string>();
  for (const entry of entries) {
    if (
      entry.surface === "agent" &&
      entry.taskId === taskId &&
      entry.state === "accepted" &&
      entry.outcome?.attemptId
    )
      ids.add(entry.outcome.attemptId);
  }
  // `task.agentCommandAttempts` reads at most 50; polling reaches the rest.
  return [...ids].sort().slice(0, 50).join(" ");
}

/** Observe only the exact query keys that provide this task's command evidence. */
export function observeTaskCommandQueries(
  queryCache: QueryCache,
  input: { projectId: string; taskId: string },
  observe: () => void,
): () => void {
  const hashes = new Set(
    ["planSlice", "todoSlice", "resultSlice", "taskMetaSlice"]
      .map((path) => hashKey([["task", path], { input, type: "query" }]))
      .concat([
        hashKey([
          ["task", "entity"],
          { input: { projectId: input.projectId, id: input.taskId }, type: "query" },
        ]),
      ]),
  );
  observe();
  return queryCache.subscribe((event) => {
    if ((event.type === "added" || event.type === "updated") && hashes.has(event.query.queryHash))
      observe();
  });
}

/**
 * The `/api/task-events` read a chat or event-settled command waits on. With
 * the command's event id it is a bounded tail: `after` is the id's prefix, so
 * the read starts at the command event, and `tail=1` marks that bound as a
 * lower bound rather than a resume cursor, so no horizon is certified.
 */
export function commandEvidenceEventsUrl(
  taskId: string,
  eventId: string | null,
  verbose: boolean,
): string {
  const params = new URLSearchParams({
    verbose: verbose ? "1" : "0",
    ...UI_WIRE_CAPABILITY_PARAMS,
  });
  if (eventId) {
    params.set(UI_WIRE_EVENT_TAIL_PARAM, "1");
    params.set("after", eventId.slice(0, -1));
  }
  return `/api/task-events/${encodeURIComponent(taskId)}?${params}`;
}

export function useTaskCommandReconciliation(
  projectId: string,
  taskId?: string,
): CommandReconciliation {
  const utils = trpc.useUtils();
  const queryClient = useQueryClient();
  const verbose = useChatVerbose();
  // Agent command evidence is read only while a command waits for it. Frames
  // naming the `agents` slice invalidate this query, so it refetches with the
  // agent rows it depends on.
  const attemptKey = useSyncExternalStore(
    commandOverlay.subscribe,
    () => pendingAgentAttemptKey(commandOverlay.getSnapshot(), taskId),
    () => "",
  );
  const attemptIds = useMemo(() => (attemptKey ? attemptKey.split(" ") : []), [attemptKey]);
  const attemptQuery = trpc.task.agentCommandAttempts.useQuery(
    { projectId, taskId: taskId ?? "", attemptIds },
    { enabled: !!taskId && attemptIds.length > 0 },
  );
  useEffect(() => {
    for (const evidence of attemptQuery.data ?? []) commandOverlay.observeAttempt(evidence);
  }, [attemptQuery.data]);
  useEffect(() => {
    if (!taskId) return;
    const input = { projectId, taskId };
    const observe = () => {
      const plan = utils.task.planSlice.getData(input);
      const todo = utils.task.todoSlice.getData(input);
      const result = utils.task.resultSlice.getData(input);
      const floor = utils.task.taskMetaSlice.getData(input)?.task.eventsVisibleAfterId;
      const entity = utils.task.entity.getData({ projectId, id: taskId });
      if (entity?.version != null)
        commandOverlay.observeSlice({ taskId, surface: "task", viewVersion: entity.version });
      if (plan)
        commandOverlay.observeSlice({ taskId, surface: "plan", viewVersion: plan.viewVersion });
      if (todo)
        commandOverlay.observeSlice({ taskId, surface: "question", viewVersion: todo.viewVersion });
      if (result)
        commandOverlay.observeSlice({ taskId, surface: "result", viewVersion: result.viewVersion });
      if (floor)
        commandOverlay.observeChat({
          taskId,
          eventIds: [],
          commandIds: [],
          eventsVisibleAfterId: floor,
        });
    };
    return observeTaskCommandQueries(queryClient.getQueryCache(), input, observe);
  }, [projectId, taskId, queryClient, utils]);
  return useMemo(
    () => ({
      async refetch(entry, startedAt): Promise<CommandEvidence | CommandEvidence[] | undefined> {
        const id = entry.taskId ?? taskId;
        if (!id || !isClientCacheGeneration(entry.authGeneration)) return undefined;
        const input = { projectId: entry.projectId ?? projectId, taskId: id };
        if (entry.surface === "chat" || entry.outcome?.settleBy === "event") {
          const response = await fetch(
            commandEvidenceEventsUrl(id, entry.outcome?.eventId ?? null, verbose),
            { cache: "no-store" },
          );
          if (!response.ok) throw new Error("Conversation catch-up failed");
          const events = parseUiEventBatchMessage(jsonValueSchema.parse(await response.json()));
          if (!events || !isClientCacheGeneration(entry.authGeneration)) return undefined;
          mergeTaskCatchUpEvents(id, events);
          const meta = await utils.task.taskMetaSlice.fetch(input, { staleTime: 0 });
          const chat = chatCommandEvidence(id, events, meta.task.eventsVisibleAfterId);
          if (entry.surface !== "result") return chat;
          // A Result decision settles on its event and a Result slice read after
          // it, so the slice already shows what the decision started.
          await utils.task.resultSlice.cancel(input);
          const slice = await utils.task.resultSlice.fetch(input, { staleTime: 0 });
          void utils.project.getResultView.invalidate();
          return [
            chat,
            {
              taskId: id,
              surface: "result",
              viewVersion: slice.viewVersion,
              refetchStartedAt: startedAt,
            },
          ];
        }
        switch (entry.surface) {
          case "task": {
            const entityInput = { projectId: input.projectId, id };
            await utils.task.entity.cancel(entityInput);
            const entity = await utils.task.entity.fetch(entityInput, { staleTime: 0 });
            if (entity?.version == null) return undefined;
            return {
              taskId: id,
              surface: "task",
              viewVersion: entity.version,
              refetchStartedAt: startedAt,
            };
          }
          case "question": {
            await utils.task.todoSlice.cancel(input);
            const slice = await utils.task.todoSlice.fetch(input, { staleTime: 0 });
            return {
              taskId: id,
              surface: "question",
              viewVersion: slice.viewVersion,
              refetchStartedAt: startedAt,
            };
          }
          case "plan": {
            await utils.task.planSlice.cancel(input);
            const slice = await utils.task.planSlice.fetch(input, { staleTime: 0 });
            return {
              taskId: id,
              surface: "plan",
              viewVersion: slice.viewVersion,
              refetchStartedAt: startedAt,
            };
          }
          case "result": {
            await utils.task.resultSlice.cancel(input);
            const slice = await utils.task.resultSlice.fetch(input, { staleTime: 0 });
            void utils.project.getResultView.invalidate();
            return {
              taskId: id,
              surface: "result",
              viewVersion: slice.viewVersion,
              refetchStartedAt: startedAt,
            };
          }
          case "agent": {
            const attemptId = entry.outcome?.attemptId;
            if (!attemptId) return undefined;
            // The mounted query can hold this exact key. A stalled read there
            // would otherwise be joined instead of replaced.
            const attemptInput = { ...input, attemptIds: [attemptId] };
            await utils.task.agentCommandAttempts.cancel(attemptInput);
            return utils.task.agentCommandAttempts.fetch(attemptInput, { staleTime: 0 });
          }
        }
      },
      async healEntity(entry) {
        const id = entry.taskId ?? taskId;
        if (id && isClientCacheGeneration(entry.authGeneration)) {
          await utils.task.entity.fetch(
            { projectId: entry.projectId ?? projectId, id },
            { staleTime: 0 },
          );
        }
      },
    }),
    [projectId, taskId, utils, verbose],
  );
}
