"use client";

import {
  createContext,
  useContext,
  useLayoutEffect,
  useMemo,
  useState,
  type Dispatch,
  type SetStateAction,
  type ReactNode,
} from "react";
import type { TranscriptRowState } from "@/lib/chat-transcript-window";

interface RowScope {
  store: TranscriptRowState;
  row: string;
}
const Context = createContext<RowScope | null>(null);

export function TranscriptRowScope({ store, row, children }: RowScope & { children: ReactNode }) {
  const value = useMemo(() => ({ store, row }), [store, row]);
  return <Context value={value}>{children}</Context>;
}

export function useTranscriptDisclosure(
  control: string,
): [boolean, Dispatch<SetStateAction<boolean>>] {
  const scope = useContext(Context);
  const [value, setValue] = useState(() => scope?.store.get(scope.row, control) ?? false);
  const set: Dispatch<SetStateAction<boolean>> = (update) => {
    if (!scope) {
      setValue(update);
      return;
    }
    const next =
      typeof update === "function" ? update(scope.store.get(scope.row, control)) : update;
    scope.store.set(scope.row, control, next);
    setValue(next);
  };
  return [value, set];
}

/** A live editor, upload or row-owned dialog holds its row through scrolling. */
export function useRetainTranscriptRow(active: boolean) {
  const scope = useContext(Context);
  useLayoutEffect(() => {
    if (!active || !scope) return;
    return scope.store.retain(scope.row, {});
  }, [scope, active]);
}
