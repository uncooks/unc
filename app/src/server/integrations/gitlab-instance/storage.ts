import { and, eq } from "drizzle-orm";
import { decryptGitlabInstanceSecret } from "@/server/app-secrets";
import { gitlabInstanceConfigSchema } from "@/server/db/json-types";
import { accountIntegrations } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

const selection = {
  id: accountIntegrations.id,
  accountId: accountIntegrations.accountId,
  externalId: accountIntegrations.externalId,
  config: accountIntegrations.config,
};

interface GitlabInstancePublicFields {
  host: string;
  applicationId: string;
  secretLast4: string | null;
  health: "configured";
}

export function gitlabInstancePublicFields(row: {
  id: string;
  externalId: string | null;
  config: (typeof accountIntegrations.$inferSelect)["config"];
}): GitlabInstancePublicFields {
  const config = gitlabInstanceConfigSchema.parse(row.config);
  if (!row.externalId) throw new Error("Invalid GitLab instance host");
  return {
    host: row.externalId,
    applicationId: config.applicationId,
    secretLast4: decryptGitlabInstanceSecret(row.id, config.clientSecretCiphertext).slice(-4),
    health: "configured" as const,
  };
}

function credentials(row: {
  id: string;
  accountId: string;
  externalId: string | null;
  config: (typeof accountIntegrations.$inferSelect)["config"];
}) {
  const config = gitlabInstanceConfigSchema.parse(row.config);
  if (!row.externalId) throw new Error("Invalid GitLab instance host");
  return {
    id: row.id,
    accountId: row.accountId,
    host: row.externalId,
    applicationId: config.applicationId,
    clientSecret: decryptGitlabInstanceSecret(row.id, config.clientSecretCiphertext),
  };
}

/** Server-only provider credentials, decrypted for one operation. */
export async function loadGitlabInstances(db: AppDbOrTx) {
  const rows = await db
    .select(selection)
    .from(accountIntegrations)
    .where(eq(accountIntegrations.provider, "gitlab_instance"));
  return rows.map(credentials);
}

export async function loadGitlabInstance(db: AppDbOrTx, id: string) {
  const [row] = await db
    .select(selection)
    .from(accountIntegrations)
    .where(and(eq(accountIntegrations.id, id), eq(accountIntegrations.provider, "gitlab_instance")))
    .limit(1);
  return row ? credentials(row) : null;
}
