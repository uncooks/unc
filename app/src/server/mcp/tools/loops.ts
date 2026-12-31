import { listEligibleRoutingRuntimes } from "@/server/engine/runtime-resolution";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, isNull } from "drizzle-orm";
import * as z from "zod";
import type { JsonObject, JsonValue } from "@/lib/json-value";
import { loopReasonLabel } from "@/lib/loop-labels";
import { MAX_PG_INTEGER } from "@/lib/pg-limits";
import { formatUserWire } from "@/lib/wire-names";
import type { AppDb } from "@/server/db/client";
import { publishLoopChanged } from "@/server/engine/user-signals";
import {
  members,
  projectSubscriptions,
  projectLoopRevisions,
  projectLoops,
  taskLabels,
  users,
} from "@/server/db/schema";
import { McpToolError } from "@/server/engine/delivery";
import { TASK_SNAPSHOT_SCHEMA } from "@/server/integrations/routing/template-language/schema";
import { listChannelDestinations } from "@/server/integrations/outbound/destinations";
import { readUserEligibility } from "@/server/integrations/routing/eligibility";
import {
  prepareLoopCreation,
  prepareLoopRevision,
  withRoutingMetadataRetry,
} from "@/server/integrations/routing/metadata-authority";
import {
  listLoopConnections,
  loopTriggerCatalog,
} from "@/server/integrations/routing/loop-catalog";
import { createLoop, publishLoopRevision } from "@/server/integrations/routing/loop-publication";
import {
  currentLoopInvalidReason,
  currentLoopInvalidReasons,
} from "@/server/integrations/routing/loop-validity";
import {
  loadRuntimeMcpIoAuthoritySnapshot,
  withRuntimeMcpMaterializationFence,
  type FencedMutation,
} from "@/server/mcp/mutation-authority";
import {
  agentFilePathInputSchema,
  hasExactlyOneInput,
  requireInlineInput,
} from "@/server/mcp/path-inputs";
import { RuntimeMaterializationBuilder } from "@/server/mcp/runtime-materialization";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import {
  describeSchemaFields,
  formatZodIssues,
  MANAGER_LOOP_DEFINITION_MAX,
  parseManagerLoopDefinition,
  renderManagerDefinition,
  resolveLoopRefs,
  loopAuthorityConfigSchema,
  loopTriggerKinds,
  jsonCopy,
  type LoopRows,
} from "@/server/mcp/loop-definition";
import { assertAdminOfAccount, getProjectForUser } from "@/server/trpc/access";
import { renderGetLoop } from "../render/core";
import {
  withMcpMeta,
  type RunPhasedMutationTool,
  type RunTool,
  type ToolRegistrar,
} from "../register-tools";

type PublicationTx = Parameters<typeof createLoop>[0];

// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- JSON payload aliases support implicit index signatures.
export type LoopOptionsData = {
  triggers: { provider: string; type: string; flags: string[] }[];
  filters: { event: string; fields: string[] }[];
  authorityConfigs: { kind: string; events: string[]; fields: string[] }[];
  connections: {
    kind: string;
    provider: string;
    label: string | null;
    authorityConfig: JsonObject | null;
    unavailable: string[];
  }[];
  destinations: { label: string; entry: JsonObject }[];
  runtimes: { name: string; status: string }[];
  labels: string[];
  members: { handle: string; default: boolean; eligible: boolean }[];
  taskFields?: string[];
  provider?: {
    event: string;
    fields: string[];
    followUpFields: string[];
    example: JsonValue;
  }[];
};

// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- JSON payload aliases support implicit index signatures.
export type LoopSummaryData = {
  loop_id: string;
  name: string;
  enabled: boolean;
  revision: number;
  invalid: string | null;
  trigger: string;
  action: string;
  action_summary: string;
  seeded_by: string | null;
  definition?: JsonObject;
  definition_path?: string;
};

// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- JSON payload aliases support implicit index signatures.
export type LoopWriteData = {
  loop_id: string;
  revision: number;
  enabled: boolean;
  invalid: string | null;
  secret_issued?: boolean;
};

