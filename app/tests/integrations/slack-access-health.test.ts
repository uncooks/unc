import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { slackInstallationSecrets } from "@/server/db/schema";
import { loadSlackBindingContext } from "@/server/integrations/slack/access";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { seedSlackIntegration } from "../helpers/slack";

describe("Slack binding health fence", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  let scaffold: ScaffoldResult;
  let bindingId: string;
  let installationId: string;

  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
    scaffold = await scaffoldTask(db, { taskNumber: 5490, taskSlug: "slack-health-fence" });
    const seeded = await seedSlackIntegration(db, scaffold);
    bindingId = seeded.binding.id;
    installationId = seeded.integration.id;
  });

  afterAll(async () => {
    await destroyTestDatabase(pglite);
  });

  it("rejects normal binding loads while provider-owned health is unhealthy", async () => {
    await db
      .update(slackInstallationSecrets)
      .set({ healthError: "invalid_auth", healthCheckedAt: new Date() })
      .where(eq(slackInstallationSecrets.accountIntegrationId, installationId));

    await expect(
      loadSlackBindingContext(db, { bindingId, projectId: scaffold.projectId }),
    ).resolves.toBeNull();
  });

  it("rejects an installation that has never completed a health check", async () => {
    await db
      .update(slackInstallationSecrets)
      .set({ healthError: null, healthCheckedAt: null })
      .where(eq(slackInstallationSecrets.accountIntegrationId, installationId));

    await expect(
      loadSlackBindingContext(db, { bindingId, projectId: scaffold.projectId }),
    ).resolves.toBeNull();
  });
});
