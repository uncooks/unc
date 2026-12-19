import { encryptAppSecret } from "@/server/app-secrets";
/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment */
/**
 * Route-level regression for the CI supersede guard on GitLab **merged-results
 * pipelines / merge trains**.
 *
 * For those pipeline configs GitLab reports `object_attributes.sha` as the
 * ephemeral *merge-result* commit (source merged into target), while the PR
 * artifact's `headSha` is recorded from the source-branch tip (MR Hook
 * `last_commit.id` / Push Hook `after`). If the Pipeline Hook keyed the guard on
 * `sha`, it would never equal the recorded head and every CI write would be
 * silently dropped — no sidebar dot, no failure nudge. The route must key on
 * `source_sha` (the source branch head) when present.
 */
import { describe, expect, it, beforeEach, vi } from "vitest";
import { asc, eq } from "drizzle-orm";
import { ulid } from "ulid";
import {
  artifacts,
  projects,
  webhookDeliveries,
  integrationInbox,
  integrationInboxDeliveries,
  integrationReceipts,
} from "@/server/db/schema";
import { POST } from "@/app/api/webhooks/[projectId]/route";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { drainForgeStateFacts } from "../helpers/forge-routing";
import { getDb } from "@/server/db/client";
import { scaffoldTask } from "../helpers/fixtures";

vi.mock("@/server/engine/user-signals", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/engine/user-signals")>()),
  publishCommittedTaskMutation: vi.fn(),
}));

beforeEach(() => {
  process.env.VITEST = "true";
});

async function postPipelineHook(
  projectId: string,
  secret: string,
  body: any,
  event = "Pipeline Hook",
  extraHeaders: Record<string, string> = {},
) {
  const req = new Request(`http://localhost/api/webhooks/${projectId}`, {
    method: "POST",
    headers: {
      "x-gitlab-event": event,
      "x-gitlab-token": secret,
      "content-type": "application/json",
      ...extraHeaders,
    },
    body: JSON.stringify({ project: { id: 7 }, ...body }),
  });
  const response = await POST(req, { params: Promise.resolve({ projectId }) });
  await drainForgeStateFacts(getDb());
  return response;
}

describe("GitLab merged-results pipeline supersede guard keys on source_sha", () => {
  it("applies the pipeline's builds when source_sha matches the recorded head (sha is the merge-result commit)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const secret = "gl-secret";
      await db
        .update(projects)
        .set({
          gitProvider: "gitlab",
          forgeRepoId: "7",
          repoUrl: "https://gitlab.com/o/r",
          webhookSecret: encryptAppSecret(
            { table: "projects", column: "webhook_secret_ciphertext", rowId: s.projectId },
            secret,
          ),
        })
        .where(eq(projects.id, s.projectId));

      const prNumber = 77;
      const artifactId = ulid();
      // Head recorded from the MR/push signal = source-branch tip.
      await db.insert(artifacts).values({
        seq: 1,
        id: artifactId,
        taskId: s.taskId,
        agentId: s.coordinator.id,
        type: "pr",
        title: "PR",
        refData: {
          headSha: "SRCsha",
          headBranch: "feat/x",
          repository: { provider: "gitlab", host: "gitlab.com", forgeRepoId: "7" },
        } as any,
        prNumber,
        prUrl: "https://gitlab.com/o/r/-/merge_requests/77",
        createdAt: new Date(),
      });

      const res = await postPipelineHook(s.projectId, secret, {
        object_attributes: {
          id: 9001,
          status: "success",
          ref: "feat/x",
          sha: "MERGEresultsha", // ephemeral merge-result commit — must NOT be used
          source_sha: "SRCsha", // source branch tip — must be used
        },
        merge_request: { iid: prNumber },
        builds: [{ id: 1, name: "test", status: "success" }],
      });
      expect(res.status).toBe(200);

      const row = (
        await db.select().from(artifacts).where(eq(artifacts.id, artifactId)).limit(1)
      )[0];
      const refData = row?.refData as any;
      // Recorded because source_sha (not the merge-result sha) matched the head.
      expect(refData.ci_test).toBe("success");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  // https://docs.gitlab.com/user/project/integrations/webhooks/#delivery-headers
  it("processes chained Pipeline and Job hooks sharing an event UUID with distinct webhook-id values", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const secret = "gl-secret";
      await db
        .update(projects)
        .set({
          gitProvider: "gitlab",
          forgeRepoId: "7",
          repoUrl: "https://gitlab.com/o/r",
          webhookSecret: encryptAppSecret(
            { table: "projects", column: "webhook_secret_ciphertext", rowId: s.projectId },
            secret,
          ),
        })
        .where(eq(projects.id, s.projectId));
      const artifactId = ulid();
      await db.insert(artifacts).values({
        seq: 2,
        id: artifactId,
        taskId: s.taskId,
        agentId: s.coordinator.id,
        type: "pr",
        title: "PR",
        refData: {
          headSha: "SRCsha",
          headBranch: "feat/x",
          repository: { provider: "gitlab", host: "gitlab.com", forgeRepoId: "7" },
        } as any,
        prNumber: 78,
        prUrl: "https://gitlab.com/o/r/-/merge_requests/78",
        createdAt: new Date(),
      });

      const pipeline = await postPipelineHook(
        s.projectId,
        secret,
        {
          object_attributes: {
            id: 9002,
            status: "running",
            ref: "refs/merge-requests/78/merge",
            sha: "MERGEresultsha",
            source_sha: "SRCsha",
          },
          merge_request: { iid: 78 },
          builds: [
            { id: 1, name: "lint", status: "running" },
            { id: 2, name: "test", status: "created" },
          ],
        },
        "Pipeline Hook",
        { "x-gitlab-event-uuid": "shared-event", "webhook-id": "pipeline-message" },
      );
      expect(pipeline.status).toBe(200);
      const res = await postPipelineHook(
        s.projectId,
        secret,
        {
          object_kind: "build",
          ref: "refs/merge-requests/78/merge",
          sha: "MERGEresultsha",
          pipeline_id: 9002,
          build_id: 2,
          build_name: "test",
          build_status: "running",
          build_started_at: "2026-10-18 08:00:00 UTC",
        },
        "Job Hook",
        { "x-gitlab-event-uuid": "shared-event", "webhook-id": "job-message" },
      );
      expect(res.status).toBe(200);

      const row = (
        await db.select().from(artifacts).where(eq(artifacts.id, artifactId)).limit(1)
      )[0];
      const refData = row?.refData as any;
      expect(refData.ciRun.pipelineId).toBe(9002);
      expect(refData.ciRun.jobs.test).toEqual({
        id: 2,
        name: "test",
        status: "running",
        startedAt: "2026-10-18T08:00:00Z",
      });
      expect(refData.ci_test).toBe("running");
      expect(await db.select().from(webhookDeliveries)).toEqual([]);
      const facts = await db
        .select()
        .from(integrationReceipts)
        .where(eq(integrationReceipts.eventClass, "provider_state_fact"))
        .orderBy(asc(integrationReceipts.occurrenceId));
      expect(facts).toMatchObject(
        ["Job Hook", "Pipeline Hook"].map((event) => ({
          accountId: s.accountId,
          provider: "gitlab",
          connectionKey: `pat:${s.projectId}`,
          occurrenceId: expect.stringContaining(`"core:${event}"`) as string,
          decision: "action",
          reason: "state_fact_recorded",
        })),
      );
      expect(await db.select().from(integrationInbox)).toEqual([]);
      expect(await db.select().from(integrationInboxDeliveries)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