/** Router-grade validation failures reach the agent as tool errors. */
async function loopErrors<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof McpToolError) throw error;
    if (error instanceof z.ZodError) throw new McpToolError(formatZodIssues(error.issues));
    if (error instanceof TRPCError) {
      if (error.code === "INTERNAL_SERVER_ERROR") throw error;
      throw new McpToolError(error.message);
    }
    if (error instanceof Error && !("code" in error || "cause" in error))
      throw new McpToolError(error.message);
    throw error;
  }
}

function sessionUser(session: ResolvedMcpSession): string {
  if (!session.userId) throw new McpToolError("session has no user");
  return session.userId;
}

function authorize(db: AppDb, session: ResolvedMcpSession, write: boolean) {
  return loopErrors(async () => {
    const project = await getProjectForUser(db, sessionUser(session), session.projectId);
    if (write) await assertAdminOfAccount(db, sessionUser(session), project.accountId);
    return project;
  });
}

function loopRowsQuery(db: AppDb) {
  return db
    .select({
      head: projectLoops,
      subscription: projectSubscriptions,
      revision: projectLoopRevisions,
    })
    .from(projectLoops)
    .innerJoin(projectSubscriptions, eq(projectSubscriptions.loopId, projectLoops.id))
    .innerJoin(projectLoopRevisions, eq(projectLoopRevisions.id, projectLoops.currentRevisionId));
}

async function loadLoopRows(
  db: AppDb,
  session: ResolvedMcpSession,
  loopId: string,
): Promise<LoopRows & { invalid: string | null }> {
  const [row] = await loopRowsQuery(db)
    .where(
      and(
        eq(projectLoops.id, loopId),
        eq(projectLoops.projectId, session.projectId),
        isNull(projectLoops.deletedAt),
      ),
    )
    .limit(1);
  if (!row) throw new McpToolError(`loop ${loopId} not found in this project`);
  const reason = await currentLoopInvalidReason(db, row.subscription, row.revision);
  return { ...row, invalid: reason ? loopReasonLabel(reason) : null };
}

const isEnabled = (rows: LoopRows) => rows.head.enabled && rows.subscription.enabled;

function triggerSummary(rows: LoopRows): string {
  const { subscription } = rows;
  const parts = [`${subscription.provider} ${subscription.eventTypes.join(", ")}`];
  if (subscription.scheduleCron) parts.push(`cron ${subscription.scheduleCron}`);
  if (subscription.scheduleTz) parts.push(`timezone ${subscription.scheduleTz}`);
  if (subscription.routingKey) parts.push(`routing key ${subscription.routingKey}`);
  return parts.join(", ");
}

function actionSummary(definition: JsonObject): string {
  const runAs = typeof definition.runAs === "string" ? `run as ${definition.runAs}` : null;
  const parts =
    definition.action === "follow_up"
      ? [`owner resolver ${ownerResolverLabel(definition.config)}`, runAs]
      : [
          `workflow ${typeof definition.workflow === "string" ? definition.workflow : ""}`,
          definition.runtimeRouting === "initiator"
            ? "initiator runtime"
            : `runtime ${typeof definition.runtime === "string" ? definition.runtime : ""}`,
          typeof definition.label === "string" ? `label ${definition.label}` : null,
          runAs,
        ];
  return parts.filter((part): part is string => part !== null).join(", ");
}

function ownerResolverLabel(config: JsonValue | undefined): string {
  const resolver =
    typeof config === "object" && config !== null && !Array.isArray(config)
      ? config.ownerResolver
      : undefined;
  return typeof resolver === "string" ? resolver : JSON.stringify(resolver ?? null);
}

const definitionInput = z
  .string()
  .max(MANAGER_LOOP_DEFINITION_MAX)
  .describe(
    "Loop definition as JSON text, validated against $UNC_AGENT_DIR/<project>/loop/schema.json",
  );

const OPTIONS_EXAMPLE = `triggers (trigger.provider, trigger.eventTypes):
  schedule\ttick
  slack\tmessage\tconnection, trigger channel, follow-up (thread), routing key
  webhook\treceived\tsample required
trigger.filter fields:
  slack message:
    channel\tstring
trigger.authorityConfig fields:
  schedule (schedule tick):
    cron\tstring, required
    timezone\tstring, required
    overlapPolicy\tparallel | skip | follow_up, default skip
  slack_installation (slack message, slack app_mention):
    connectionId\tstring, required
connections (trigger.authorityConfig):
  slack_installation\tAcme workspace\t{"connectionId":"ai_01H…"}
  github_repository\tnone connected (ask the user to connect github)
channel destinations (config.channels):
  slack channel #eng\t{"provider":"slack","kind":"channel","destination":{"installationId":"<installation-id>","channel":"<channel-id>"},"result":false,"triggerOrigin":false}
runtimes (runtime):
  build-box\tconnected
labels (label):
  bug, feature
members (runAs):
  user_joe (default runAs), user_bob, user_eve (not eligible for runAs)`;

