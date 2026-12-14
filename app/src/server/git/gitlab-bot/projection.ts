import type { GitlabBotMembership, GitlabBotTokenKind } from "@/server/db/json-types";
import type { accountIntegrations } from "@/server/db/schema";
import { parseGitlabBotConfig } from "./config";

export interface GitlabBotPublicFields {
  host: string;
  botUserId: string;
  botLogin: string;
  tokenKind: GitlabBotTokenKind;
  tokenExpiresAt: string | null;
  tokenLast4: string | null;
  coverageRefreshedAt: string;
  /** Every direct membership at any level. */
  namespaces: GitlabBotMembership[];
}

/** Admin-safe bot fields; the token appears as its last four characters only. */
export function gitlabBotPublicFields(row: {
  config: (typeof accountIntegrations.$inferSelect)["config"];
  tokenLast4: string | null;
}): GitlabBotPublicFields | null {
  const config = parseGitlabBotConfig(row.config);
  if (!config) return null;
  return {
    host: config.host,
    botUserId: config.botUserId,
    botLogin: config.botLogin,
    tokenKind: config.tokenKind,
    tokenExpiresAt: config.tokenExpiresAt,
    tokenLast4: row.tokenLast4,
    coverageRefreshedAt: config.coverageRefreshedAt,
    namespaces: config.namespaces,
  };
}
