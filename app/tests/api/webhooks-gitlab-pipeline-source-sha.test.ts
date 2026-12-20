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
import { eq } from "drizzle-orm";
import { createHmac } from "node:crypto";
import { ulid } from "ulid";
import {
  artifacts,
  webhookDeliveries,
  integrationInbox,
  integrationInboxDeliveries,
} from "@/server/db/schema";
import { POST } from "@/app/api/webhooks/[projectId]/[remoteId]/route";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask, seedFixtureRemoteHook } from "../helpers/fixtures";
import { seedProjectGitToken } from "../helpers/secrets";
import { defaultProjectRemote } from "@/server/git/project-remotes";

vi.mock("@/server/engine/user-signals", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/engine/user-signals")>()),
  publishCommittedTaskMutation: vi.fn(),
}));

beforeEach(() => {
  process.env.VITEST = "true";
});

async function postPipelineHook(
  installed: { projectId: string; remoteId: string; url: string },
  secret: string,
  body: any,
  event = "Pipeline Hook",
  extraHeaders: Record<string, string> = {},
) {
  const raw = JSON.stringify({ project: { id: 7, web_url: "https://gitlab.com/o/r" }, ...body });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const id = extraHeaders["webhook-id"] ?? "pipeline-source";
  const auth: Record<string, string> = secret.startsWith("whsec_")
    ? {
        "webhook-id": id,
        "webhook-timestamp": timestamp,
        "webhook-signature": `v1,${createHmac("sha256", Buffer.from(secret.slice(6), "base64"))
          .update(`${id}.${timestamp}.${raw}`)
          .digest("base64")}`,
      }
    : { "x-gitlab-token": secret };
  const req = new Request(installed.url, {
    method: "POST",
    headers: {
      "x-gitlab-event": event,
      "content-type": "application/json",
      ...extraHeaders,
      ...auth,
    },
    body: raw,
  });
  const response = await POST(req, { params: Promise.resolve(installed) });
  return response;
}

describe("GitLab merged-results pipeline supersede guard keys on source_sha", () => {
  it("stages the pipeline for source_sha, not the merge-result commit", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        repository: { repoUrl: "https://gitlab.com/o/r", forgeRepoId: "7" },
      });
      const remote = await defaultProjectRemote(db, s);
      if (!remote) throw new Error("Missing GitLab attachment");
      const secret = "gl-secret";
      const installed = await seedFixtureRemoteHook(db, { ...s, remoteId: remote.id }, secret);
      await seedProjectGitToken(db, s);

      const prNumber = 77;
      const artifactId = ulid();
      // Head recorded from the MR/push signal = source-branch tip.
      await db.insert(artifacts).values({
        seq: 1,
        id: artifactId,
        taskId: s.taskId,
        projectId: s.projectId,
        agentId: s.coordinator.id,
        type: "pr",
        title: "PR",
        refData: {
          headSha: "a".repeat(40),
          headBranch: "feat/x",
          repository: { provider: "gitlab", host: "gitlab.com", forgeRepoId: "7" },
        } as any,
        prNumber,
        prUrl: "https://gitlab.com/o/r/-/merge_requests/77",
        createdAt: new Date(),
      });

      const res = await postPipelineHook(installed, secret, {
        object_attributes: {
          id: 9001,
          status: "success",
          ref: "feat/x",
          sha: "b".repeat(40), // ephemeral merge-result commit — must NOT be used
          source_sha: "a".repeat(40), // source branch tip — must be used
        },
        merge_request: { iid: prNumber },
        builds: [{ id: 1, name: "test", status: "success" }],
      });
      expect(res.status).toBe(200);

      const [fact] = await db.select().from(integrationInbox);
      expect(fact).toMatchObject({
        eventType: "gitlab.ci.state",
        payload: {
          ci: {
            headSha: "a".repeat(40),
            sourceSha: "a".repeat(40),
            pipelineSha: "b".repeat(40),
            mergeRequestIid: prNumber,
          },
        },
      });
      const [artifact] = await db.select().from(artifacts).where(eq(artifacts.id, artifactId));
      expect(artifact?.refData).not.toHaveProperty("ci_test");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  // https://docs.gitlab.com/user/project/integrations/webhooks/#delivery-headers
  it("processes chained Pipeline and Job hooks sharing an event UUID with distinct webhook-id values", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        repository: { repoUrl: "https://gitlab.com/o/r", forgeRepoId: "7" },
      });
      const remote = await defaultProjectRemote(db, s);
      if (!remote) throw new Error("Missing GitLab attachment");
      const secret = "whsec_" + Buffer.alloc(32, 7).toString("base64");
      const installed = await seedFixtureRemoteHook(db, { ...s, remoteId: remote.id }, secret);
      await seedProjectGitToken(db, s);
      const artifactId = ulid();
      await db.insert(artifacts).values({
        seq: 2,
        id: artifactId,
        taskId: s.taskId,
        projectId: s.projectId,
        agentId: s.coordinator.id,
        type: "pr",
        title: "PR",
        refData: {
          headSha: "a".repeat(40),
          headBranch: "feat/x",
          repository: { provider: "gitlab", host: "gitlab.com", forgeRepoId: "7" },
        } as any,
        prNumber: 78,
        prUrl: "https://gitlab.com/o/r/-/merge_requests/78",
        createdAt: new Date(),
      });

      const pipeline = await postPipelineHook(
        installed,
        secret,
        {
          object_attributes: {
            id: 9002,
            status: "running",
            ref: "refs/merge-requests/78/merge",
            sha: "b".repeat(40),
            source_sha: "a".repeat(40),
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
        installed,
        secret,
        {
          object_kind: "build",
          ref: "refs/merge-requests/78/merge",
          sha: "b".repeat(40),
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

      const facts = await db.select().from(integrationInbox);
      expect(facts).toHaveLength(2);
      expect(facts.every((fact) => fact.eventType === "gitlab.ci.state")).toBe(true);
      const receipts = await db.select().from(webhookDeliveries);
      expect(receipts).toHaveLength(2);
      expect(receipts[0]?.deliveryId).not.toBe(receipts[1]?.deliveryId);
      expect(receipts.every((r) => r.deliveryId.startsWith("gitlab-local:"))).toBe(true);
      expect(
        receipts.every(
          (r) => r.scope === "remote" && r.remoteId === installed.remoteId && r.status === "done",
        ),
      ).toBe(true);
      expect(await db.select().from(integrationInboxDeliveries)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
