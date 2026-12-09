"use client";

import { lazyComponent } from "@/components/lazy-component";
import { useMemoryLinkContext } from "@/contexts/memory-link";
import { useRoleLinkContext } from "@/contexts/role-link";
import { useWorkflowLinkContext } from "@/contexts/workflow-link";
import { useDiffDrawerContext } from "@/contexts/diff-drawer";
import { useDocumentDiffDrawer } from "@/contexts/document-diff-drawer";

/**
 * Layout-mounted gates for the drawer stacks.
 *
 * Every page mounts these, and each stack renders nothing until something is
 * opened. The gate reads only the context, so the stack body (memory preview,
 * role avatars, the diff viewer and its tokenizer) loads on the first open.
 * Each gate repeats its body's own empty check; the body keeps it too, so a
 * gate that let one through still renders nothing.
 * `preloadShellOverlays` fetches the same modules once the page is idle.
 */

const MemoryLinkStackBody = lazyComponent(() =>
  import("@/components/memory-link-stack").then((m) => m.MemoryLinkStack),
);
const RoleLinkStackBody = lazyComponent(() =>
  import("@/components/role-link-stack").then((m) => m.RoleLinkStack),
);
const WorkflowLinkStackBody = lazyComponent(() =>
  import("@/components/workflow-link-stack").then((m) => m.WorkflowLinkStack),
);
const DiffDrawerStackBody = lazyComponent(() =>
  import("@/components/diff-drawer-stack").then((m) => m.DiffDrawerStack),
);
const DocumentDiffDrawerStackBody = lazyComponent(() =>
  import("@/components/document-diff-drawer-stack").then((m) => m.DocumentDiffDrawerStack),
);

export function MemoryLinkStack() {
  const ctx = useMemoryLinkContext();
  if (!ctx || (ctx.stack.length === 0 && ctx.searchState === null)) return null;
  return <MemoryLinkStackBody />;
}

export function RoleLinkStack() {
  const ctx = useRoleLinkContext();
  if (!ctx || ctx.stack.length === 0) return null;
  return <RoleLinkStackBody />;
}

export function WorkflowLinkStack() {
  const ctx = useWorkflowLinkContext();
  if (!ctx || ctx.stack.length === 0) return null;
  return <WorkflowLinkStackBody />;
}

export function DiffDrawerStack() {
  const ctx = useDiffDrawerContext();
  if (!ctx || ctx.stack.length === 0) return null;
  return <DiffDrawerStackBody />;
}

export function DocumentDiffDrawerStack() {
  const ctx = useDocumentDiffDrawer();
  if (!ctx || ctx.stack.length === 0) return null;
  return <DocumentDiffDrawerStackBody />;
}
