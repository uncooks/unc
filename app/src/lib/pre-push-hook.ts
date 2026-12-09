/**
 * Bounds of a project's pre-push hook timeout, in seconds. The runtime runs a
 * repository's `pre-push` hook before every push it makes and kills the hook
 * at this limit. The maximum matches `MAX_PRE_PUSH_HOOK_TIMEOUT_SECS` in
 * runtime/src/wire.rs.
 */
export const PRE_PUSH_HOOK_TIMEOUT_DEFAULT_SECONDS = 600;
export const PRE_PUSH_HOOK_TIMEOUT_MIN_SECONDS = 60;
export const PRE_PUSH_HOOK_TIMEOUT_MAX_SECONDS = 7200;
