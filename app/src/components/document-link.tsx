"use client";

import type { ButtonHTMLAttributes, ReactNode } from "react";
import { useUncLink, type UncLinkScope, type UncLinkTarget } from "@/contexts/unc-link";

/** Where a document row points: by id with an optional exact revision, or by
 *  project-scoped seq when a generic tool row has no resolved document id. */
export type DocumentLinkTarget = { projectId?: string; actingTaskId?: string } & (
  | { documentId: string; seq?: never; revisionId?: string }
  | { documentId?: never; seq: number; revisionId?: never }
);

export function openDocumentLink(
  open: (target: UncLinkTarget, scope?: UncLinkScope) => void,
  target: DocumentLinkTarget,
): void {
  open(
    target.documentId === undefined
      ? { kind: "documentSeq", seq: target.seq }
      : { kind: "document", documentId: target.documentId, revisionId: target.revisionId },
    {
      ...(target.projectId !== undefined ? { projectId: target.projectId } : {}),
      ...(target.actingTaskId !== undefined ? { actingTaskId: target.actingTaskId } : {}),
    },
  );
}

/** Reusable trigger for document rows outside the transcript. */
export function DocumentLink({
  target,
  children,
  disabled,
  onClick,
  ...props
}: Omit<ButtonHTMLAttributes<HTMLButtonElement>, "type"> & {
  target: DocumentLinkTarget;
  children: ReactNode;
}) {
  const uncLink = useUncLink();
  return (
    <button
      {...props}
      type="button"
      disabled={(disabled ?? false) || uncLink === null}
      onClick={(event) => {
        onClick?.(event);
        if (event.defaultPrevented) return;
        if (uncLink) openDocumentLink(uncLink.open, target);
      }}
    >
      {children}
    </button>
  );
}
