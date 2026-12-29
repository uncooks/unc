import { recordImportedProviderObservationInTransaction } from "@/server/engine/documents";
import { mutateEditableSlackCanvas } from "@/server/integrations/slack/canvas-mutation-service";
import { dispatchFakeSlackAttempt } from "../helpers/fake-slack";
import { expectRowLockWait, nowaitProbe } from "../helpers/postgres-lock-probes";
import { lockAccountNotDeleting } from "@/server/db/account-deletion-authority";
import { randomUUID } from "node:crypto";
import { isJsonObject } from "@/lib/json-value";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { updateTaskPolicy } from "../helpers/fixtures";
import { encryptSlackInstallationSecrets } from "@/server/app-secrets";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import {
  documentKinds,
  documentRevisions,
  documents,
  integrationActionReceipts,
  integrationOutbox,
  slackResultCardProjections,
} from "@/server/db/schema";
import {
  GENERAL_DOCUMENT_KIND_DESCRIPTION,
  GENERAL_DOCUMENT_KIND_NAME,
} from "@/lib/document-markdown";
import { formatDocumentRevisionRef } from "@/lib/unc-ref";
function revisionContentHash(title: string, body: string): string {
  return `sha256:${createHash("sha256").update(`${title}\n${body}`).digest("hex")}`;
}
import {
  lockProviderBindingContext,
  type LockedProviderBindingTarget,
} from "@/server/integrations/access";
import {
  bindProviderDocument,
  upsertProviderEntity,
} from "@/server/integrations/provider-entities";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { must } from "../helpers/assert";
import { scaffoldTask, scaffoldTaskDocumentSource } from "../helpers/fixtures";
import { seedSlackTaskChannel, seedSlackIntegration } from "../helpers/slack";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { acceptResultAttempt } from "@/server/engine/results/review";
import { resolveTaskState } from "@/server/task-state/resolve";
import { insertDocumentFixtures } from "../helpers/document-fixtures";
import { createIntegrationOutboxDispatchJob } from "@/server/integrations/outbound/processor";
import { setSlackRoutingClientFactory } from "@/server/integrations/slack/routing-provider";
import { runSlackCoreJobPass } from "../helpers/slack-core";
import { createFakeSlackClient } from "../helpers/fake-slack";

interface FixtureIds {
  accountId: string;
  projectId: string;
  taskId: string;
  attemptId: string;
  resultId: string;
}

