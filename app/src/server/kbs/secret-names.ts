export const SECRET_NAMES = {
  gitPatToken: "git_pat_token",
  gitToken: "git_token",
  /** Account scope, scopeId = the gitlab_bot integration id, bound to the host origin. */
  gitlabBotToken: "gitlab_bot_token",
  mcpBearerToken: "mcp_bearer_token",
  mcpEnvPrefix: "mcp_env:",
  mcpHeaderPrefix: "mcp_header:",
  mcpOauthAccessToken: "mcp_oauth_access_token",
  mcpOauthRefreshToken: "mcp_oauth_refresh_token",
} as const;
