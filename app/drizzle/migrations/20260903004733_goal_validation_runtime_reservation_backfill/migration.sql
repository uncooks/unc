-- Recover the frozen runtime only from the exact running validation and validator generation.
-- The mutable goal queue binding is deliberately absent from this evidence join.
UPDATE "goal_validation_requests" AS request
   SET "reserved_runtime_id" = validator."runtime_id"
  FROM "goal_validation_plans" AS plan,
       "validations" AS validation,
       "agents" AS validator
 WHERE request."status" = 'running'
   AND request."reserved_runtime_id" IS NULL
   AND plan."id" = request."plan_id"
   AND validation."id" = request."validation_id"
   AND validation."status" = 'running'
   AND validation."task_id" = plan."goal_task_id"
   AND validation."validator_agent_id" = request."validator_agent_id"
   AND validation."validator_execution_generation" = request."validator_execution_generation"
   AND validator."id" = request."validator_agent_id"
   AND validator."task_id" = plan."goal_task_id"
   AND validator."execution_generation" = request."validator_execution_generation"
   AND validator."runtime_id" IS NOT NULL;

-- A running request without that exact evidence cannot safely reserve the queue's current runtime.
-- Terminalize its whole plan through the same unable/errored/todo-complete shape as runtime loss.
UPDATE "goal_validation_plans" AS plan
   SET "status" = 'terminal',
       "infrastructure_reason" = 'validation_runtime_reservation_ambiguous',
       "terminal_at" = now()
 WHERE EXISTS (
     SELECT 1
       FROM "goal_validation_requests" AS request
      WHERE request."plan_id" = plan."id"
        AND request."status" = 'running'
        AND request."reserved_runtime_id" IS NULL
   );

UPDATE "validations" AS validation
   SET "status" = 'errored',
       "completed_at" = now()
  FROM "goal_validation_requests" AS request,
       "goal_validation_plans" AS plan
 WHERE plan."infrastructure_reason" = 'validation_runtime_reservation_ambiguous'
   AND request."plan_id" = plan."id"
   AND request."validation_id" = validation."id"
   AND validation."status" = 'running';

UPDATE "todos" AS todo
   SET "completed" = true,
       "completed_at" = now(),
       "resolution" = 'Validation stopped because its reserved runtime could not be recovered unambiguously.'
  FROM "validations" AS validation,
       "goal_validation_requests" AS request,
       "goal_validation_plans" AS plan
 WHERE plan."infrastructure_reason" = 'validation_runtime_reservation_ambiguous'
   AND request."plan_id" = plan."id"
   AND request."validation_id" = validation."id"
   AND validation."assignment_todo_id" = todo."id"
   AND todo."completed" = false;

UPDATE "goal_validation_requests" AS request
   SET "status" = 'unable',
       "unable_code" = 'validation_runtime_reservation_ambiguous',
       "unable_reason" = 'The validation runtime reservation could not be recovered unambiguously.',
       "completed_at" = now()
  FROM "goal_validation_plans" AS plan
 WHERE request."plan_id" = plan."id"
   AND plan."infrastructure_reason" = 'validation_runtime_reservation_ambiguous'
   AND request."status" IN ('queued', 'running');
