/**
 * A goal task's child-workflow allow-list + per-role config is stored on the
 * goal's `workerAgentOverrides` jsonb column, REUSING the field a regular task
 * uses for its own worker overrides. Child entries use COMPOSITE
 * `"<workflowId>:<roleId>"` keys (values = the config that child role spawns
 * with); the goal's OWN worker (validator) overrides stay as plain role-id keys.
 * Role ids and workflow ids are ULIDs and never contain ":", so the two
 * namespaces never collide. These pure helpers are the single source of the key
 * format, shared by the server (enforcement/dispatch) and the setup-view UI.
 */

export const CHILD_WF_KEY_SEP = ":";

/** Composite `workerAgentOverrides` key for a child workflow's role config. */
export function childConfigKey(workflowId: string, roleId: string): string {
  return `${workflowId}${CHILD_WF_KEY_SEP}${roleId}`;
}

/** Parse a composite child-config key, or null if it is a plain role-id key. */
export function parseChildConfigKey(key: string): { workflowId: string; roleId: string } | null {
  const i = key.indexOf(CHILD_WF_KEY_SEP);
  if (i < 0) return null;
  return { workflowId: key.slice(0, i), roleId: key.slice(i + 1) };
}

/** True for a composite child-workflow key, false for a plain role-id key. */
export function isChildConfigKey(key: string): boolean {
  return key.includes(CHILD_WF_KEY_SEP);
}
