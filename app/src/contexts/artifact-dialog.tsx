"use client";

import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ArtifactDialog, type ResolvedArtifact } from "@/components/artifact-renderer";

interface ArtifactDialogContextValue {
  /** Show a resolved artifact in the shared dialog. */
  openArtifact: (artifact: ResolvedArtifact) => void;
  openUpload: (id: string) => void;
}

const ArtifactDialogContext = createContext<ArtifactDialogContextValue | null>(null);

export function useArtifactDialogContext(): ArtifactDialogContextValue | null {
  return useContext(ArtifactDialogContext);
}

/**
 * ONE artifact dialog for the whole app.
 *
 * It used to be returned by `useCustomLinkInterceptor` and rendered next to
 * every Markdown surface, which on a large transcript meant ~1000 hidden dialog
 * subtrees mounted to serve at most one open dialog. Every custom-link consumer
 * now dispatches into this instead.
 *
 * The context value is memoized and the open/artifact state is deliberately
 * kept here rather than in the value: consumers are re-rendered by a changing
 * context value, and there are a thousand of them. `children` arrives as a
 * stable element from the layout, so the state updates below re-render only
 * this component and the dialog.
 */
export function ArtifactDialogProvider({ children }: { children: ReactNode }) {
  const [artifact, setArtifact] = useState<ResolvedArtifact | null>(null);
  const [open, setOpen] = useState(false);
  // A link inside the open dialog's body lands here too: the dialog's comment
  // surface decides whether its artifact may be replaced.
  const guardRef = useRef<((next: ResolvedArtifact) => boolean) | null>(null);

  const openArtifact = useCallback((next: ResolvedArtifact) => {
    if (guardRef.current?.(next) === false) return;
    setArtifact(next);
    setOpen(true);
  }, []);

  const openUpload = useCallback(
    (id: string) => {
      openArtifact({ id, source: "upload", type: "file", title: "File", seq: null });
    },
    [openArtifact],
  );
  const value = useMemo(() => ({ openArtifact, openUpload }), [openArtifact, openUpload]);

  return (
    <ArtifactDialogContext.Provider value={value}>
      {children}
      <ArtifactDialog artifact={artifact} open={open} onOpenChange={setOpen} guardRef={guardRef} />
    </ArtifactDialogContext.Provider>
  );
}
