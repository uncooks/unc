import { expect } from "vitest";
import {
  createIntegrationMailboxJob,
  createStagedForgeMailboxJob,
} from "@/server/integrations/routing/mailbox";
import {
  deferredPendingInputTargets,
  deferredPostCommitWork,
} from "@/server/task-state/effects/deferred-dispatch";
import { instrumentPostgresPool, type PostgresSession, type PostgresTestEnv } from "./postgres";
import { expectBoundedScans, type ExplainRow, nodes, planRoot } from "./postgres-plan";

/** Each task reserves its own negative FIFO prefix. Only the matching head and
 * its successor come from the caller's live routing fixture. */
export async function exerciseMailboxRecovery(
  env: PostgresTestEnv,
  worker: PostgresSession,
  lane: "scalar" | "staged",
  head: string,
  next: string,
  coordinatorId: number,
  idle?: { statements: number; transactions: number },
) {
  const job = lane === "scalar" ? createIntegrationMailboxJob : createStagedForgeMailboxJob;
  await worker.query(
    `update task_input_mailbox set sequence=-1, retry_gave_up_at=now(),
       retry_attempts=100, retry_first_failed_at='2020-01-01', due_at=null where delivery_id=$1`,
    [head],
  );
  await worker.query(
    `WITH owners AS (
       INSERT INTO tasks(id, slug, project_id, number, execution_policy, title, content, created_by)
       SELECT 'foreign-'||n, 'foreign-'||n, project_id, 100000+n, execution_policy, title, content, created_by
       FROM tasks CROSS JOIN generate_series(9969,10000)n
       WHERE id=(SELECT task_id FROM task_input_mailbox WHERE delivery_id=$1)
     ), copies AS (
       INSERT INTO integration_inbox(id,account_id,provider,connection_key,occurrence_id,
         payload_hash,event_class,event_type,actor,envelope,payload,access_target,received_at)
       SELECT lpad(n::text,32,'0')::uuid,i.account_id,i.provider,i.connection_key,'expired-mail-'||n,
         i.payload_hash,i.event_class,i.event_type,i.actor,i.envelope,i.payload,
         jsonb_build_object('frozen',jsonb_build_object('mode',
           CASE WHEN n=9969 THEN 'pinned_machine' ELSE $2::text END)), i.received_at
       FROM integration_inbox i JOIN integration_inbox_deliveries d ON d.inbox_id=i.id
       CROSS JOIN generate_series(9969,10000)n WHERE d.id=$1 RETURNING id,account_id
     ), deliveries AS (
       INSERT INTO integration_inbox_deliveries(id,inbox_id,account_id,status)
       SELECT id,id,account_id,'settled' FROM copies RETURNING id
     )
     INSERT INTO task_input_mailbox(id,task_id,delivery_id,sequence,payload,sender,retry_gave_up_at)
     SELECT id,'foreign-'||n,id,-1,'other','{}',now() FROM deliveries
       JOIN generate_series(9969,10000)n ON id=lpad(n::text,32,'0')::uuid`,
    [head, lane === "scalar" ? "remote_ingress" : "scalar"],
  );
  const foreign = () =>
    worker.query(`select to_jsonb(m) mail,to_jsonb(d) delivery from task_input_mailbox m
      join integration_inbox_deliveries d on d.id=m.delivery_id where m.id in (select lpad(n::text,32,'0')::uuid from generate_series(9969,10000)n) order by m.id`);
  const fresh = await env.session("restarted mailbox");
  const locked = (sql: string) => /from "integration_inbox_deliveries"[\s\S]*for update/i.test(sql);
  const page = (sql: string) =>
    /from "task_input_mailbox" where [\s\S]*?"retry_gave_up_at" is not null[\s\S]*?order by/i.test(
      sql,
    );
  const recorder = instrumentPostgresPool(fresh.db.$client, {
    captureParameters: (sql) => locked(sql) || page(sql),
  });
  try {
    const before = await foreign();
    expect(
      await worker.query(
        "select id from task_input_mailbox where delivery_id=$1 and drained_at is null and retry_gave_up_at is not null",
        [head],
      ),
    ).toHaveLength(1);
    expect(before).toHaveLength(32);
    expect(await job(worker.db).claim(worker.db, { limit: 1 })).toEqual([]);
    const restarted = job(fresh.db);
    recorder.start();
    expect(await restarted.claim(fresh.db, { limit: 1 })).toEqual([]);
    expect(recorder.queries.filter((q) => locked(q.sql))).toHaveLength(0);
    if (idle) {
      expect(recorder.queries.filter((q) => q.kind === "begin")).toHaveLength(idle.transactions);
      expect(recorder.queries).toHaveLength(idle.statements);
    }
    expect(
      await worker.query(
        "select id from task_input_mailbox where delivery_id=$1 and drained_at is not null",
        [head],
      ),
    ).toEqual([]);
    const claims = await restarted.claim(fresh.db, { limit: 1 });
    recorder.stop();
    const locks = recorder.queries.filter((q) => locked(q.sql) && q.parameters?.includes(head));
    expect(locks).toMatchObject([{ rowCount: 1 }]);
    expect(
      await worker.query(
        `select d.reason from integration_inbox_deliveries d
      join task_input_mailbox m on m.delivery_id=d.id join events e on e.task_id=m.task_id
      where d.id=$1 and d.decision='refused' and m.drained_at is not null
      and e.dedupe_key='integration-delivery-failed:'||d.id`,
        [head],
      ),
    ).toEqual([{ reason: "dead_letter" }]);
    expect(claims.map((m) => m.deliveryId)).toEqual([next]);
    const entry = claims[0];
    if (!entry) throw new Error("Missing FIFO successor");
    const result = await deferredPendingInputTargets.run(new Set(), () =>
      deferredPostCommitWork.run([], () => restarted.run(entry)),
    );
    await restarted.complete(entry, result);
    expect(
      await worker.query(
        "select id from task_input_mailbox where delivery_id=$1 and drained_at is not null",
        [next],
      ),
    ).toHaveLength(1);
    expect(
      await worker.query(
        "select target_agent_id, integration_delivery_id, kind from pending_agent_inputs where integration_delivery_id in ($1,$2)",
        [head, next],
      ),
    ).toEqual([
      {
        target_agent_id: coordinatorId,
        integration_delivery_id: next,
        kind: "integration_delivery",
      },
    ]);
    expect(await foreign()).toEqual(before);

    // Replay the actual continuation near the end of a much larger tie on
    // this session only, with the migrated indexes and unchanged binds.
    const pages = recorder.queries.filter((q) => page(q.sql));
    expect(pages.map((q) => q.rowCount)).toEqual([32, 1]);
    const resume = pages[1];
    if (!resume?.parameters) throw Error("Missing mailbox continuation");
    expect(resume.parameters).toEqual([-1, "00000000-0000-0000-0000-000000010000", 32]);
    await fresh.query(`create temp table task_input_mailbox (like public.task_input_mailbox including all);
      insert into task_input_mailbox(id,task_id,delivery_id,sequence,payload,sender,retry_gave_up_at)
      select id,'tie-'||n,id,-1,'other','{}',now() from (
        select n,lpad(n::text,32,'0')::uuid id from generate_series(1,10064)n
      ) ties;
      analyze task_input_mailbox`);
    const plan = planRoot(
      await fresh.query<ExplainRow>(
        "explain (analyze,buffers,format json) " + resume.sql,
        resume.parameters,
      ),
    );
    expect(plan["Actual Rows"]).toBe(32);
    expectBoundedScans(plan, ["task_input_mailbox"], 32);
    // LIKE assigns new index names; verify the relation and actual seek keys.
    const seek = nodes(plan).find((n) => n["Relation Name"] === "task_input_mailbox");
    if (!seek) throw Error("Missing mailbox scan");
    expect(seek["Index Cond"]).toMatch(/ROW\(sequence, id\) > ROW/i);
    const blocks = (seek["Local Hit Blocks"] ?? 0) + (seek["Local Read Blocks"] ?? 0);
    expect(blocks).toBeLessThanOrEqual(64);
    console.info("MAILBOX_SEEK", lane, seek["Index Cond"], seek["Actual Rows"], blocks);
  } finally {
    recorder.restore();
    await fresh.end();
    await worker.query(
      "delete from tasks where id in (select 'foreign-'||n from generate_series(9969,10000)n)",
    );
    await worker.query(
      "delete from integration_inbox where id in (select lpad(n::text,32,'0')::uuid from generate_series(9969,10000)n)",
    );
  }
}