const PROVIDER_EXAMPLE = `slack message fields ({event.…} / {payload.…}, trigger.conditions[].path):
  event.text\tstring
  payload.channel\tstring, required
slack message example event: {"channel":"C123","text":"hi"}`;

const GET_EXAMPLE = `loop 7f9c2e1a-0b6d-4c1e-9a55-2f0c8e0d1a77\tWeekly report\tdisabled\trevision 1
trigger: schedule tick, cron 0 9 * * 1, timezone UTC
creates: workflow standard, runtime build-box, run as user_joe
definition_path: /…/unc/loop/7f9c2e1a-0b6d-4c1e-9a55-2f0c8e0d1a77.json`;

async function loopOptions(
  db: AppDb,
  session: ResolvedMcpSession,
  providerId: string | undefined,
): Promise<LoopOptionsData> {
  const project = await authorize(db, session, false);
  const catalog = loopTriggerCatalog({ ...project, repoUrl: null, forgeRepoId: null });
  const selected = providerId
    ? catalog.providers.find((provider) => provider.id === providerId)
    : undefined;
  if (providerId && !selected) throw new McpToolError(`unknown provider "${providerId}"`);
  const types = catalog.providers.flatMap((provider) =>
    provider.types.map((type) => ({ provider: provider.id, ...type })),
  );
  const kinds = loopTriggerKinds();
  const authorityKinds = [...new Set(kinds.map((kind) => kind.authorityKind))];
  const connectionKinds = authorityKinds.filter((kind) =>
    types.some((type) => type.authorityKind === kind && type.hasConnections),
  );
  const { connections, memberList } = await loopErrors(() =>
    db.transaction(async (tx) => {
      const connections: LoopOptionsData["connections"] = [];
      for (const kind of connectionKinds) {
        const listed = await listLoopConnections(tx, project, kind);
        if (!listed.length)
          connections.push({
            kind,
            provider: types.find((type) => type.authorityKind === kind)?.provider ?? kind,
            label: null,
            authorityConfig: null,
            unavailable: [],
          });
        for (const connection of listed)
          connections.push({
            kind,
            provider: connection.provider,
            label: connection.label,
            authorityConfig: connection.authorityConfig,
            unavailable: Object.entries(connection.eventAvailability)
              .filter(([, availability]) => availability.state !== "available")
              .map(([event, availability]) =>
                availability.state === "unknown"
                  ? `${event} unknown`
                  : `${event} unavailable: ${availability.message ?? availability.reasonCode ?? "unavailable"}`,
              ),
          });
      }
      const memberRows = await tx
        .select({ id: users.id, name: users.name })
        .from(members)
        .innerJoin(users, eq(users.id, members.userId))
        .where(eq(members.organizationId, project.accountId))
        .orderBy(asc(users.name));
      const memberList: LoopOptionsData["members"] = [];
      for (const member of memberRows)
        memberList.push({
          handle: formatUserWire(member.name),
          default: member.id === session.userId,
          eligible: await readUserEligibility(tx, {
            accountId: project.accountId,
            projectId: project.id,
            userId: member.id,
          }),
        });
      return { connections, memberList };
    }),
  );
  const destinations = (await listChannelDestinations(db, project)).map((destination) => ({
    label: `${destination.provider} ${destination.kind} ${destination.label}`,
    entry: {
      provider: destination.provider,
      kind: destination.kind,
      destination: destination.destination,
    } as JsonObject,
  }));
  const runtimeRows = await listEligibleRoutingRuntimes(db, {
    accountId: project.accountId,
    userId: session.userId ?? null,
  });
  const labelRows = await db
    .select({ name: taskLabels.name })
    .from(taskLabels)
    .where(eq(taskLabels.projectId, project.id))
    .orderBy(asc(taskLabels.position), asc(taskLabels.name));
  return {
    triggers: types.map((type) => ({
      provider: type.provider,
      type: type.type,
      flags: [
        type.hasConnections ? "connection" : null,
        type.hasTriggerChannel ? "trigger channel" : null,
        type.followUpSupported
          ? `follow-up${type.ownerResolvers.length ? ` (${type.ownerResolvers.map((resolver) => resolver.key).join(", ")})` : ""}`
          : null,
        type.supportsRoutingKey ? "routing key" : null,
        type.supportsWorkOnTriggerHead ? "work on PR head" : null,
        type.requiresSamplePayload ? "sample required" : null,
      ].filter((flag): flag is string => flag !== null),
    })),
    filters: types
      .filter((type) => type.filterFields?.length)
      .map((type) => ({
        event: `${type.provider} ${type.type}`,
        fields: (type.filterFields ?? []).map(
          (field) =>
            `${field.key}\t${field.options?.length ? field.options.map((option) => option.value).join(" | ") : field.kind}`,
        ),
      })),
    authorityConfigs: authorityKinds.map((kind) => ({
      kind,
      events: kinds
        .filter((entry) => entry.authorityKind === kind)
        .flatMap((entry) => entry.eventTypes.map((type) => `${entry.provider} ${type}`)),
      fields: describeSchemaFields(loopAuthorityConfigSchema(kind)),
    })),
    connections,
    destinations,
    runtimes: runtimeRows.map(({ name, status }) => ({ name, status })),
    labels: labelRows.map((row) => row.name),
    members: memberList,
    taskFields: Object.entries(TASK_SNAPSHOT_SCHEMA.properties ?? {}).map(
      ([key, field]) => `task.${key}\t${field.type}: ${field.description ?? ""}`,
    ),
    ...(selected
      ? {
          provider: selected.types.map((type) => ({
            event: `${selected.id} ${type.type}`,
            fields: [
              ...describeSchemaFields(type.eventEnvelopeSchema, "event"),
              ...(type.catalogPayloadSchema
                ? describeSchemaFields(type.catalogPayloadSchema, "payload")
                : []),
            ],
            followUpFields: type.followUpPayloadSchema
              ? describeSchemaFields(type.followUpPayloadSchema, "payload")
              : [],
            example: (type.testMatchSample ?? null) as JsonValue,
          })),
        }
      : {}),
  };
}

