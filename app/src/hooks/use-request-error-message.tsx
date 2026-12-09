"use client";

import { createContext, useCallback, useContext, type ReactNode } from "react";
import { errorDetail } from "@/lib/error-text";
import { isTransportError } from "@/lib/server-reachability";

const HideTransportErrorsContext = createContext(false);

/** Onboarding uses the global connection edge instead of inline transport errors. */
export function HideTransportErrors({ children }: { children: ReactNode }) {
  return (
    <HideTransportErrorsContext.Provider value={true}>
      {children}
    </HideTransportErrorsContext.Provider>
  );
}

export function useRequestErrorMessage() {
  const hide = useContext(HideTransportErrorsContext);
  return useCallback(
    // eslint-disable-next-line @typescript-eslint/no-restricted-types -- formatter accepts caught values.
    (error: unknown, format: (error: unknown) => string = errorDetail): string | null =>
      error == null || (hide && isTransportError(error)) ? null : format(error),
    [hide],
  );
}
