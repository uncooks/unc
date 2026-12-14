"use client";

import { useRef } from "react";
import { useAsyncWrite } from "@/hooks/use-async-control";

/** Track a form's submitted generation independently of edits made during the write. */
export function useEditorSubmission(key: string) {
  const generation = useRef(0);
  const submitted = useRef(0);
  const inFlight = useRef(false);
  const status = useAsyncWrite({ key, write: () => Promise.resolve() });
  return {
    changed: () => {
      generation.current += 1;
    },
    matches: () => {
      return generation.current === submitted.current;
    },
    submit: <T>(write: () => Promise<T>) => {
      if (inFlight.current) return;
      inFlight.current = true;
      submitted.current = generation.current;
      // Editor mutations report their own errors (including structured field
      // refusals); their outcome still drives an independent visual edge.
      void status.track(
        Promise.resolve()
          .then(write)
          .then(
            () => ({ ok: true }),
            () => ({ ok: false }),
          )
          .finally(() => {
            inFlight.current = false;
          }),
      );
    },
    asyncProps: status.asyncProps,
  };
}