async function loopSummary(
  db: AppDb,
  session: ResolvedMcpSession,
  loopId: string,
): Promise<LoopSummaryData & { definition: JsonObject }> {
  const rows = await loadLoopRows(db, session, loopId);
  const definition = await renderManagerDefinition(db, rows);
  return {
    loop_id: rows.head.id,
    name: rows.head.name,
    enabled: isEnabled(rows),
    revision: rows.revision.revisionNumber,
    invalid: rows.invalid,
    trigger: triggerSummary(rows),
    action: rows.head.action,
    action_summary: actionSummary(definition),
    seeded_by: rows.head.deletable ? null : rows.subscription.provider,
    definition,
  };
}

/** On the runtime path the fence runs `beforeTaskLock` and the body on the same transaction. */
function runtimeFenceTx(toolDb: AppDbOrTx): PublicationTx {
  return toolDb as PublicationTx;
}

/** One fenced attempt per metadata retry; preparation runs before owner locks on the runtime path. */
function fencedPublication<T>(
  fence: FencedMutation,
  prepare: (tx: PublicationTx) => Promise<void>,
  publish: (tx: PublicationTx) => Promise<T>,
  postCommit: (rootDb: AppDb) => Promise<void>,
): Promise<T> {
  return loopErrors(() =>
    withRoutingMetadataRetry(() => {
      let prepared = false;
      return fence(
        async (toolDb) => {
          if (prepared) {
            return publish(runtimeFenceTx(toolDb));
          }
          return toolDb.transaction(async (tx) => {
            await prepare(tx);
            return publish(tx);
          });
        },
        {
          beforeTaskLock: async (tx) => {
            await prepare(tx);
            prepared = true;
          },
          postCommit,
        },
      );
    }),
  );
}

