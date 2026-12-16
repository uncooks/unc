"use client";

import { useMemo, useState } from "react";
import type { inferRouterInputs } from "@trpc/server";
import type { AppRouter } from "@/server/trpc/router";
import type { BrowserCommandKind } from "@/lib/command-transport";
import type { JsonObject } from "@/lib/json-value";
import type { CommandSurface } from "@/lib/command-contract";
import { useSubmitCommand } from "@/hooks/use-submit-command";
import { useCommandOverlay } from "@/hooks/use-command-overlay";

type Inputs = inferRouterInputs<AppRouter>["task"];
export function useCommandMutation<Kind extends BrowserCommandKind>(
  kind: Kind,
  meta: {
    projectId: string;
    taskId?: string;
    ownerRef: string;
    surface: CommandSurface;
    label: string;
    draft?: JsonObject;
    onPersisted?: () => void;
  },
) {
  const submit = useSubmitCommand();
  const entries = useCommandOverlay(meta.surface, meta.ownerRef);
  const [persisting, setPersisting] = useState(false);
  const isPending = persisting || entries.some((entry) => entry.kind === kind);
  const { projectId, taskId, ownerRef, surface, label, draft, onPersisted } = meta;
  return useMemo(
    () => ({
      isPending,
      isPersisting: persisting,
      async mutateAsync(input: Inputs[Kind], options?: { draftFields?: readonly string[] }) {
        setPersisting(true);
        try {
          const result = await submit({
            kind,
            projectId,
            taskId,
            ownerRef,
            surface,
            label,
            input,
            draft,
            draftFields: options?.draftFields,
          });
          if (result.ok) onPersisted?.();
          return result;
        } finally {
          setPersisting(false);
        }
      },
      mutate(input: Inputs[Kind], options?: { draftFields?: readonly string[] }) {
        setPersisting(true);
        void submit({
          kind,
          projectId,
          taskId,
          ownerRef,
          surface,
          label,
          input,
          draft,
          draftFields: options?.draftFields,
        })
          .then((result) => {
            if (result.ok) onPersisted?.();
          })
          .finally(() => {
            setPersisting(false);
          });
      },
    }),
    [
      submit,
      kind,
      projectId,
      taskId,
      ownerRef,
      surface,
      label,
      isPending,
      persisting,
      draft,
      onPersisted,
    ],
  );
}
