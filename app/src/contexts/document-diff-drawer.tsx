"use client";

import { createContext, useCallback, useContext, useState, type ReactNode } from "react";
import type { DocumentDiffTarget } from "@/lib/document-diff-client";
import { usePageScopedStack } from "@/hooks/use-page-scoped-stack";

export type { DocumentDiffTarget } from "@/lib/document-diff-client";

export type OpenDocumentDiffInput =
  | {
      projectId: string;
      taskId: string;
      target: Extract<DocumentDiffTarget, { kind: "proposal_diff" }>;
      resultAttemptRef?: string;
    }
  | {
      projectId: string;
      taskId: string;
      target: Extract<DocumentDiffTarget, { kind: "revision_diff" }>;
      /** Set for a Result revision item: the read accepts only its frozen base pair. */
      resultAttemptRef?: string;
    };

export type OpenDocumentProposalDiffInput = Omit<
  Extract<OpenDocumentDiffInput, { target: { kind: "proposal_diff" } }>,
  "target"
> & { proposalRef: string };

export type OpenDocumentRevisionDiffInput = Omit<
  Extract<OpenDocumentDiffInput, { target: { kind: "revision_diff" } }>,
  "target"
> & {
  documentRef: string;
  fromRef: string | null;
  toRef: string;
};

export interface OpenMemoryDiffInput {
  projectId: string;
  taskId: string;
  /** The task's combined change to this memory. */
  target: { kind: "memory_diff"; seq: number };
}

export type DocumentOnlyDiffDrawerEntry = OpenDocumentDiffInput & { expanded: boolean };
export type MemoryDiffDrawerEntry = OpenMemoryDiffInput & { expanded: boolean };
export type DocumentDiffDrawerEntry = DocumentOnlyDiffDrawerEntry | MemoryDiffDrawerEntry;

interface DocumentDiffDrawerContextValue {
  stack: DocumentDiffDrawerEntry[];
  openDocumentDiff: (input: OpenDocumentDiffInput) => void;
  openMemoryDiff: (input: OpenMemoryDiffInput) => void;
  openDocumentProposalDiff: (input: OpenDocumentProposalDiffInput) => void;
  openDocumentRevisionDiff: (input: OpenDocumentRevisionDiffInput) => void;
  closeAt: (index: number) => void;
  closeTop: () => void;
  setExpandedAt: (index: number, expanded: boolean) => void;
}

const DocumentDiffDrawerContext = createContext<DocumentDiffDrawerContextValue | null>(null);

export function useDocumentDiffDrawer(): DocumentDiffDrawerContextValue | null {
  return useContext(DocumentDiffDrawerContext);
}

/** Shared change-review stack for document and memory rows, Result items, and canonical-ref links. */
export function DocumentDiffDrawerProvider({ children }: { children: ReactNode }) {
  const [stack, setStack] = useState<DocumentDiffDrawerEntry[]>([]);
  usePageScopedStack(() => {
    setStack([]);
  });

  const openDocumentDiff = useCallback((input: OpenDocumentDiffInput) => {
    setStack((current) => [...current, { ...input, expanded: false }]);
  }, []);

  const openMemoryDiff = useCallback((input: OpenMemoryDiffInput) => {
    setStack((current) => [...current, { ...input, expanded: false }]);
  }, []);

  const openDocumentProposalDiff = useCallback(
    ({ projectId, taskId, proposalRef, resultAttemptRef }: OpenDocumentProposalDiffInput) => {
      openDocumentDiff({
        projectId,
        taskId,
        target: { kind: "proposal_diff", proposalRef },
        ...(resultAttemptRef === undefined ? {} : { resultAttemptRef }),
      });
    },
    [openDocumentDiff],
  );

  const openDocumentRevisionDiff = useCallback(
    ({
      projectId,
      taskId,
      documentRef,
      fromRef,
      toRef,
      resultAttemptRef,
    }: OpenDocumentRevisionDiffInput) => {
      openDocumentDiff({
        projectId,
        taskId,
        target: { kind: "revision_diff", documentRef, fromRef, toRef },
        ...(resultAttemptRef === undefined ? {} : { resultAttemptRef }),
      });
    },
    [openDocumentDiff],
  );

  const closeAt = useCallback((index: number) => {
    setStack((current) => current.filter((_, candidate) => candidate !== index));
  }, []);

  const closeTop = useCallback(() => {
    setStack((current) => current.slice(0, -1));
  }, []);

  const setExpandedAt = useCallback((index: number, expanded: boolean) => {
    setStack((current) =>
      current.map((entry, candidate) => (candidate === index ? { ...entry, expanded } : entry)),
    );
  }, []);

  return (
    <DocumentDiffDrawerContext.Provider
      value={{
        stack,
        openDocumentDiff,
        openMemoryDiff,
        openDocumentProposalDiff,
        openDocumentRevisionDiff,
        closeAt,
        closeTop,
        setExpandedAt,
      }}
    >
      {children}
    </DocumentDiffDrawerContext.Provider>
  );
}
