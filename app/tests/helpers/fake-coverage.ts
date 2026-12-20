import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { accountIntegrationProjects, accountIntegrations } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

/** Persist a minimal integration for grant and revision tests. */
export async function seedFakeIntegration(
  db: AppDbOrTx,
  input: {
    accountId: string;
    accessMode?: "all_projects" | "selected_projects";
    displayName?: string;
    id?: string;
  },
): Promise<string> {
  const id = input.id ?? `fake-int-${randomUUID()}`;
  await db.insert(accountIntegrations).values({
    id,
    accountId: input.accountId,
    provider: "slack",
    accessMode: input.accessMode ?? "all_projects",
    displayName: input.displayName ?? "Fake coverage",
  });
  return id;
}

export async function grantFakeIntegration(
  db: AppDbOrTx,
  input: { integrationId: string; accountId: string; projectId: string },
): Promise<void> {
  await db.insert(accountIntegrationProjects).values({
    accountIntegrationId: input.integrationId,
    accountId: input.accountId,
    projectId: input.projectId,
  });
}

/** Bump the access revision only; coverage stays. Fences issued before it fail. */
export async function bumpFakeAccessRevision(db: AppDbOrTx, integrationId: string): Promise<void> {
  await db.execute(sql`UPDATE account_integrations
    SET access_revision = access_revision + 1 WHERE id = ${integrationId}`);
}