describePostgres("Result card and provider action concurrency", () => {
  let env: PostgresTestEnv;
  let first: PostgresSession;
  let second: PostgresSession;
  let fixture: FixtureIds;
  const originalPublicOrigin = process.env.UNC_PUBLIC_URL;

  function ids(prefix: string): FixtureIds {
    return {
      accountId: `${prefix}-account`,
      projectId: `${prefix}-project`,
      taskId: `${prefix}-task`,
      attemptId: `${prefix}-attempt`,
      resultId: `${prefix}-result`,
    };
  }

  async function seedFixture(prefix: string): Promise<FixtureIds> {
    const fixture = ids(prefix);
    const encrypted = encryptSlackInstallationSecrets(
      `${prefix}-installation`,
      `xoxb-${prefix}`,
      `secret-${prefix}`,
    );
    await first.query(`
      INSERT INTO accounts (id, slug, created_at)
      VALUES ('${fixture.accountId}', '${fixture.accountId}', now());
      INSERT INTO users (id, name, email)
      VALUES ('${prefix}-user', '${prefix} user', '${prefix}@example.test');
      INSERT INTO members (id, organization_id, user_id, role, created_at)
      VALUES ('${prefix}-member', '${fixture.accountId}', '${prefix}-user', 'owner', now());
      INSERT INTO projects (id, slug, account_id)
      VALUES ('${fixture.projectId}', '${fixture.projectId}', '${fixture.accountId}');
      INSERT INTO roles (id, project_id, name, description, system_prompt, agent)
      VALUES ('${prefix}-role', '${fixture.projectId}', 'Coordinator', '', '', '{}');
      INSERT INTO workflows (id, project_id, name, coordinator_role_id)
      VALUES ('${prefix}-workflow', '${fixture.projectId}', 'Default', '${prefix}-role');
      INSERT INTO account_integrations (
        id, account_id, provider, display_name, lifecycle_revision, access_revision
      ) VALUES (
        '${prefix}-installation', '${fixture.accountId}', 'slack', 'Slack', 2, 3
      );
      INSERT INTO slack_installation_secrets (
        account_integration_id, account_id, provider, external_workspace_id,
        bot_token_ciphertext, signing_secret_ciphertext, bot_token_fingerprint, bot_user_id, self_serve_claim_enabled, health_checked_at
      ) VALUES (
        '${prefix}-installation', '${fixture.accountId}', 'slack', 'T_${prefix}',
        '${encrypted.botToken}', '${encrypted.signingSecret}', '${encrypted.botTokenFingerprint}', 'U_${prefix}', true, now()
      );
      INSERT INTO external_identities (
        id, account_id, provider, external_workspace_id, external_user_id,
        user_id, provenance, mapped_by_user_id
      ) VALUES (
        '${prefix}-identity', '${fixture.accountId}', 'slack', 'T_${prefix}',
        'U_PROVIDER_ACTOR', '${prefix}-user', 'admin_mapping', '${prefix}-user'
      );
      INSERT INTO project_integrations (
        id, account_id, project_id, account_integration_id, workflow_id,
        binding_revision, created_by
      ) VALUES (
        '${prefix}-binding', '${fixture.accountId}', '${fixture.projectId}',
        '${prefix}-installation', '${prefix}-workflow', 4, '${prefix}-user'
      );
      INSERT INTO slack_project_binding_settings (
        project_integration_id, project_id, task_notifications_enabled,
        roster_scan_state, roster_scan_truncated, roster_warnings_overflow, roster_warnings
      ) VALUES (
        '${prefix}-binding', '${fixture.projectId}', true, 'pending', false, 0, '[]'::jsonb
      );
      INSERT INTO tasks (
        id, slug, project_id, number, kind, delivery_code, result_requirement,
        origin, title, content, integration_origin_channel_key, execution_policy, created_by
      ) VALUES (
        '${fixture.taskId}', '${fixture.taskId}', '${fixture.projectId}', 1, 'regular',
        'not_required', 'optional', 'channel', 'Result task', '',
        'slack:review', '${JSON.stringify(withTaskExecutionPolicy({ origin: "channel", deliveryCode: "not_required" }).executionPolicy)}'::jsonb, '${prefix}-user'
      );
      INSERT INTO task_channels (id,task_id,provider,logical_key,kind,coordinates,access_revision,binding_revision)
      VALUES ('${randomUUID()}','${fixture.taskId}','slack','slack:review','thread',
        '{"installationId":"${prefix}-installation","channel":"C_${prefix}","thread_ts":"100.001"}'::jsonb,3,4);
      INSERT INTO task_results (id, project_id, task_id, cycle, number)
      VALUES ('${fixture.resultId}', '${fixture.projectId}', '${fixture.taskId}', 1, 1);
      INSERT INTO result_attempts (
        id, project_id, task_id, result_id, cycle, attempt_number, command_id, summary, request_hash,
        validation_required
      ) VALUES (
        '${fixture.attemptId}', '${fixture.projectId}', '${fixture.taskId}', '${fixture.resultId}',
        1, 1, '${prefix}-command', 'Exact concurrency summary', repeat('a', 64), false
      );
    `);
    await first.db.insert(documentKinds).values({
      id: `${prefix}-general-document-kind`,
      projectId: fixture.projectId,
      name: GENERAL_DOCUMENT_KIND_NAME,
      description: GENERAL_DOCUMENT_KIND_DESCRIPTION,
    });
    return fixture;
  }

  beforeEach(async () => {
    process.env.UNC_PUBLIC_URL = "https://unc.example";
    env = await createPostgresTestEnv({ label: "result_card_actions", schema: { kind: "app" } });
    first = await env.session("first card worker");
    second = await env.session("second card worker");
    fixture = await seedFixture("case");
  }, 180_000);

  afterEach(async () => {
    setSlackRoutingClientFactory();
    await env.destroy();
    if (originalPublicOrigin === undefined) delete process.env.UNC_PUBLIC_URL;
    else process.env.UNC_PUBLIC_URL = originalPublicOrigin;
  });

  it("runs full document submission and acceptance while card confirmation races", async () => {
    const seeded = await scaffoldTask(first.db, {
      withWorker: false,
      taskNumber: 8801,
      taskSlug: "result-card-full-postgres",
      coordinatorState: "working",
    });
    const slack = await seedSlackIntegration(first.db, seeded);
    await updateTaskPolicy(first.db, seeded.taskId, {
      deliveryCode: "not_required",
      resultRequirement: "required",
      validationEffort: "off",
    });
    await seedSlackTaskChannel(first.db, seeded, { channel: "C_FULL_PG", ts: "800.001" });

    const documentId = ulid();
    const revisionId = ulid();
    await insertDocumentFixtures(first.db, {
      id: documentId,
      projectId: seeded.projectId,
      taskId: seeded.taskId,
      ...scaffoldTaskDocumentSource(seeded),
      seq: 1,
      title: "PostgreSQL full path document",
      body: "Full PostgreSQL Result path",
    });
    await first.db.insert(documentRevisions).values({
      id: revisionId,
      projectId: seeded.projectId,
      documentId,
      version: 1,
      canonicalMarkdown: "Full PostgreSQL Result path",
      contentHash: revisionContentHash(
        "PostgreSQL full path document",
        "Full PostgreSQL Result path",
      ),
      title: "PostgreSQL full path document",
      rationale: "Concurrency fixture",
      sourceKind: "agent",
    });
    await first.db
      .update(documents)
      .set({ currentRevisionId: revisionId, version: 1 })
      .where(eq(documents.id, documentId));

    const submitted = await commitResultSubmission(first.db, {
      taskId: seeded.taskId,
      projectId: seeded.projectId,
      coordinatorAgentId: seeded.coordinator.id,
      executionGeneration: 0,
      expectedCycle: 1,
      request: {
        commandId: "result-card-full-postgres-submit",
        summary: "Full PostgreSQL Result card",
        include: [formatDocumentRevisionRef(seeded.projectSlug, 1, 1)],
      },
      repository: null,
    });
    const [card] = await first.db
      .select()
      .from(slackResultCardProjections)
      .where(eq(slackResultCardProjections.attemptId, submitted.attemptId));
    const projection = must(card, "full path core projection");
    const cardGate = barrier();
    let notifyStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    const fake = createFakeSlackClient({
      trackPostedMessages: true,
      authTest: {
        team_id: slack.integration.externalWorkspaceId,
        user_id: slack.integration.botUserId,
      },
      onPost: async () => {
        notifyStarted();
        await cardGate.wait;
      },
    });
    setSlackRoutingClientFactory(() => fake);
    const dispatch = runSlackCoreJobPass(first.db, createIntegrationOutboxDispatchJob(first.db));
    const observed = Promise.allSettled([dispatch]);
    try {
      await Promise.race([
        started,
        dispatch.then(() => {
          throw new Error("dispatch finished before posting the Result card");
        }),
      ]);

      const state = await resolveTaskState(second.db, seeded.taskId);
      if (!state) throw new Error("full path task state missing");
      const accepted = acceptResultAttempt(second.db, {
        taskId: seeded.taskId,
        resultId: submitted.resultId,
        attemptId: submitted.attemptId,
        actor: { kind: "user", id: seeded.userId },
        decision: "accept",
        commandId: "result-card-full-postgres-accept",
        expectedRevision: state.revision,
        expectedCycle: state.cycle,
      });
      await accepted;
      cardGate.release();
      await dispatch;
      const [updated] = await first.db
        .select()
        .from(slackResultCardProjections)
        .where(eq(slackResultCardProjections.id, projection.id));
      const current = must(updated, "updated core projection");
      expect(current.queuedGeneration).toBe(current.generation);
      expect(current.generation).toBeGreaterThan(projection.generation);
      const beforeUpdate = await first.db
        .select()
        .from(integrationOutbox)
        .where(eq(integrationOutbox.taskId, seeded.taskId));
      expect(beforeUpdate.filter((op) => op.op === "result_card")).toMatchObject([
        { status: "sent" },
      ]);
      expect(beforeUpdate.filter((op) => op.op === "update")).toMatchObject([
        { status: "pending" },
      ]);
      await runSlackCoreJobPass(second.db, createIntegrationOutboxDispatchJob(second.db));
      expect(
        fake
          .callsTo("chat.postMessage")
          .filter(({ args }) => isJsonObject(args) && Array.isArray(args.entities)),
      ).toHaveLength(1);
      expect(
        fake
          .callsTo("chat.update")
          .filter(({ args }) => isJsonObject(args) && Array.isArray(args.entities)),
      ).toHaveLength(1);
      const sent = await first.db
        .select()
        .from(integrationOutbox)
        .where(eq(integrationOutbox.taskId, seeded.taskId));
      expect(sent.filter((op) => op.op === "update")).toMatchObject([{ status: "sent" }]);
    } finally {
      cardGate.release();
      await observed;
    }
  });

  for (const removal of ["entity", "binding", "replacement"] as const) {
    it(`refuses confirmed action replay after concurrent ${removal} removal`, async () => {
      const actionTarget: LockedProviderBindingTarget = {
        accountIntegrationId: "case-installation",
        bindingId: "case-binding",
        projectId: fixture.projectId,
        provider: "slack",
        lifecycleRevision: 2,
        accessRevision: 3,
        bindingRevision: 4,
        actorUserId: "case-user",
      };
      await insertDocumentFixtures(first.db, {
        id: "case-action-document",
        projectId: fixture.projectId,
        taskId: fixture.taskId,
        sourceTaskId: fixture.taskId,
        sourceTaskNumber: 1,
        sourceTaskTitle: "Result task",
        seq: 1,
        title: "Action race document",
        body: "# Action race",
      });
      await first.db.insert(documentRevisions).values({
        id: "case-action-revision",
        projectId: fixture.projectId,
        documentId: "case-action-document",
        version: 1,
        canonicalMarkdown: "# Action race",
        contentHash: revisionContentHash("Action race document", "# Action race"),
        title: "Action race document",
        rationale: "Concurrency fixture",
        sourceKind: "provider",
      });
      await first.db
        .update(documents)
        .set({ currentRevisionId: "case-action-revision", version: 1 })
        .where(eq(documents.id, "case-action-document"));
      const blocks = [{ id: "S1", tag: "h1", markdown: "# Action race" }];
      const baseObservationId = await first.db.transaction(async (tx) => {
        await lockAccountNotDeleting(tx, fixture.accountId);
        const context = await lockProviderBindingContext(tx, actionTarget);
        if (!context) throw new Error("action context missing");
        const entity = await upsertProviderEntity(tx, context, {
          entityKind: "document",
          externalId: "case-action-external-document",
        });
        await bindProviderDocument(tx, context, {
          bindingId: "case-action-document-binding",
          documentId: "case-action-document",
          entityId: entity.id,
          creationProvenance: "provider_read",
          createdByUserId: "case-user",
        });
        return recordImportedProviderObservationInTransaction(tx, {
          projectId: fixture.projectId,
          documentId: "case-action-document",
          bindingId: "case-action-document-binding",
          documentRevisionId: "case-action-revision",
          providerRevisionToken: "case-action-provider-revision",
          providerContentHash: "case-action-content",
          providerMetadata: {
            exactFingerprint: "case-action-provider-revision",
            semanticFingerprint: "case-action-content",
            blocks,
            losses: [],
            unresolvedContainers: false,
          },
          cause: "provider_read",
          providerActorExternalId: "U_PROVIDER_ACTOR",
          observedAt: new Date(),
        });
      });
      const command = {
        projectId: fixture.projectId,
        documentId: "case-action-document",
        baseRevisionId: "case-action-revision",
        baseObservationId,
        commandId: "case-action-idempotency",
        rationale: "Rename the action race document.",
        proposed: { title: "Renamed action race document", body: "# Action race" },
        actor: { kind: "user" as const, userId: "case-user" },
      };
      type Deps = NonNullable<Parameters<typeof mutateEditableSlackCanvas>[2]>;
      let mutations = 0;
      const read: NonNullable<Deps["readDocument"]> = (input) =>
        Promise.resolve({
          ...input,
          attribution: "untrusted_provider_data",
          providerActorExternalId: "U_PROVIDER_ACTOR",
          providerRevisionToken: mutations
            ? "renamed-provider-revision"
            : "case-action-provider-revision",
          data: {
            title: mutations ? command.proposed.title : "Action race document",
            markdown: "# Action race",
            exactFingerprint: mutations
              ? "renamed-provider-revision"
              : "case-action-provider-revision",
            semanticFingerprint: mutations ? "renamed-content" : "case-action-content",
            blocks,
            losses: [],
            unresolvedContainers: false,
          },
        });
      const mutate: NonNullable<Deps["mutateDocument"]> = dispatchFakeSlackAttempt(
        async (input) => {
          mutations += 1;
          return read(input);
        },
      );
      const execute = () =>
        mutateEditableSlackCanvas(first.db, command, {
          readDocument: read,
          mutateDocument: mutate,
        });
      const saved = await execute();
      expect(saved).toMatchObject({ kind: "saved", appliedSteps: 1 });
      await expect(execute()).resolves.toEqual(saved);
      expect(mutations).toBe(1);

      const receipts = () =>
        first.db
          .select({
            id: integrationActionReceipts.id,
            state: integrationActionReceipts.state,
            bindingId: integrationActionReceipts.documentBindingId,
            observationId: integrationActionReceipts.resultingObservationId,
          })
          .from(integrationActionReceipts)
          .where(eq(integrationActionReceipts.idempotencyKey, command.commandId));
      const confirmed = await receipts();
      expect(confirmed).toHaveLength(1);
      expect(confirmed[0]).toMatchObject({
        state: "confirmed",
        bindingId: "case-action-document-binding",
      });
      expect(confirmed[0]?.observationId).toBeTypeOf("string");
      const probe = await env.session("action replay lock probe");
      await second.query("BEGIN");
      try {
        await second.query("SELECT id FROM account_integrations WHERE id = $1 FOR UPDATE", [
          "case-installation",
        ]);
        const replay = execute();
        const replaySucceeded = replay.then(
          () => true,
          () => false,
        );
        await expectRowLockWait(
          env,
          first,
          second,
          {
            table: "account_integrations",
            ids: ["case-installation"],
          },
          { operation: replay },
        );
        expect(
          await nowaitProbe(
            probe,
            "SELECT id FROM integration_entities WHERE external_id = 'case-action-external-document' FOR UPDATE NOWAIT",
          ),
        ).toBe("acquired");
        expect(
          await nowaitProbe(
            probe,
            "SELECT id FROM document_bindings WHERE id = 'case-action-document-binding' FOR UPDATE NOWAIT",
          ),
        ).toBe("acquired");
        if (removal === "entity") {
          await second.query(
            `UPDATE integration_entities
                SET availability = 'removed', removed_at = now()
              WHERE external_id = 'case-action-external-document'`,
          );
        } else {
          await second.query(
            `UPDATE document_bindings
                SET state = 'removed', removed_at = now()
              WHERE id = 'case-action-document-binding'`,
          );
          if (removal === "replacement") {
            await second.query(
              `INSERT INTO document_bindings (
                 id, account_id, project_id, document_id, account_integration_id,
                 provider_scope_id, origin,
                 integration_entity_id, project_integration_id, state,
                 current_observation_id, creation_provenance, lifecycle_revision,
                 project_binding_revision, created_by_user_id, removed_at, created_at, updated_at
               )
               SELECT 'case-action-document-binding-replacement', account_id, project_id,
                      document_id, account_integration_id, provider_scope_id, origin,
                      integration_entity_id, project_integration_id, 'live', NULL,
                      creation_provenance,
                      lifecycle_revision, project_binding_revision, created_by_user_id, NULL, now(), now()
                 FROM document_bindings
                WHERE id = 'case-action-document-binding'`,
            );
          }
        }
        await second.query("COMMIT");
        expect(await replaySucceeded).toBe(false);
        expect(mutations).toBe(1);
        expect(await receipts()).toEqual(confirmed);
      } catch (error) {
        await second.query("ROLLBACK");
        throw error;
      }
      expect(
        await env.readCommitted<{
          availability: string;
          oldBindingState: string;
          liveBindingId: string | null;
        }>(
          `SELECT e.availability, b.state AS "oldBindingState",
                  (SELECT live.id
                     FROM document_bindings live
                    WHERE live.integration_entity_id = e.id
                      AND live.state = 'live') AS "liveBindingId"
             FROM integration_entities e
             JOIN document_bindings b ON b.integration_entity_id = e.id
                                     AND b.id = 'case-action-document-binding'
            WHERE e.external_id = 'case-action-external-document'`,
        ),
      ).toEqual([
        removal === "entity"
          ? {
              availability: "removed",
              oldBindingState: "live",
              liveBindingId: "case-action-document-binding",
            }
          : {
              availability: "available",
              oldBindingState: "removed",
              liveBindingId:
                removal === "replacement" ? "case-action-document-binding-replacement" : null,
            },
      ]);
    });
  }
});
