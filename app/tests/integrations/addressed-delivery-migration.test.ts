import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { expect, it } from "vitest";
import { createPgliteDb } from "../helpers/pglite-db";
import { backfillLegacySecrets } from "@/server/kbs/backfill";
import { KBS_EXPAND_MIGRATION } from "../../scripts/db-migrate";

const CLEANUP = "20261103123805_retire-unaddressed-external-delivery";

it("replays addressed-delivery cleanup over legacy channels, queued operations, identity groups and seeded heads", async () => {
  const pg = new PGlite({ extensions: { vector } });
  try {
    const root = path.resolve("drizzle/migrations");
    const migrations = (await fs.readdir(root)).sort();
    const index = migrations.indexOf(CLEANUP);
    expect(index).toBeGreaterThan(0);
    async function apply(name: string) {
      await pg.exec(await fs.readFile(path.join(root, name, "migration.sql"), "utf8"));
      if (name === KBS_EXPAND_MIGRATION)
        await createPgliteDb(pg).transaction((tx) => backfillLegacySecrets(tx));
    }
    for (const migration of migrations.slice(0, index)) await apply(migration);
    // Prefix-era rows keep this replay independent of current lifecycle projections.
    const accountId = randomUUID(),
      userId = randomUUID(),
      projectId = randomUUID();
    await pg.query(`INSERT INTO accounts (id,slug,created_at) VALUES ($1,$1,now())`, [accountId]);
    await pg.query(`INSERT INTO users (id,name,email) VALUES ($1,'migration',$2)`, [
      userId,
      `${userId}@test.local`,
    ]);
    await pg.query(`INSERT INTO projects (id,slug,account_id) VALUES ($1,$1,$2)`, [
      projectId,
      accountId,
    ]);
    async function seedTask(number: number) {
      const taskId = randomUUID();
      await pg.query(
        `INSERT INTO tasks (id,slug,project_id,number,title,content,created_by,delivery_code,result_requirement,execution_policy)
        VALUES ($1,$2,$3,$4,'Migration fixture','Migration fixture',$5,'not_required','required','{"version":1,"startMode":"plan","planApproval":false,"askUserAllowed":true,"autonomous":false,"deliveryCode":"not_required","resultRequirement":"required","retention":"standard","dormancy":"enabled"}')`,
        [taskId, `migration-${number}`, projectId, number, userId],
      );
      return { accountId, userId, projectId, taskId, coordinator: { id: number } };
    }
    const s = await seedTask(1);
    const noOrigin = await seedTask(2);
    const privateTask = await seedTask(3);
    const head = randomUUID(),
      revision = randomUUID();
    await pg.query(
      `INSERT INTO project_templates (id, account_id, project_id, name, action, created_by)
      VALUES ($1,$2,$3,'Migration loop','follow_up',$4)`,
      [head, s.accountId, s.projectId, s.userId],
    );
    await pg.query(
      `INSERT INTO project_template_revisions (id, template_id, project_id, revision_number, action, config, created_by)
      VALUES ($1,$2,$3,1,'follow_up','{"action":"follow_up"}',$4)`,
      [revision, head, s.projectId, s.userId],
    );
    async function channel(
      name: string,
      provider: string,
      kind: string,
      closedReason: string | null = null,
      taskId = s.taskId,
      result = false,
    ) {
      const id = randomUUID();
      await pg.query(
        `INSERT INTO task_channels (id, task_id, provider, kind, logical_key, coordinates, status, closed_reason, closed_at, template_revision_id, result)
        VALUES ($1,$2,$3,$4,$5,'{}',$6,$7,$8,$9,$10)`,
        [
          id,
          taskId,
          provider,
          kind,
          name,
          closedReason ? "closed" : "active",
          closedReason,
          closedReason ? new Date(0) : null,
          revision,
          result,
        ],
      );
      await pg.query(
        `INSERT INTO task_subscriptions (account_id, project_id, task_id, template_revision_id, purpose, followup_row, key_scope, key, channel_id, acceptance)
        VALUES ($1,$2,$3,$4,'continuation','replies',$5,$5,$6,'{}')`,
        [s.accountId, s.projectId, taskId, revision, name, id],
      );
      return id;
    }
    const origin = await channel("origin", "github", "pr_comment");
    const attached = await channel("attached-pr", "github", "pr_comment");
    await channel("attached-issue", "gitlab", "issue_comment");
    await channel("attached-github-issue", "github", "issue_comment");
    await channel("intentional-closure", "github", "issue_comment", "access_revoked");
    await channel("null-origin", "gitlab", "pr_comment", null, noOrigin.taskId);
    const privateOrigin = await channel(
      "private-origin",
      "slack",
      "dm",
      null,
      privateTask.taskId,
      true,
    );
    await pg.query(`UPDATE task_channels SET privacy='private',owner_user_id=$2 WHERE id=$1`, [
      privateOrigin,
      s.userId,
    ]);
    await pg.query(`UPDATE tasks SET integration_origin_channel_key='private-origin' WHERE id=$1`, [
      privateTask.taskId,
    ]);
    const privatePublic = await channel(
      "private-public-result",
      "slack",
      "thread",
      null,
      privateTask.taskId,
      true,
    );
    const privateForge = await channel(
      "private-forge-result",
      "github",
      "pr_comment",
      null,
      privateTask.taskId,
      true,
    );
    const privateRecipient = await channel(
      "private-recipient",
      "slack",
      "dm",
      null,
      privateTask.taskId,
      true,
    );
    await pg.query(`UPDATE task_channels SET privacy='private',owner_user_id=$2 WHERE id=$1`, [
      privateRecipient,
      s.userId,
    ]);
    const slack = await channel("slack", "slack", "thread");
    const callback = await channel(
      "callback",
      "outgoing_webhook",
      "http_webhook",
      null,
      s.taskId,
      true,
    );
    const checkedForge = await channel(
      "checked-forge",
      "github",
      "pr_comment",
      null,
      s.taskId,
      true,
    );
    const checkedSlack = await channel("checked-slack", "slack", "thread", null, s.taskId, true);
    await pg.query(`UPDATE tasks SET integration_origin_channel_key = 'origin' WHERE id=$1`, [
      s.taskId,
    ]);
    await pg.query(
      `INSERT INTO integration_status_refreshes (task_id) VALUES ($1),($2) ON CONFLICT DO NOTHING`,
      [s.taskId, noOrigin.taskId],
    );

    const grant = randomUUID();
    await pg.query(
      `INSERT INTO integration_disclosure_grants (id,task_id,owner_user_id,source_channel_id,account_id,generation,purpose,target,covered_entities,destination_channel_ids,idempotency_key)
      VALUES ($1,$2,$3,$4,$5,1,'result','{}','[]','[]','migration-share')`,
      [grant, s.taskId, s.userId, origin, s.accountId],
    );
    const retired: string[] = [],
      allowed: string[] = [];
    const lease = new Date("2030-01-01T00:00:00Z");
    async function outbox(
      name: string,
      options: {
        taskId?: string;
        grantId?: string;
        rootGeneration?: number;
        channelId?: string;
        provider?: string;
        op?: string;
        payload?: object;
        status?: string;
        key?: string;
        grant?: boolean;
        actor?: object;
        holdId?: string;
        lifecycle?: boolean;
      } = {},
      retire = false,
    ) {
      const id = randomUUID();
      (retire ? retired : allowed).push(id);
      const provider = options.provider ?? "github";
      const op = options.op ?? "post";
      const destination = {
        provider,
        kind: "migration-fixture",
        coordinates: {},
        connection: { accountId: s.accountId, provider, connectionKey: "migration" },
      };
      await pg.query(
        `INSERT INTO integration_outbox
        (id,account_id,project_id,task_id,channel_id,subject_kind,identity_hold_id,delivery_id,destination,op,payload,actor,idempotency_key,status,
        disclosure_grant_id,disclosure_generation,lifecycle_seq,lane_role,due_at,retry_after,claim_token,claim_expires_at,reconcile_due_at,reconcile_retry_after,reconcile_claim_token,reconcile_claim_expires_at,recipient_provider_user_id,root_generation,marker)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$19,'dispatch-lease',$19,$19,$19,'reconcile-lease',$19,$20,$21,$22)`,
        [
          id,
          s.accountId,
          options.holdId ? null : s.projectId,
          options.holdId ? null : (options.taskId ?? s.taskId),
          options.holdId ? null : (options.channelId ?? origin),
          options.holdId ? "connection_identity" : "task_channel",
          options.holdId ?? null,
          null,
          JSON.stringify(destination),
          op,
          JSON.stringify(options.payload ?? { op, text: "Legacy delivery" }),
          JSON.stringify(options.actor ?? { kind: "system" }),
          options.key ?? name,
          options.status ?? "pending",
          options.grantId ?? (options.grant ? grant : null),
          options.grant || options.grantId ? 1 : null,
          options.lifecycle ? 1 : null,
          options.lifecycle ? "terminal" : null,
          lease,
          options.holdId ? "human-1" : null,
          op === "create_root" ? (options.rootGeneration ?? 1) : null,
          op === "create_root" ? `unc-root:${id}` : null,
        ],
      );
      return id;
    }
    await outbox("forge-status", { op: "status" }, true);
    await outbox("question", { key: "question-notice:legacy" }, true);
    await outbox("answer", { key: "question-answer:legacy" }, true);
    await outbox(
      "slack-question",
      { channelId: slack, provider: "slack", key: "slack-question-card:legacy" },
      true,
    );
    await outbox(
      "automatic-result",
      {
        channelId: attached,
        op: "result_card",
        payload: { op: "result_card", automaticResult: true, result: {} },
      },
      true,
    );
    await outbox(
      "legacy-result",
      { channelId: attached, op: "result_card", payload: { op: "result_card", result: {} } },
      true,
    );
    await outbox(
      "legacy-notice",
      { channelId: attached, payload: { op: "post", notice: { kind: "handoff_created" } } },
      true,
    );
    await outbox("slack-status", { provider: "slack", channelId: slack, op: "status" });
    await outbox("origin-result", { op: "result_card" });
    const privateGrant = randomUUID();
    await pg.query(
      `INSERT INTO integration_disclosure_grants (id,task_id,owner_user_id,source_channel_id,account_id,generation,purpose,target,covered_entities,destination_channel_ids,idempotency_key)
      VALUES ($1,$2,$3,$4,$5,1,'result','{}','[]','[]','private-migration-share')`,
      [privateGrant, privateTask.taskId, s.userId, privateOrigin, s.accountId],
    );
    const legacyRootIds: string[] = [];
    let legacyRootGeneration = 1;
    for (const variant of ["pending", "sent", "unconfirmed", "agent", "grant"] as const) {
      const root = await outbox(
        `private-legacy-root:${variant}`,
        {
          taskId: privateTask.taskId,
          channelId: privatePublic,
          provider: "slack",
          op: "create_root",
          rootGeneration: ++legacyRootGeneration,
          payload: { op: "create_root", text: "Private Result content" },
          status: variant === "sent" || variant === "unconfirmed" ? variant : "pending",
          ...(variant === "agent"
            ? { actor: { kind: "agent", agentId: privateTask.coordinator.id } }
            : {}),
          ...(variant === "grant" ? { grantId: privateGrant } : {}),
        },
        variant === "pending",
      );
      const dependent = await outbox(
        `private-dependent:${variant}`,
        {
          taskId: privateTask.taskId,
          channelId: privatePublic,
          provider: "slack",
          op: "result_card",
          ...(variant === "grant" ? { grantId: privateGrant } : {}),
        },
        variant !== "grant",
      );
      await pg.query(`UPDATE integration_outbox SET depends_on_op_id=$1 WHERE id=$2`, [
        root,
        dependent,
      ]);
      if (variant === "pending") legacyRootIds.push(root);
    }
    for (const [channelId, provider] of [
      [privatePublic, "slack"],
      [privateForge, "github"],
    ] as const) {
      await outbox(
        `private-automatic:${provider}`,
        {
          taskId: privateTask.taskId,
          channelId,
          provider,
          op: "result_card",
          payload: { op: "result_card", automaticResult: true },
        },
        true,
      );
    }
    await outbox(
      "private-automatic-root",
      {
        taskId: privateTask.taskId,
        channelId: privatePublic,
        provider: "slack",
        op: "create_root",
        payload: { op: "create_root", text: "Result", automaticResult: true },
      },
      true,
    );
    await outbox("private-consented", {
      taskId: privateTask.taskId,
      channelId: privatePublic,
      provider: "slack",
      op: "result_card",
      grantId: privateGrant,
    });
    await outbox("private-origin-result", {
      taskId: privateTask.taskId,
      channelId: privateOrigin,
      provider: "slack",
      op: "result_card",
    });
    await outbox("private-recipient-result", {
      taskId: privateTask.taskId,
      channelId: privateRecipient,
      provider: "slack",
      op: "result_card",
    });

    for (const [channelId, provider] of [
      [checkedForge, "github"],
      [checkedSlack, "slack"],
    ] as const) {
      await outbox(`checked-result:${provider}`, {
        channelId,
        provider,
        op: "result_card",
        payload: { op: "result_card", automaticResult: true },
      });
      await outbox(
        `checked-question:${provider}`,
        { channelId, provider, key: `question-notice:${provider}` },
        true,
      );
    }
    await outbox("checked-forge-status", { channelId: checkedForge, op: "status" }, true);

    await outbox("api-result", {
      provider: "outgoing_webhook",
      channelId: callback,
      op: "result_card",
    });
    await outbox("granted-result", { channelId: attached, op: "result_card", grant: true });
    await outbox("sent-status", { op: "status", status: "sent" });
    await outbox("ambiguous-result", {
      channelId: attached,
      op: "result_card",
      status: "unconfirmed",
    });
    await outbox("explicit-post", {
      channelId: attached,
      actor: { kind: "agent", agentId: s.coordinator.id },
    });
    await outbox("closure", { channelId: attached, op: "closure_notice", lifecycle: true });
    await outbox("privacy-maintenance", {
      channelId: attached,
      payload: { op: "post", notice: { kind: "handoff_result_withheld" } },
    });

    const holds = new Map<string, { id: string; receiptId: string }>();
    async function hold(
      name: string,
      provider: string,
      options: {
        addressed?: boolean;
        leader?: string;
        key?: string;
        prepared?: boolean;
        bot?: boolean;
        label?: boolean;
        ignored?: boolean;
      } = {},
    ) {
      const id = randomUUID(),
        inboxId = randomUUID(),
        receiptId = randomUUID();
      const command = options.addressed ? { verb: "implement" } : null;
      const envelope = {
        command,
        ...(options.label ? { subject: { action: "labeled", label: "unc" } } : {}),
        ...(options.ignored ? { ignoredReason: "own_activity" } : {}),
      };
      await pg.query(
        `INSERT INTO integration_receipts (id,account_id,provider,connection_key,occurrence_id,payload_hash,decision)
        VALUES ($1,$2,$3,'migration',$4,$5,'awaiting_identity')`,
        [receiptId, s.accountId, provider, name, "a".repeat(64)],
      );
      await pg.query(
        `INSERT INTO integration_inbox (id,account_id,provider,connection_key,occurrence_id,payload_hash,event_class,event_type,actor,envelope,payload,access_target,received_at)
        VALUES ($1,$2,$3,'migration',$4,$5,'fresh',$6,$7,$8,'{}','{}',now())`,
        [
          inboxId,
          s.accountId,
          provider,
          name,
          "a".repeat(64),
          provider === "slack"
            ? "slack.mention"
            : `${provider}.issue.${options.label ? "updated" : "comment"}`,
          JSON.stringify({ providerUserId: "human-1", isBot: options.bot ?? false }),
          JSON.stringify(envelope),
        ],
      );
      await pg.query(
        `INSERT INTO integration_inbox_deliveries
        (id,inbox_id,account_id,receipt_id,status,identity_hold_active,identity_key,identity_generation,identity_group_id,identity_expires_at,due_at,claim_token,claim_until,prepared_occurrence)
        VALUES ($1,$2,$3,$4,'awaiting_identity',true,$5,1,$6,$7,$7,'identity-lease',$7,$8)`,
        [
          id,
          inboxId,
          s.accountId,
          receiptId,
          options.key ?? name,
          options.leader ?? null,
          lease,
          options.prepared === undefined
            ? null
            : JSON.stringify({
                envelope: { command: options.prepared ? { verb: "implement" } : null },
              }),
        ],
      );
      holds.set(name, { id, receiptId });
      return id;
    }
    const leader = await hold("unaddressed-leader", "gitlab", { key: "shared-group" });
    const survivor = await hold("addressed-child", "gitlab", {
      key: "shared-group",
      leader,
      addressed: true,
    });
    await hold("addressed-forge", "github", { addressed: true });
    await hold("slack-hold", "slack");
    await hold("prepared-addressed", "github", { prepared: true });
    await hold("prepared-unaddressed", "github", { addressed: true, prepared: false });
    await hold("bot-command", "github", { addressed: true, bot: true });
    await hold("label-command", "gitlab", { label: true });
    await hold("ignored-command", "github", { addressed: true, ignored: true });
    await outbox("unaddressed-prompt", { op: "identity_prompt", holdId: leader }, true);
    await outbox("addressed-prompt", { op: "identity_prompt", holdId: survivor });
    const slackHold = holds.get("slack-hold");
    if (!slackHold) throw new Error("missing Slack hold");
    await outbox("slack-prompt", {
      provider: "slack",
      op: "identity_prompt",
      holdId: slackHold.id,
    });

    const heads = new Map<string, string>();
    for (const provider of ["github", "gitlab", "manual"]) {
      const id = randomUUID();
      heads.set(provider, id);
      await pg.query(
        `INSERT INTO project_templates (id,account_id,project_id,name,action,created_by,system_key)
        VALUES ($1,$2,$3,'Editable display name','follow_up',$4,$5)`,
        [
          id,
          s.accountId,
          s.projectId,
          s.userId,
          provider === "manual"
            ? "forge:github:connection:follow-up:review.submitted"
            : `forge:${provider}:connection:follow-up:pr.updated`,
        ],
      );
      await pg.query(
        `INSERT INTO project_subscriptions (account_id,project_id,template_id,provider,authority_kind,authority_config,connection_key,event_types,payload_schemas)
        VALUES ($1,$2,$3,'github','migration','{}','migration',ARRAY['github.pr.updated'],'{}')`,
        [s.accountId, s.projectId, id],
      );
    }
    const allowedBefore = (
      await pg.query(
        `SELECT *, NULL::text AS quota_cap_key,
          CASE WHEN (attempts > 0 AND status IN ('pending', 'failed', 'unconfirmed'))
            OR retry_after IS NOT NULL OR last_error_code IS NOT NULL
            THEN created_at END AS retry_first_failed_at,
          CASE WHEN reconcile_attempts > 0 OR reconcile_retry_after IS NOT NULL
            OR reconcile_last_error_code IS NOT NULL
            THEN created_at END AS reconcile_first_failed_at
        FROM integration_outbox WHERE id = ANY($1::uuid[]) ORDER BY id`,
        [allowed],
      )
    ).rows;
    for (const migration of migrations.slice(index)) await apply(migration);

    for (const rootId of legacyRootIds) {
      const root = (
        await pg.query<{ payload: { automaticResult?: boolean } }>(
          `SELECT payload FROM integration_outbox WHERE id=$1`,
          [rootId],
        )
      ).rows[0];
      expect(root?.payload.automaticResult).toBe(true);
    }
    const channelRows = (
      await pg.query<{ logical_key: string; status: string; closed_reason: string | null }>(
        `SELECT logical_key,status,closed_reason FROM task_channels`,
      )
    ).rows;
    for (const name of ["attached-pr", "attached-issue", "attached-github-issue", "null-origin"])
      expect(channelRows.find((row) => row.logical_key === name)).toMatchObject({
        status: "closed",
        closed_reason: "legacy_retired",
      });
    expect(channelRows.find((row) => row.logical_key === "intentional-closure")).toMatchObject({
      status: "closed",
      closed_reason: "access_revoked",
    });
    for (const name of [
      "origin",
      "slack",
      "callback",
      "checked-forge",
      "checked-slack",
      "private-origin",
      "private-public-result",
      "private-forge-result",
      "private-recipient",
    ])
      expect(channelRows.find((row) => row.logical_key === name)).toMatchObject({
        status: "active",
        closed_reason: null,
      });
    const subscriptions = (
      await pg.query<{ key: string; status: string; closure_reason: string | null }>(
        `SELECT key,status,closure_reason FROM task_subscriptions`,
      )
    ).rows;
    for (const row of subscriptions)
      expect(row).toMatchObject(
        ["attached-pr", "attached-issue", "attached-github-issue", "null-origin"].includes(row.key)
          ? { status: "closed", closure_reason: "legacy_retired" }
          : { status: "open", closure_reason: null },
      );
    const retiredRows = (
      await pg.query(`SELECT * FROM integration_outbox WHERE id = ANY($1::uuid[])`, [retired])
    ).rows;
    expect(retiredRows).toHaveLength(retired.length);
    for (const row of retiredRows)
      expect(row).toMatchObject({
        status: "superseded",
        last_error_code: "retired_operation",
        due_at: null,
        retry_after: null,
        claim_token: null,
        claim_expires_at: null,
        reconcile_due_at: null,
        reconcile_retry_after: null,
        reconcile_claim_token: null,
        reconcile_claim_expires_at: null,
      });
    expect(
      (
        await pg.query(`SELECT * FROM integration_outbox WHERE id = ANY($1::uuid[]) ORDER BY id`, [
          allowed,
        ])
      ).rows,
    ).toEqual(allowedBefore);
    expect((await pg.query(`SELECT * FROM integration_status_refreshes`)).rows).toEqual([]);
    for (const [name, value] of holds) {
      const [row] = (
        await pg.query<{ settled_at: Date | null }>(
          `SELECT * FROM integration_inbox_deliveries WHERE id=$1`,
          [value.id],
        )
      ).rows;
      const [receipt] = (
        await pg.query(`SELECT decision,reason FROM integration_receipts WHERE id=$1`, [
          value.receiptId,
        ])
      ).rows;
      if (
        ["unaddressed-leader", "prepared-unaddressed", "bot-command", "ignored-command"].includes(
          name,
        )
      ) {
        expect(row).toMatchObject({
          status: "settled",
          identity_hold_active: false,
          decision: "ignored",
          reason: "identity_required_unaddressed",
          due_at: null,
          claim_token: null,
          claim_until: null,
          identity_generation: 1,
        });
        expect(row?.settled_at).not.toBeNull();
        expect(receipt).toEqual({ decision: "ignored", reason: "identity_required_unaddressed" });
      } else {
        expect(row).toMatchObject({
          status: "awaiting_identity",
          identity_hold_active: true,
          identity_generation: 1,
          claim_token: "identity-lease",
        });
        expect(receipt).toEqual({ decision: "awaiting_identity", reason: null });
      }
    }
    const group = (
      await pg.query<{ id: string; identity_group_id: string | null; armed: boolean | null }>(
        `SELECT id,identity_group_id,due_at < TIMESTAMPTZ '2030-01-01T00:00:00Z' AS armed FROM integration_inbox_deliveries WHERE identity_key='shared-group'`,
      )
    ).rows;
    expect(group.find((row) => row.id === survivor)).toMatchObject({
      identity_group_id: null,
      armed: true,
    });
    expect(group.find((row) => row.id === leader)?.identity_group_id).toBe(survivor);
    for (const [provider, id] of heads) {
      const [row] = (
        await pg.query<{ enabled: boolean; deleted_at: Date | null }>(
          `SELECT enabled,deleted_at FROM project_loops WHERE id=$1`,
          [id],
        )
      ).rows;
      expect(row?.enabled).toBe(provider === "manual");
      expect(row?.deleted_at === null).toBe(provider === "manual");
      expect(
        (
          await pg.query<{ enabled: boolean }>(
            `SELECT enabled FROM project_subscriptions WHERE loop_id=$1`,
            [id],
          )
        ).rows[0]?.enabled,
      ).toBe(provider === "manual");
    }
  } finally {
    await pg.close();
  }
}, 90_000);
