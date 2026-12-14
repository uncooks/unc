// Two backends, one channel, one `conversations.info`.
//
// Slack delivers a mention in a joined channel as BOTH `message.channels` and
// `app_mention` — `ingress.ts` keeps the two apart on purpose, because their
// payloads are not interchangeable — and each is processed detached from the
// ack. So the twins arrive at the channel-name refresh genuinely concurrently,
// and a read-freshness-then-fetch refresh would have both of them observe a
// miss and both call Slack.
//
// **PGlite cannot prove this and must not be asked to.** It is one backend
// behind one connection, so two "concurrent" claims flatten into a sequence —
// and a sequence passes whether the claim is atomic or not. Same reasoning as
// `slack-dm-decision-lock.postgres.test.ts`.
//
// The sequential half of the rule — a second message inside the TTL costing
// nothing — lives in `tests/integrations/slack-entity-names.test.ts`, where
// PGlite is the right tool.
import { afterAll, beforeAll, expect, it } from "vitest";
import { claimEntityNameRefresh } from "@/server/integrations/entity-names";
import { scaffoldTask } from "../helpers/fixtures";
import {
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { seedSlackIntegration } from "../helpers/slack";

describePostgres("entity-name refresh claim", () => {
  let env: PostgresTestEnv;
  let first: PostgresSession;
  let second: PostgresSession;
  let accountIntegrationId: string;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "entity_name_claim", schema: { kind: "app" } });
    first = await env.session("twin one");
    second = await env.session("twin two");
    const scaffold = await scaffoldTask(first.db, {
      withWorker: false,
      taskNumber: 9820,
      taskSlug: "entity-name-claim",
    });
    const slack = await seedSlackIntegration(first.db, scaffold, {
      integration: {
        externalWorkspaceId: "T_ENTITY_NAME_CLAIM",
        botToken: "xoxb-entity-name-claim",
        signingSecret: "entity-name-secret",
        botUserId: "U_ENTITY_NAME_BOT",
        healthCheckedAt: new Date(),
        healthError: null,
      },
    });
    accountIntegrationId = slack.integration.id;

    const authority = await first.query<{
      access_mode: string;
      access_revision: number;
      binding_revision: number;
      lifecycle_revision: number;
      external_workspace_id: string;
      health_checked: boolean;
      health_error: string | null;
      grant_count: string;
      settings_count: string;
    }>(
      `SELECT ai.access_mode,
              ai.access_revision,
              ai.lifecycle_revision,
              pi.binding_revision,
              sis.external_workspace_id,
              sis.health_checked_at IS NOT NULL AS health_checked,
              sis.health_error,
              (SELECT count(*)::text
                 FROM account_integration_projects aip
                WHERE aip.account_integration_id = ai.id
                  AND aip.project_id = pi.project_id) AS grant_count,
              (SELECT count(*)::text
                 FROM slack_project_binding_settings spbs
                WHERE spbs.project_integration_id = pi.id) AS settings_count
         FROM account_integrations ai
         JOIN slack_installation_secrets sis
           ON sis.account_integration_id = ai.id
         JOIN project_integrations pi
           ON pi.account_integration_id = ai.id
        WHERE ai.id = $1`,
      [accountIntegrationId],
    );
    expect(authority).toEqual([
      {
        access_mode: "selected_projects",
        access_revision: 0,
        binding_revision: 0,
        lifecycle_revision: 0,
        external_workspace_id: "T_ENTITY_NAME_CLAIM",
        health_checked: true,
        health_error: null,
        grant_count: "1",
        settings_count: "1",
      },
    ]);
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  const key = (externalId: string) =>
    ({ accountIntegrationId, kind: "channel", externalId }) as const;

  it("hands the refresh to exactly one of two concurrent callers", async () => {
    // Both started before either finishes. Whichever backend loses the insert
    // race falls through to the conditional `DO UPDATE`, whose `WHERE` refuses
    // because the winner's lease is not stale — so it returns no row and does
    // not call Slack.
    const results = await Promise.all([
      claimEntityNameRefresh(first.db, key("C_TWINS")),
      claimEntityNameRefresh(second.db, key("C_TWINS")),
    ]);

    expect(results.filter(Boolean)).toHaveLength(1);

    // And exactly one row exists — read on a connection belonging to neither
    // session, so it can only see committed data.
    const rows = await env.readCommitted<{ count: string }>(
      "SELECT count(*)::text AS count FROM account_integration_entities WHERE external_id = $1",
      ["C_TWINS"],
    );
    expect(rows[0]?.count).toBe("1");
  });

  it("still refuses the second caller when the row already exists and is fresh", async () => {
    // The steady state, not the first sighting: a busy channel produces this
    // pair dozens of times an hour and neither twin should reach Slack.
    await claimEntityNameRefresh(first.db, key("C_STEADY"));
    const results = await Promise.all([
      claimEntityNameRefresh(first.db, key("C_STEADY")),
      claimEntityNameRefresh(second.db, key("C_STEADY")),
    ]);
    expect(results.filter(Boolean)).toHaveLength(0);
  });

  it("lets both through for different channels", async () => {
    // The claim is per entity. Serialising the whole installation would make
    // one slow channel block every other channel's first sighting.
    const results = await Promise.all([
      claimEntityNameRefresh(first.db, key("C_ALPHA")),
      claimEntityNameRefresh(second.db, key("C_BETA")),
    ]);
    expect(results.filter(Boolean)).toHaveLength(2);
  });
});
