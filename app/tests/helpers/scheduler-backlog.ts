import { eq, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { taskStates } from "@/server/db/schema";
import { scaffoldTask } from "./fixtures";
import { NOW } from "./scheduler-foundation";

/** Read-only scan candidates: recent reviews fail the dwell gate, retries lack a process incarnation. */
export async function seedSlackTaskChannelusedSchedulerBacklog(
  db: AppDb,
  runtimeId: string,
  count: number,
) {
  for (const kind of ["review", "retry"] as const) {
    const fixture = await scaffoldTask(db, {
      taskStatus: kind === "review" ? "review" : "running",
      withWorker: false,
      coordinatorState: "unknown",
      withRuntime: { coordinatorRuntimeId: runtimeId },
    });

    await db
      .update(taskStates)
      .set({ phaseChangedAt: NOW })
      .where(eq(taskStates.taskId, fixture.taskId));
    const prefix = `${kind}-backlog-`,
      eventBase = kind === "review" ? 10_000 : 20_000;
    await db.execute(sql`
      INSERT INTO tasks (id,slug,number,project_id,workflow_id,title,content,delivery_code,result_requirement,execution_policy,created_by,created_at,updated_at)
      SELECT ${prefix} || lpad(n::text,4,'0'), ${prefix} || n::text,1000+n,seed.project_id,seed.workflow_id,seed.title,seed.content,seed.delivery_code,seed.result_requirement,seed.execution_policy,seed.created_by,${NOW}::timestamptz,${NOW}::timestamptz
      FROM tasks seed,generate_series(1,${count}) n WHERE seed.id=${fixture.taskId}
    `);
    await db.execute(sql`
      INSERT INTO events (id,task_id,event_type,source,payload,lifecycle_subject_kind,lifecycle_task_id,dedupe_key,created_at)
      SELECT '0' || lpad(upper(to_hex(n+${eventBase})),25,'0'), ${prefix} || lpad(n::text,4,'0'),seed.event_type,seed.source,seed.payload,'task',${prefix} || lpad(n::text,4,'0'),'backlog:head',${NOW}::timestamptz
      FROM events seed JOIN task_states state ON state.last_lifecycle_event_id=seed.id,generate_series(1,${count}) n WHERE state.task_id=${fixture.taskId}
    `);
    await db.execute(sql`
      INSERT INTO task_states
      SELECT (jsonb_populate_record(NULL::task_states, to_jsonb(seed) || jsonb_build_object(
        'task_id', ${prefix} || lpad(n::text,4,'0'), 'last_lifecycle_event_id', '0' || lpad(upper(to_hex(n+${eventBase})),25,'0')
      ))).* FROM task_states seed,generate_series(1,${count}) n WHERE seed.task_id=${fixture.taskId}
    `);
    await db.execute(sql`
      INSERT INTO agents (task_id,runtime_id,role_id,state,agent_config,wire_name,worktree_path,branch_name,pid,turn_incarnation_id,retry_not_before,created_at)
      SELECT ${prefix} || lpad(n::text,4,'0'),${runtimeId},${fixture.coordinatorRoleId},${kind === "review" ? "idle" : "errored"},'{"type":"claude","model":"sonnet"}'::jsonb,'coordinator','/worktree','branch',
        ${kind === "review" ? 42 : null},${kind === "review" ? "00000000-0000-4000-8000-000000000001" : null}::uuid,${kind === "retry" ? NOW : null}::timestamptz,${NOW}::timestamptz
      FROM generate_series(1,${count}) n
    `);
  }
}
