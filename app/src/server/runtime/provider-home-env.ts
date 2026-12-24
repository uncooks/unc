/** Provider storage locations are configured on the runtime container. */
export const PROVIDER_HOME_ENV_NAMES = [
  "HOME",
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
  "CODEX_SQLITE_HOME",
  "XDG_DATA_HOME",
  "OPENCODE_DB",
  "OPENCODE_DISABLE_CHANNEL_DB",
] as const;
