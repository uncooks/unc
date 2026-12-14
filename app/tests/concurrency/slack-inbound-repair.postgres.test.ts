import { afterAll, beforeAll, expect, it } from "vitest";
import {
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

describePostgres("Slack inbound receipt repair plan", () => {
  let env: PostgresTestEnv;
  let session: PostgresSession;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "slack_receipt_plan", schema: { kind: "app" } });
    session = await env.session("slack receipt plan");
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  it("uses the bounded InputSent partial index", async () => {
    await session.query("SET enable_seqscan = off");
    const rows = await session.query<{ "QUERY PLAN": string }>(`
      EXPLAIN (COSTS OFF)
      SELECT source.payload
        FROM events source
       WHERE source.event_type = 'InputSent'
         AND source.created_at >= now() - interval '7 days'
         AND source.payload->>'channelMessageEventId' IS NOT NULL
         AND NOT EXISTS (
           SELECT 1
             FROM events accepted
            WHERE accepted.task_id = source.task_id
              AND accepted.dedupe_key =
                  'slack-inbound-accepted:' || (source.payload->>'channelMessageEventId')
         )
       ORDER BY source.created_at ASC
       LIMIT 8
    `);
    const plan = rows.map((row) => row["QUERY PLAN"]).join("\n");
    expect(plan).toContain("events_input_sent_created_at_idx");
  });
});
