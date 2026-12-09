import { asc, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { slackInstallationSecrets } from "@/server/db/schema";

/** Raw storage for the e2e-gated app-secret inspector. */
export function inspectSlackAppSecretStorage(db: AppDb, accountId: string) {
  return db
    .select({
      accountIntegrationId: slackInstallationSecrets.accountIntegrationId,
      botToken: slackInstallationSecrets.botToken,
      signingSecret: slackInstallationSecrets.signingSecret,
      botTokenFingerprint: slackInstallationSecrets.botTokenFingerprint,
    })
    .from(slackInstallationSecrets)
    .where(eq(slackInstallationSecrets.accountId, accountId))
    .orderBy(asc(slackInstallationSecrets.accountIntegrationId));
}
