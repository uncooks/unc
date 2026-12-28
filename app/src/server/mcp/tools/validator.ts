import { and, eq } from "drizzle-orm";
import * as z from "zod";
import { formatValidationFindingRef, formatValidationRef, parseUncRef } from "@/lib/unc-ref";
import type { AppDb } from "@/server/db/client";
import { projects, validationFindings, validations } from "@/server/db/schema";
import { McpToolError } from "@/server/engine/delivery";
import { reportFinding, updateFinding } from "@/server/engine/findings";
import { completeValidationPass } from "@/server/engine/validation";
import { readCompletionPinnedRuntimeIds } from "@/server/engine/validation-rounds";
import { publishPostCommitTaskMutation } from "@/server/engine/user-signals";
import { mcpToolCommandId } from "@/server/mcp/command-id";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import {
  loadActiveValidatorAuthority,
  loadCompletionReplayAuthority,
  validatorPassBinding,
} from "@/server/mcp/validator-authority";
import {
  type RunMutationTool,
  type RunTool,
  type ToolRegistrar,
  unfencedMutationRunner,
  withEntityRef,
} from "../register-tools";

const severitySchema = z.enum(["BLOCKER", "MAJOR", "MINOR"]);
const findingRefSchema = z
  .string()
  .refine(
    (value) => parseUncRef(value)?.kind === "validationFinding",
    "Expected a canonical validation finding ref",
  );
const entityRefSchema = z
  .string()
  .refine((value) => parseUncRef(value) !== null, "Expected a canonical unc:// entity ref");

async function activeAuthority(db: AppDb, session: ResolvedMcpSession, allowCompleted = false) {
  const authority = await loadActiveValidatorAuthority(db, session, allowCompleted);
  if (authority === null)
    throw new McpToolError(
      `Agent ${session.agentId} has no active validation assignment matching generation ${session.executionGeneration} (allow completed: ${allowCompleted})`,
    );
  return authority;
}

function publishValidationChange(db: AppDb, taskId: string): Promise<void> {
  return publishPostCommitTaskMutation(db, {
    taskId,
    signals: [{ tag: "validationChanged" }, { tag: "taskChanged" }],
  });
}

async function resolveFindingId(db: AppDb, session: ResolvedMcpSession, refValue: string) {
  const ref = parseUncRef(refValue);
  if (ref?.kind !== "validationFinding") throw new McpToolError("finding ref is invalid");
  const [finding] = await db
    .select({ id: validationFindings.id })
    .from(validationFindings)
    .innerJoin(validations, eq(validations.id, validationFindings.validationId))
    .innerJoin(projects, eq(projects.id, validations.projectId))
    .where(
      and(
        eq(projects.id, session.projectId),
        eq(projects.slug, ref.projectSlug),
        eq(validations.number, ref.validationSequence),
        eq(validationFindings.position, ref.findingPosition - 1),
      ),
    )
    .limit(1);
  if (!finding) throw new McpToolError(`finding not found: ${refValue}`);
  return finding.id;
}

async function passRef(db: AppDb, validationId: string): Promise<string> {
  const [row] = await db
    .select({ projectSlug: projects.slug, validationNumber: validations.number })
    .from(validations)
    .innerJoin(projects, eq(projects.id, validations.projectId))
    .where(eq(validations.id, validationId))
    .limit(1);
  if (!row) throw new McpToolError("validation not found after completion");
  return formatValidationRef(row.projectSlug, row.validationNumber);
}

async function findingRef(db: AppDb, findingId: string): Promise<string> {
  const [row] = await db
    .select({
      projectSlug: projects.slug,
      validationNumber: validations.number,
      position: validationFindings.position,
    })
    .from(validationFindings)
    .innerJoin(validations, eq(validations.id, validationFindings.validationId))
    .innerJoin(projects, eq(projects.id, validations.projectId))
    .where(eq(validationFindings.id, findingId))
    .limit(1);
  if (!row) throw new McpToolError("finding not found after mutation");
  return formatValidationFindingRef(row.projectSlug, row.validationNumber, row.position + 1);
}