export function registerManagerLoopTools(
  server: ToolRegistrar,
  db: AppDb,
  session: ResolvedMcpSession,
  runTool: RunTool,
  runPhasedMutationTool: RunPhasedMutationTool,
): void {
  server.registerTool(
    "list_loop_options",
    {
      description: `List what a loop definition can reference: triggers and their capabilities, trigger.filter and trigger.authorityConfig fields, connections, channel destinations, runtimes, labels and members. Field meanings are in $UNC_AGENT_DIR/<project>/loop/schema.json; workflows come from list_workflows. Destination task fields are listed separately and are available only in follow-up conditions and existing-task messages. Pass provider to add that provider's placeholder/condition fields and example events. For config.channels, copy the actual entry from the channel destinations listing.\n\nExample output:\n${OPTIONS_EXAMPLE}\n\nWith provider=slack it adds:\n${PROVIDER_EXAMPLE}`,
      inputSchema: z.strictObject({
        provider: z
          .string()
          .min(1)
          .optional()
          .describe("Provider id from the triggers section, e.g. slack"),
      }),
    },
    (input: { provider?: string }) =>
      runTool("list_loop_options", input, () => loopOptions(db, session, input.provider)),
  );

  server.registerTool(
    "list_loops",
    {
      description:
        "List the project's loops in evaluation order: lower priority numbers are evaluated first and the first matching loop wins.\n\nExample output:\n7f9c2e1a-0b6d-4c1e-9a55-2f0c8e0d1a77\tWeekly report\tcreates tasks\tschedule tick\tdisabled\tpriority 3\n0c41d2b8-5e3f-4a7c-8b19-6d2e4f0a9c35\tPR review\tcreates tasks\tgithub pull_request\tenabled\tpriority 4\tinvalid: Forge automation not configured",
      inputSchema: z.strictObject({}),
    },
    (input: Record<string, never>) =>
      runTool("list_loops", input, async () => {
        await authorize(db, session, false);
        const rows = await loopRowsQuery(db)
          .where(and(eq(projectLoops.projectId, session.projectId), isNull(projectLoops.deletedAt)))
          .orderBy(asc(projectLoops.priority), asc(projectLoops.createdAt));
        const reasons = await currentLoopInvalidReasons(db, rows);
        return {
          loops: rows.map((row, index) => {
            const reason = reasons[index];
            return {
              loop_id: row.head.id,
              name: row.head.name,
              action: row.head.action,
              trigger: `${row.subscription.provider} ${row.subscription.eventTypes.join(", ")}`,
              enabled: isEnabled(row),
              priority: row.head.priority,
              invalid: reason ? loopReasonLabel(reason) : null,
            };
          }),
        };
      }),
  );

  server.registerTool(
    "get_loop",
    {
      description: `Show one loop and write its current definition to a file to edit and pass to update_loop. An \`invalid: <reason>\` line appears for invalid loops, and a \`deletable: no, …\` line for loops seeded by an integration.\n\nExample output:\n${GET_EXAMPLE}`,
      inputSchema: z.strictObject({ loop_id: z.uuid().describe("Loop id from list_loops") }),
    },
    (input: { loop_id: string }) =>
      runTool("get_loop", input, async () => {
        await authorize(db, session, false);
        if (session.source !== "runtime") return loopSummary(db, session, input.loop_id);
        return withRuntimeMcpMaterializationFence(db, session, "get_loop", async (tx) => {
          const inline = await loopSummary(tx, session, input.loop_id);
          const builder = new RuntimeMaterializationBuilder(
            await loadRuntimeMcpIoAuthoritySnapshot(tx, session),
          );
          const { definition, ...summary } = inline;
          const rendered: LoopSummaryData = {
            ...summary,
            definition_path: builder.file(
              `${session.projectSlug}/loop/${inline.loop_id}.json`,
              `${JSON.stringify(definition, null, 2)}\n`,
            ),
          };
          const data = jsonCopy(inline);
          return session.presentation === "machine"
            ? builder.json(data, jsonCopy(rendered))
            : builder.plain(renderGetLoop(inline), renderGetLoop(rendered), data);
        });
      }),
  );

  const runtimeInput = session.source === "runtime";
  const definitionPath = agentFilePathInputSchema.describe(
    "Absolute path to the definition JSON file under $UNC_AGENT_DIR",
  );
  const oneDefinition = (input: { definition?: string; definition_path?: string }) =>
    hasExactlyOneInput(input.definition, input.definition_path);
  const ONE_DEFINITION = "Exactly one of definition or definition_path is required";
  const createInputSchema = runtimeInput
    ? z
        .strictObject({
          definition: definitionInput.optional(),
          definition_path: definitionPath.optional(),
        })
        .refine(oneDefinition, ONE_DEFINITION)
    : z.strictObject({ definition: definitionInput });
  const loopIdInput = z.uuid().describe("Loop id from list_loops");
  const expectedRevision = z
    .number()
    .int()
    .min(1)
    .max(MAX_PG_INTEGER)
    .optional()
    .describe("Always pass the revision number returned by get_loop");
  const updateInputSchema = runtimeInput
    ? z
        .strictObject({
          loop_id: loopIdInput,
          expected_revision: expectedRevision,
          definition: definitionInput.optional(),
          definition_path: definitionPath.optional(),
        })
        .refine(oneDefinition, ONE_DEFINITION)
    : z.strictObject({
        loop_id: loopIdInput,
        expected_revision: expectedRevision,
        definition: definitionInput,
      });
  const definitionText = (input: { definition?: string; definition_path?: string }) =>
    requireInlineInput(input.definition, input.definition_path, "definition_path");

  server.registerTool(
    "create_loop",
    {
      description:
        "Create a loop from a definition validated against $UNC_AGENT_DIR/<project>/loop/schema.json. New loops start disabled; the user enables them in Settings → Loops. Webhook secrets are never returned to you.\n\nExample output:\ncreated 7f9c2e1a-0b6d-4c1e-9a55-2f0c8e0d1a77 revision 1, disabled (the user enables it in Settings → Loops)",
      inputSchema: createInputSchema,
    },
    (input: { definition?: string; definition_path?: string }) =>
      runPhasedMutationTool("create_loop", input, async (rootDb, fence) => {
        const definition = parseManagerLoopDefinition(definitionText(input));
        await authorize(rootDb, session, true);
        const userId = sessionUser(session);
        const raw = {
          projectId: session.projectId,
          ...(await resolveLoopRefs(rootDb, session, definition)),
        };
        const created = await fencedPublication(
          fence,
          (tx) => prepareLoopCreation(tx, raw),
          (tx) => createLoop(tx, raw, userId, { enabled: false }),
          (root) => publishLoopChanged(root, session.projectId),
        );
        const rows = await loadLoopRows(rootDb, session, created.id);
        return withMcpMeta(
          {
            loop_id: created.id,
            revision: rows.revision.revisionNumber,
            enabled: isEnabled(rows),
            invalid: rows.invalid,
            secret_issued: created.revealOnce !== undefined,
          } satisfies LoopWriteData,
          { rowTarget: { name: rows.head.name } },
        );
      }),
  );

  server.registerTool(
    "update_loop",
    {
      description:
        "Publish a new revision of a loop from an edited definition. Start from the definition returned by get_loop and always pass its revision as expected_revision to avoid overwriting newer edits. Enabled state is unchanged, so on an enabled loop the change is live immediately. Action, provider and authority kind cannot change.\n\nExample output:\npublished 7f9c2e1a-0b6d-4c1e-9a55-2f0c8e0d1a77 revision 2, enabled: changes are live",
      inputSchema: updateInputSchema,
    },
    (input: {
      loop_id: string;
      expected_revision?: number;
      definition?: string;
      definition_path?: string;
    }) =>
      runPhasedMutationTool("update_loop", input, async (rootDb, fence) => {
        const definition = parseManagerLoopDefinition(definitionText(input));
        await authorize(rootDb, session, true);
        await loadLoopRows(rootDb, session, input.loop_id);
        const userId = sessionUser(session);
        const raw = {
          loopId: input.loop_id,
          ...(await resolveLoopRefs(rootDb, session, definition)),
        };
        const published = await fencedPublication(
          fence,
          (tx) => prepareLoopRevision(tx, input.loop_id, raw),
          (tx) =>
            publishLoopRevision(tx, raw, userId, { expectedRevision: input.expected_revision }),
          (root) => publishLoopChanged(root, session.projectId),
        );
        const rows = await loadLoopRows(rootDb, session, input.loop_id);
        return {
          loop_id: published.id,
          revision: published.revisionNumber,
          enabled: isEnabled(rows),
          invalid: rows.invalid,
        } satisfies LoopWriteData;
      }),
  );
}
