/** Maximum project context injected into every agent prompt. */
export const PROJECT_DESCRIPTION_MAX = 333;

/**
 * Maximum length of a project's cleanup command. It is a shell one-liner, not a
 * script — this bound allows practical commands without an unbounded string
 * on the wire.
 */
export const PROJECT_CLEANUP_COMMAND_MAX = 2000;
