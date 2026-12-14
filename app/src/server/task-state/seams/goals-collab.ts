/**
 * Typed Wave 3 boundary for goal and collaboration projections.
 *
 * These re-exports intentionally do not combine ordering or transactions. They
 * give the composite-state conversion one import boundary while retaining each
 * implementation and its side-effect chain in its owning module.
 */
export { cascadeGoalTerminalForTask, finalizeCancel } from "@/server/engine/goal-terminal-cascade";
export {
  mcpCreateGoalChild,
  mcpUpdateChild,
  mcpCancelGoalChild,
  mcpAcceptResult,
  mcpRequestChanges,
} from "@/server/engine/goal-tools";
export { notifyGoalieOfChild } from "@/server/engine/goal-bridge";