export function registerValidatorTools(
  server: ToolRegistrar,
  db: AppDb,
  session: ResolvedMcpSession,
  runTool: RunTool,
  runMutationTool: RunMutationTool = unfencedMutationRunner(db, runTool),
): void {
  server.registerTool(
    "report_finding",
    {
      description:
        "Report one finding for your running validation pass. Call once per finding. needs_decision suggests an owner decision: the coordinator triages it and only its escalation reaches the owner. Do not request a duplicate ask_user question.",
      inputSchema: {
        severity: severitySchema,
        title: z.string().trim().min(1).max(512),
        detail: z.string().trim().min(1).max(16_384),
        path: z.string().trim().min(1).max(1_024).optional(),
        refs: z.array(entityRefSchema).max(16).optional(),
        needs_decision: z
          .boolean()
          .optional()
          .describe(
            "Set true when the change needs owner authorization. The finding holds the gate as a suggestion for the coordinator to triage; detail must state the decision and the alternatives you see.",
          ),
      },
    },
    async (
      input: {
        severity: "BLOCKER" | "MAJOR" | "MINOR";
        title: string;
        detail: string;
        path?: string;
        refs?: string[];
        needs_decision?: boolean;
      },
      extra,
    ) =>
      runMutationTool(
        "report_finding",
        input,
        async (toolDb) => {
          if (!session.isValidator)
            throw new McpToolError(
              `report_finding requires a validator session (agent: ${session.agentId}, validator: ${session.isValidator})`,
            );
          const authority = await activeAuthority(toolDb, session);
          const finding = await reportFinding(toolDb, {
            validationId: authority.validation.id,
            callerAgentId: session.agentId,
            binding: validatorPassBinding(authority),
            commandId: mcpToolCommandId(session, "report_finding", extra.requestId),
            severity: input.severity,
            title: input.title,
            detail: input.detail,
            ...(input.path === undefined ? {} : { path: input.path }),
            ...(input.refs === undefined ? {} : { refs: input.refs }),
            ...(input.needs_decision === undefined
              ? {}
              : { needsDecision: input.needs_decision, proposal: input.detail }),
          });
          // The created finding's ref rides on the event: the transcript row
          // opens it, and `refs` stays evidence rather than the row's target.
          const ref = await findingRef(toolDb, finding.id);
          return withEntityRef(
            { ref },
            { kind: "validation", validationId: authority.validation.id, ref },
          );
        },
        { postCommit: (rootDb) => publishValidationChange(rootDb, session.taskId) },
      ),
  );

  server.registerTool(
    "update_finding",
    {
      description:
        "Record the outcome of one finding assigned to your running re-verification pass.",
      inputSchema: {
        ref: findingRefSchema,
        outcome: z.enum(["resolved", "still_present"]),
        detail: z.string().trim().min(1).max(16_384),
      },
    },
    async (input: { ref: string; outcome: "resolved" | "still_present"; detail: string }, extra) =>
      runMutationTool(
        "update_finding",
        input,
        async (toolDb) => {
          if (!session.isValidator)
            throw new McpToolError(
              `update_finding requires a validator session (agent: ${session.agentId}, validator: ${session.isValidator})`,
            );
          const authority = await activeAuthority(toolDb, session);
          const findingId = await resolveFindingId(toolDb, session, input.ref);
          const result = await updateFinding(toolDb, {
            findingId,
            callerAgentId: session.agentId,
            binding: validatorPassBinding(authority),
            commandId: mcpToolCommandId(session, "update_finding", extra.requestId),
            outcome: input.outcome,
            detail: input.detail,
          });
          return withEntityRef(
            {
              ref: input.ref,
              outcome: input.outcome,
              ...(result.successor === null
                ? {}
                : { successor_ref: await findingRef(toolDb, result.successor.id) }),
            },
            { kind: "validation", validationId: result.finding.validationId },
          );
        },
        { postCommit: (rootDb) => publishValidationChange(rootDb, session.taskId) },
      ),
  );

  server.registerTool(
    "complete_validation",
    {
      description:
        "Complete your running pass after recording every assigned re-verification outcome.",
      inputSchema: { summary: z.string().trim().min(1).max(32_768) },
    },
    async (input: { summary: string }, extra) =>
      runMutationTool(
        "complete_validation",
        input,
        async (toolDb) => {
          if (!session.isValidator)
            throw new McpToolError(
              `complete_validation requires a validator session (agent: ${session.agentId}, validator: ${session.isValidator})`,
            );
          const commandId = mcpToolCommandId(session, "complete_validation", extra.requestId);
          const authority =
            (await loadCompletionReplayAuthority(toolDb, session, commandId)) ??
            (await activeAuthority(toolDb, session, true));
          const completed = await completeValidationPass(toolDb, {
            validationId: authority.validation.id,
            todoId: authority.todo.id,
            summary: input.summary,
            senderAgentId: session.agentId,
            binding: validatorPassBinding(authority),
            senderWire: session.agentWire,
            commandId,
          });
          // Addressed by the pass's canonical ref: a goal reviewer completes
          // passes that belong to its children.
          return withEntityRef(completed, {
            kind: "validation",
            validationId: completed.validationId,
            ref: await passRef(toolDb, completed.validationId),
          });
        },
        {
          prelock: {
            runtimeGates: (discoveryDb) =>
              readCompletionPinnedRuntimeIds(discoveryDb, session.agentId),
          },
        },
      ),
  );
}
