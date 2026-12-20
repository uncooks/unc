import { connectTestRuntime, createTestRuntime } from "./runtime-fixtures";
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import { credentialAccounts, workflows } from "@/server/db/schema";
import { defaultProjectRemote } from "@/server/git/project-remotes";
import type {
  ProjectWebhookIngestInput,
  ProjectWebhookSnapshot,
} from "@/server/git/webhook-ingest";
import { scaffoldTask } from "./fixtures";

export async function seedCommentCommandProject(
  db: AppDb,
  options: { accountId?: string; userId?: string } = {},
) {
  const fixture = await scaffoldTask(db, { ...options, withWorker: false, taskStatus: "running" });
  await db.update(workflows).set({ name: "solo" }).where(eq(workflows.id, fixture.workflowId));
  const { runtimeId } = await createTestRuntime(db, {
    accountId: fixture.accountId,
  });
  await connectTestRuntime(db, runtimeId);
  await db
    .insert(credentialAccounts)
    .values({
      id: ulid(),
      providerId: "github",
      accountId: "77",
      userId: fixture.userId,
    })
    .onConflictDoNothing();
  const remote = await defaultProjectRemote(db, fixture);
  if (!remote?.forgeRepoId) throw new Error("Missing comment fixture attachment");
  const project = {
    id: fixture.projectId,
    accountId: fixture.accountId,
    repoUrl: remote.repoUrl,
    gitProvider: remote.gitProvider,
    forgeRepoId: remote.forgeRepoId,
  };
  return { ...fixture, project, remote, runtimeId };
}

export function issueCommentInput(
  project: ProjectWebhookSnapshot,
  options: { id?: number; deliveryId?: string; body?: string; pr?: boolean } = {},
): ProjectWebhookIngestInput {
  const payload = {
    action: "created",
    sender: { id: 77, login: "writer", type: "User" },
    repository: { id: Number(project.forgeRepoId), html_url: project.repoUrl },
    issue: {
      number: 42,
      title: "Issue title",
      body: "Issue details",
      ...(options.pr ? { pull_request: {} } : {}),
    },
    comment: {
      id: options.id ?? 100,
      updated_at: "2026-10-20T10:00:00.000Z",
      body: options.body ?? "@unc fix broken tests",
      user: { id: 77, login: "writer" },
    },
  };
  return {
    project,
    route: "project",
    event: "issue_comment",
    payload,
    deliveryId: options.deliveryId ?? ulid(),
    payloadHash: createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
  };
}
