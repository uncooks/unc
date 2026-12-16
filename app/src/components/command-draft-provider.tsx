"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";
import { useCommandOutbox } from "@/components/command-outbox-provider";
import { CommandDraftStore } from "@/lib/command-drafts";
import { normalizeLegacyPlanRejectDraft } from "@/lib/plan-comments";
import { commandOverlay } from "@/lib/command-overlay";
import { onClientCacheReset } from "@/lib/client-cache/generation";
import { isJsonObject, jsonValueSchema } from "@/lib/json-value";
import { useUncLink } from "@/contexts/unc-link";
import { trpc } from "@/components/providers";

const fallback = new CommandDraftStore();
const Context = createContext(fallback);

export function commandDraftOwner(
  surface: string,
  ownerRef: string,
  input: { todoSeq?: number } = {},
): string {
  if (surface === "question") return `question:${ownerRef}:${String(input.todoSeq)}`;
  if (surface === "plan") return `plan:${ownerRef}`;
  if (surface === "chat") return `chat:${ownerRef}`;
  return ownerRef;
}

export function CommandDraftProvider({ children }: { children: ReactNode }) {
  const [store] = useState(() => new CommandDraftStore());
  const outbox = useCommandOutbox();
  const uncLink = useUncLink();
  const utils = trpc.useUtils();
  useEffect(
    () =>
      onClientCacheReset(() => {
        store.reset();
      }),
    [store],
  );
  useEffect(
    () =>
      // Refused chat messages stay in the transcript as failed rows; this only
      // sees the commands whose refusal hands the source back to its editor.
      outbox.onRefused((entry) => {
        const draft =
          entry.kind === "rejectPlan" ? normalizeLegacyPlanRejectDraft(entry.draft) : entry.draft;
        store.restore(draft);
        const values = draft?.values;
        if (entry.kind === "rejectPlan" && values && isJsonObject(values)) {
          const host = values.rejectDialog;
          if (host === "inline" || host === "drawer")
            store.planApproval(entry.ownerRef).setRejectHost(host);
        }
        store.forget(entry.commandId);
        const reopen = entry.draft?.reopen;
        if (typeof reopen === "string") uncLink?.openUncRef(reopen, { projectId: entry.projectId });
        else if (
          reopen &&
          typeof reopen === "object" &&
          !Array.isArray(reopen) &&
          reopen.kind === "plan" &&
          typeof reopen.taskId === "string" &&
          typeof reopen.planId === "string" &&
          !uncLink?.stack.some(
            ({ target, projectId }) =>
              projectId === entry.projectId &&
              target?.kind === "plan" &&
              target.taskId === reopen.taskId &&
              target.planId === reopen.planId,
          )
        )
          uncLink?.open(
            { kind: "plan", taskId: reopen.taskId, planId: reopen.planId },
            { projectId: entry.projectId },
          );
        if (entry.taskId && entry.projectId) {
          const input = { projectId: entry.projectId, taskId: entry.taskId };
          void utils.task.actions.invalidate(input);
          void utils.task.planSlice.invalidate(input);
          void utils.task.todoSlice.invalidate(input);
          void utils.task.resultSlice.invalidate(input);
          void utils.task.validationSlice.invalidate(input);
        }
      }),
    [outbox, store, uncLink, utils],
  );
  useEffect(
    () =>
      commandOverlay.onSettled((entry, failure) => {
        if (failure) {
          store.forget(entry.commandId);
          return;
        }
        store.settle(entry.commandId, entry.draft);
        if (entry.surface === "plan") store.settlePlanApproval(entry.ownerRef, entry.commandId);
        // Event evidence settles the row independently of the source slices.
        if (
          entry.taskId &&
          entry.projectId &&
          (entry.surface === "plan" || entry.surface === "question" || entry.surface === "result")
        ) {
          const input = { projectId: entry.projectId, taskId: entry.taskId };
          void utils.task.actions.invalidate(input);
          void utils.task.todoSlice.invalidate(input);
          if (entry.surface === "plan") void utils.task.planSlice.invalidate(input);
          if (entry.surface === "result") {
            void utils.task.resultSlice.invalidate(input);
            void utils.project.getResultView.invalidate();
          }
          if (entry.surface !== "question") void utils.task.validationSlice.invalidate(input);
        }
      }),
    [store, utils],
  );
  return <Context.Provider value={store}>{children}</Context.Provider>;
}

export function useCommandDraftStore() {
  return useContext(Context);
}

export function useCommandDraftState<T>(
  owner: string,
  field: string,
  initial: T,
): [T, Dispatch<SetStateAction<T>>] {
  const store = useCommandDraftStore();
  const [seed, setSeed] = useState(() => ({ owner, value: initial }));
  if (seed.owner !== owner) setSeed({ owner, value: initial });
  const get = useCallback(() => store.get(owner), [store, owner]);
  const values = useSyncExternalStore(store.subscribe, get, get);
  const value = values[field] === undefined ? seed.value : (values[field] as T);
  const set = useCallback<Dispatch<SetStateAction<T>>>(
    (update) => {
      const current = store.get(owner)[field];
      const next =
        typeof update === "function"
          ? (update as (previous: T) => T)(current === undefined ? seed.value : (current as T))
          : update;
      store.set(owner, field, jsonValueSchema.parse(JSON.parse(JSON.stringify(next))));
    },
    [store, owner, field, seed],
  );
  return [value, set];
}
