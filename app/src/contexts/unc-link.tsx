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
import { toast } from "sonner";
import type { FindingsSelection } from "@/components/validation-findings";
import type { ResolvedArtifact } from "@/components/artifact-renderer";
import { parseCustomLink } from "@/lib/custom-link";
import { usePageScopedStack } from "@/hooks/use-page-scoped-stack";
import type { ReviewTask } from "@/lib/transcript-entity-navigation";
import type {
  UncoverDrawerItem,
  UncoverSearchScope,
  UncoverTaskScope,
} from "@/components/uncover/uncover-ui";

/**
 * The stack of open entity reference surfaces. Pure state: it parses an href and
 * pushes, and that is all.
 *
 * This provider fetches nothing. `UncRefDrawer` opens and resolves inside
 * itself, displaying a spinner, a not-found body, or an error with Retry as
 * appropriate. The interceptor can toast before opening only for malformed
 * hrefs and refs to projects it cannot resolve.
 */

/** What a drawer entry addresses once ids are known. */
export type UncLinkTarget =
  | { kind: "task"; taskId: string }
  /**
   * The task a handoff row hands work to. Opened by the owner task and the
   * handoff's id, because the target is read from the owner's live artifacts:
   * it can be lost, removed or changed while the drawer is open.
   */
  | { kind: "handoff"; taskId: string; handoffId: string }
  /** A canonical task ref, which the task body resolves for itself. */
  | { kind: "taskNumber"; number: number }
  | { kind: "todo"; taskId: string; seq: number }
  | { kind: "document"; documentId: string; revisionId?: string | null }
  /** A canonical document ref, which the document body resolves for itself. */
  | { kind: "documentSeq"; seq: number }
  | { kind: "wireframe"; wire: string; ref: string }
  | { kind: "plan"; taskId: string; planId: string }
  | {
      kind: "result";
      taskId: string;
      resultId: string;
      attemptId: string | null;
      itemRef: string | null;
    }
  | {
      kind: "validation";
      taskId: string;
      selection: FindingsSelection;
      /** Present only when the ref named one finding; its presence shows closed findings. */
      findingRef: string | null;
    }
  | { kind: "artifact"; artifact: ResolvedArtifact }
  /** An uncover topic on unc.sh, focused on the row's item; read with the viewer's own link. */
  | { kind: "uncover"; item: UncoverDrawerItem; taskScope?: UncoverTaskScope }
  /** An uncover search on unc.sh, run with the viewer's own link; each hit opens its topic. */
  | { kind: "uncoverSearch"; search: UncoverSearchScope; taskScope?: UncoverTaskScope };

export interface UncLinkScope {
  projectId?: string;
  /** Keeps a task-owned document editable. See the gate in the click interceptor. */
  actingTaskId?: string;
  /** The surface's own task, across projects: an exact document revision it wrote opens for review. */
  reviewTask?: ReviewTask;
}

export interface UncLinkEntry {
  id: number;
  /** Exactly one of these two. */
  href?: string;
  target?: UncLinkTarget;
  projectId?: string;
  actingTaskId?: string;
  reviewTask?: ReviewTask;
  /**
   * The query-string key this entry was pushed from (`planId`, `result`, `ref`).
   * `UncLinkStack` dedups on it and removes it from the URL when the entry
   * closes: popping without clearing reopens the surface on the next render,
   * and clearing without popping leaves the URL naming a surface that is shut.
   */
  urlKey?: string;
}

/**
 * A wireframe revision open in the editor. It lives here and not in the
 * wireframe drawer because Edit closes that drawer, and the editor has to
 * outlive it.
 */
export interface WireframeEditRequest {
  projectId: string;
  /** The exact revision the editor starts from. */
  ref: string;
  wire: string;
  sourceTaskId?: string;
}

interface UncLinkContextValue {
  stack: UncLinkEntry[];
  wireframeEdit: WireframeEditRequest | null;
  editWireframe: (request: WireframeEditRequest) => void;
  closeWireframeEdit: () => void;
  /** Ref path: parse, toast a malformed href, otherwise push. */
  openUncRef: (href: string, scope?: UncLinkScope & { urlKey?: string }) => void;
  /** Pre-resolved path, for callers holding ids that cannot form a ref. */
  open: (target: UncLinkTarget, scope?: UncLinkScope & { urlKey?: string }) => void;
  /**
   * Removes the entry with this id, wherever it sits.
   *
   * By id and not by position, because a body can close itself while something
   * else is on top of it: approving a plan resolves after the reader has opened
   * one of its validation chips, and the plan's `onResolved` then fires from
   * the second drawer down. Popping the top there dismisses the validation the
   * reader is looking at and leaves the decided plan open — the two surfaces
   * swapped. An already-removed id is a no-op, so a body that resolves twice
   * cannot take an unrelated drawer with it.
   */
  closeEntry: (id: number) => void;
}

const UncLinkContext = createContext<UncLinkContextValue | null>(null);

export function useUncLink(): UncLinkContextValue | null {
  return useContext(UncLinkContext);
}

/** Exported so a test can pin the identity rule: `slice(0, -1)` here is the bug. */
export function withoutEntry(stack: UncLinkEntry[], id: number): UncLinkEntry[] {
  return stack.filter((entry) => entry.id !== id);
}

export function UncLinkProvider({ children }: { children: ReactNode }) {
  const [stack, setStack] = useState<UncLinkEntry[]>([]);
  usePageScopedStack(() => {
    setStack([]);
  });
  const nextId = useRef(1);

  const push = useCallback((entry: Omit<UncLinkEntry, "id">) => {
    setStack((current) => [...current, { ...entry, id: nextId.current++ }]);
  }, []);

  const openUncRef = useCallback(
    (href: string, scope?: UncLinkScope & { urlKey?: string }) => {
      const link = parseCustomLink(href);
      if (link?.kind !== "unc") {
        toast.error("This link is not a valid reference", { description: href });
        return;
      }
      push({
        href,
        projectId: scope?.projectId,
        actingTaskId: scope?.actingTaskId,
        reviewTask: scope?.reviewTask,
        urlKey: scope?.urlKey,
      });
    },
    [push],
  );

  const open = useCallback(
    (target: UncLinkTarget, scope?: UncLinkScope & { urlKey?: string }) => {
      push({
        target,
        projectId: scope?.projectId,
        actingTaskId: scope?.actingTaskId,
        urlKey: scope?.urlKey,
      });
    },
    [push],
  );

  const closeEntry = useCallback((id: number) => {
    setStack((current) => withoutEntry(current, id));
  }, []);

  const [wireframeEdit, setWireframeEdit] = useState<WireframeEditRequest | null>(null);
  const closeWireframeEdit = useCallback(() => {
    setWireframeEdit(null);
  }, []);

  const value = useMemo(
    () => ({
      stack,
      openUncRef,
      open,
      closeEntry,
      wireframeEdit,
      editWireframe: setWireframeEdit,
      closeWireframeEdit,
    }),
    [stack, openUncRef, open, closeEntry, wireframeEdit, closeWireframeEdit],
  );

  return <UncLinkContext.Provider value={value}>{children}</UncLinkContext.Provider>;
}
