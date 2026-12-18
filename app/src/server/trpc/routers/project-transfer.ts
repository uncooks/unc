import { MAX_AGENT_OVERRIDES } from "@/server/trpc/input-bounds";
import { hasMemoryConflictMarkers } from "@/server/engine/memory/write-guards";
import { memorySeqCounters, memoryStages } from "@/server/db/schema";
import { TRPCError } from "@trpc/server";
import { and, asc, count, eq, inArray, isNull, max, ne, sql } from "drizzle-orm";
import JSZip from "jszip";
import { ulid } from "ulid";
import { z } from "zod";
import {
  agentRules,
  documents,
  memories,
  memoryKinds,
  projectCommandGuardrails,
  projectModels,
  projects,
  roles,
  workflowDelegationStyleEnum,
  workflowRoles,
  workflows,
  wireframes,
  isValidVisibility,
  MEMORY_CONTENT_MAX_DEFAULT,
} from "@/server/db/schema";
import {
  AGENT_RULE_CONTENT_MAX,
  AGENT_RULE_NAME_MAX,
  COMMAND_GUARDRAIL_NAME_MAX,
  COMMAND_GUARDRAIL_REASON_MAX,
  MODEL_MATCH_MAX,
  ORDERED_PROJECT_ITEM_POSITION_MAX,
  commandPrefixSchema,
} from "@/lib/agent-rules";
import {
  autoCompactTokensSchema,
  maxCompactionsSchema,
  projectModelMatchSchema,
} from "@/lib/model-compaction-policy";
import { harnessSettingsSchema } from "@/lib/harness-settings";
import {
  audienceNamesFromMask,
  isAgentAudienceMask,
  pollGuardrailSettingsSchema,
} from "@/lib/guardrails";
import { ROLE_AVATAR_VARIANT_COUNT } from "@/lib/role-avatar";
import { withDbRetry } from "@/server/db/retry";
import { maskCode } from "@/server/engine/memory/mask-code";
import { writeAndSyncConnections } from "@/server/engine/memory/references";
import { resolveMemorySettings } from "@/server/engine/memory/embedding/settings";
import {
  applyMemoryIndexes,
  lockMemoriesForIndex,
  computeMemoryIndexSafe,
} from "@/server/engine/memory/embedding/incremental";
import { armMemoryGraphWork } from "@/server/scheduler/due-work-producers";
import {
  editablePollGuardrailSettingsSchema,
  updateProjectPollGuardrailSettings,
} from "@/server/engine/project-guardrails";
import {
  assertWorkflowKindFlags,
  hasWorkflowKindChangeBlockers,
  lockWorkflowForKind,
  WORKFLOW_KIND_CONFLICT_MESSAGE,
  workflowKindChangeBlockedMessage,
  workflowKindChangeBlockers,
} from "@/server/engine/workflow-kind";
import {
  applyWorkflowDefaultValidatorRepairs,
  findWorkflowValidatorViolation,
  lockAndValidateRoleValidatorMutation,
  MANAGER_ROLE_WORKFLOW_MESSAGE,
  lockProjectValidatorRoles,
  resolveDefaultValidatorRoleId,
  type WorkflowDefaultValidatorRepair,
} from "@/server/engine/validator-constraints";
import { UNC_KIND_NAME } from "@/server/engine/prompts/unc";
import { agentConfigSchema } from "@/server/runtime/protocol";
import { nameFieldSchema } from "@/lib/name-regex";
import { getProjectForUser } from "@/server/trpc/access";
import { protectedProcedure, router } from "@/server/trpc/init";
import {
  publishProjectChanged,
  publishRoleChanged,
  publishWorkflowChanged,
} from "@/server/engine/user-signals";

/* ——— Size bounds (defense against oversized / zip-bomb bundles) ——— */

const MAX_ZIP_BASE64_CHARS = 32 * 1024 * 1024; // ~24 MB of binary
const MAX_JSON_FILE_CHARS = 16 * 1024 * 1024;
const MAX_ROLES = 2000;
const MAX_WORKFLOWS = 2000;
const MAX_MEMORY_KINDS = 1000;
const MAX_MEMORIES = 50000;
const MAX_PROMPT_RULES = 10000;
const MAX_COMMAND_GUARDRAILS = 10000;
const MAX_PROJECT_MODELS = 10000;
const MAX_PARTICIPANTS = 1000;
/* ——— Export / import Zod shapes ——— */

const exportedRoleSchema = z.object({
  name: nameFieldSchema(256),
  description: z.string().max(80),
  systemPrompt: z.string().max(65535),
  agent: agentConfigSchema,
  isValidator: z.boolean().default(false),
  // Defaulted so bundles exported before avatars remain importable. Applied on
  // create only: the face is seeded from the role id, so the variant carries no
  // meaning against an id it was not picked for. A newly created role gets a
  // fresh id and therefore a different face than it had in the source project.
  avatarVariant: z
    .number()
    .int()
    .min(0)
    .max(ROLE_AVATAR_VARIANT_COUNT - 1)
    .default(0),
});

const exportedWorkflowSchema = z.object({
  name: nameFieldSchema(256),
  coordinatorRoleName: nameFieldSchema(256),
  participantRoleNames: z.array(nameFieldSchema(256)).max(MAX_PARTICIPANTS).default([]),
  isGoalWorkflow: z.boolean().default(false),
  isCollabWorkflow: z.boolean().default(false),
  isManagerWorkflow: z.literal(false).default(false),
  description: z.string().max(2000).default(""),
  delegationStyle: z.enum(workflowDelegationStyleEnum).default("focused"),
  coordinatorAgentOverride: agentConfigSchema.optional(),
  participantAgentOverrides: z.record(nameFieldSchema(256), agentConfigSchema).default({}),
  defaultValidatorRoleName: nameFieldSchema(256).nullable().optional(),
  // Export marks a Manager-role coordinator with this sentinel (the manager role
  // itself is never exported). Import refuses such workflows: the Manager role
  // coordinates only the protected Manager workflow.
  coordinatorIsManager: z.boolean().default(false),
});

const exportedMemoryKindSchema = z.object({
  name: z.string().min(1).max(50),
  description: z.string().min(1).max(500),
});

const exportedMemorySchema = z.object({
  seq: z.number().int().positive(),
  description: z
    .string()
    .min(1)
    .max(200)
    .refine(
      (value) => !hasMemoryConflictMarkers(value),
      "Resolve memory conflict markers before importing",
    )
    .transform((description) => description.replace(/[\r\n]+/g, " ")),
  kindName: z.string().min(1),
  content: z
    .string()
    .min(1)
    .refine(
      (body) => !hasMemoryConflictMarkers(body),
      "Resolve memory conflict markers before importing",
    ),
  readOnly: z.boolean(),
  visibility: z.number().int().refine(isValidVisibility, "invalid memory visibility bitmask"),
  // v3 exporters omit task-scoped rows because tasks do not travel with a
  // project. Keep an explicit marker in the reader so a hand-built bundle can
  // never accidentally globalize one.
  taskScoped: z.boolean().default(false),
});

const modelMatchSchema = z
  .string()
  .max(MODEL_MATCH_MAX)
  .refine((value) => value === value.trim(), "Model match must be trimmed");
const audienceMaskSchema = z
  .number()
  .int()
  .refine((value) => isAgentAudienceMask(value), "Invalid audience mask");
const orderedPositionSchema = z.number().int().min(0).max(ORDERED_PROJECT_ITEM_POSITION_MAX);

const exportedPromptRuleSchema = z
  .object({
    name: z.string().min(1).max(AGENT_RULE_NAME_MAX),
    content: z.string().min(1).max(AGENT_RULE_CONTENT_MAX),
    modelMatch: modelMatchSchema,
    audienceMask: audienceMaskSchema,
    enabled: z.boolean(),
    position: orderedPositionSchema,
  })
  .strict();

const exportedCommandGuardrailSchema = z
  .object({
    name: z.string().trim().min(1).max(COMMAND_GUARDRAIL_NAME_MAX),
    reason: z.string().trim().min(1).max(COMMAND_GUARDRAIL_REASON_MAX),
    commandPrefix: commandPrefixSchema,
    modelMatch: modelMatchSchema,
    audienceMask: audienceMaskSchema,
    enabled: z.boolean(),
    position: orderedPositionSchema,
  })
  .strict();

const projectModelExportFields = {
  autoCompactTokens: autoCompactTokensSchema,
  maxCompactions: maxCompactionsSchema,
  enabled: z.boolean(),
};
const exportedProjectModelSchema = z
  .object({ modelMatch: projectModelMatchSchema, ...projectModelExportFields })
  .strict();

const manifestSchema = z.object({
  version: z.literal(4),
  exportedAt: z.string(),
  projectSlug: z.string(),
  warnings: z.array(z.string()).max(MAX_MEMORIES).default([]),
});

/* ——— helpers ——— */

async function readJsonFromZip<T>(zip: JSZip, filename: string, schema: z.ZodType<T>): Promise<T> {
  const file = zip.file(filename);
  if (!file) throw new TRPCError({ code: "BAD_REQUEST", message: `Missing ${filename} in ZIP` });
  const text = await file.async("string");
  if (text.length > MAX_JSON_FILE_CHARS) {
    throw new TRPCError({ code: "BAD_REQUEST", message: `${filename} is too large` });
  }
  let raw: z.infer<typeof schema> | undefined;
  try {
    raw = JSON.parse(text) as z.infer<typeof schema>;
  } catch {
    throw new TRPCError({ code: "BAD_REQUEST", message: `Invalid JSON in ${filename}` });
  }
  const result = schema.safeParse(raw);
  if (!result.success) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `Invalid ${filename}: ${result.error.issues.map((i) => i.message).join(", ")}`,
    });
  }
  return result.data;
}

/**
 * Bump each memory reference's sequence by `offset`, matching
 * `parseReferences` masking semantics: code fences / inline-backtick spans are
 * masked out, and the bare pattern uses a `(?<![\w/])` lookbehind so a memory ref
 * inside a longer token is left alone. The `(` before a Markdown link's URL
 * satisfies the lookbehind, so both bare and linked refs are rewritten. `maskCode` preserves character offsets, so matches found in
 * the masked string index the ORIGINAL content exactly.
 */
function rewriteMemoryRefs(content: string, offset: number): string {
  const masked = maskCode(content);
  const pattern = /(?<![\w/])memory:\/\/(\d+)/g;
  let out = "";
  let lastIndex = 0;
  for (let match = pattern.exec(masked); match !== null; match = pattern.exec(masked)) {
    const seqStr = match[1] ?? "";
    const digitsStart = match.index + "memory://".length;
    const digitsEnd = digitsStart + seqStr.length;
    out += content.slice(lastIndex, digitsStart);
    out += String(Number(seqStr) + offset);
    lastIndex = digitsEnd;
  }
  out += content.slice(lastIndex);
  return out;
}

function sortByExportedPosition<T extends { position: number }>(items: readonly T[]): T[] {
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => a.item.position - b.item.position || a.index - b.index)
    .map(({ item }) => item);
}

function nextAppendPosition(
  currentMax: number | null | undefined,
  count: number,
  label: string,
): number {
  const next = (currentMax ?? -1) + 1;
  if (count > 0 && next + count - 1 > ORDERED_PROJECT_ITEM_POSITION_MAX) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `Cannot import ${label}: target position range is exhausted`,
    });
  }
  return next;
}

/* ——— router ——— */

export const projectTransferRouter = router({
  export: protectedProcedure
    .input(z.object({ projectId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);

      // Fetch active roles (exclude manager role)
      const conditions = [eq(roles.projectId, input.projectId), isNull(roles.deletedAt)];
      if (project.managerRoleId) {
        conditions.push(ne(roles.id, project.managerRoleId));
      }
      const allRoles = await ctx.db
        .select()
        .from(roles)
        .where(and(...conditions));

      // Fetch active workflows (ordered so import can re-derive positions) +
      // their role associations, scoped to those workflows (no full scan).
      const allWorkflows = await ctx.db
        .select()
        .from(workflows)
        .where(
          and(
            eq(workflows.projectId, input.projectId),
            eq(workflows.isManagerWorkflow, false),
            isNull(workflows.deletedAt),
          ),
        )
        .orderBy(asc(workflows.position), asc(workflows.createdAt));
      const wfIdList = allWorkflows.map((w) => w.id);
      const allWorkflowRoles =
        wfIdList.length > 0
          ? await ctx.db
              .select()
              .from(workflowRoles)
              .where(inArray(workflowRoles.workflowId, wfIdList))
          : [];

      // Manager role name — needed only to name a manager-coordinated workflow's
      // coordinator (the manager role itself is never exported).
      const managerRoleName = project.managerRoleId
        ? ((
            await ctx.db
              .select({ name: roles.name })
              .from(roles)
              .where(eq(roles.id, project.managerRoleId))
              .limit(1)
          )[0]?.name ?? null)
        : null;

      // Fetch all memory kinds (including unc)
      const allKinds = await ctx.db
        .select()
        .from(memoryKinds)
        .where(eq(memoryKinds.projectId, input.projectId));

      // Fetch all memories
      const allMemories = await ctx.db
        .select({
          id: memories.id,
          seq: memories.seq,
          description: memories.description,
          kindId: memories.kindId,
          content: memories.content,
          readOnly: memories.readOnly,
          visibility: memories.visibility,
          migratedToRuleAt: memories.migratedToRuleAt,
        })
        .from(memories)
        .where(eq(memories.projectId, input.projectId));

      const allPromptRules = await ctx.db
        .select()
        .from(agentRules)
        .where(eq(agentRules.projectId, input.projectId))
        .orderBy(asc(agentRules.position), asc(agentRules.id));

      const allCommandGuardrails = await ctx.db
        .select()
        .from(projectCommandGuardrails)
        .where(eq(projectCommandGuardrails.projectId, input.projectId))
        .orderBy(asc(projectCommandGuardrails.position), asc(projectCommandGuardrails.id));

      const allProjectModels = await ctx.db
        .select()
        .from(projectModels)
        .where(eq(projectModels.projectId, input.projectId))
        .orderBy(asc(projectModels.modelMatch), asc(projectModels.id));

      const [documentCountRow] = await ctx.db
        .select({ value: count() })
        .from(documents)
        .where(eq(documents.projectId, input.projectId));
      const documentCount = documentCountRow?.value ?? 0;
      const [wireframeCountRow] = await ctx.db
        .select({ value: count() })
        .from(wireframes)
        .where(eq(wireframes.projectId, input.projectId));
      const wireframeCount = wireframeCountRow?.value ?? 0;

      // Build lookup maps
      const roleIdToName = new Map(allRoles.map((r) => [r.id, r.name]));
      const kindIdToName = new Map(allKinds.map((k) => [k.id, k.name]));

      // Build export objects
      const exportRoles = allRoles.map((r) => ({
        name: r.name,
        description: r.description,
        systemPrompt: r.systemPrompt,
        agent: r.agent,
        isValidator: r.isValidator,
        avatarVariant: r.avatarVariant,
      }));

      const exportWorkflows = allWorkflows
        .map((w) => {
          const coordinatorIsManager =
            project.managerRoleId != null && w.coordinatorRoleId === project.managerRoleId;
          // A manager-coordinated workflow names the manager role via the
          // sentinel; otherwise resolve the coordinator among exported roles.
          const coordName = coordinatorIsManager
            ? managerRoleName
            : roleIdToName.get(w.coordinatorRoleId);
          if (!coordName) return null; // coordinator was deleted; skip
          const participants = allWorkflowRoles
            .filter((wr) => wr.workflowId === w.id && wr.roleId !== w.coordinatorRoleId)
            .map((wr) => roleIdToName.get(wr.roleId))
            .filter((n): n is string => n != null);
          const defaultValidatorRoleName =
            w.defaultValidatorRoleId === null ? null : roleIdToName.get(w.defaultValidatorRoleId);
          if (w.defaultValidatorRoleId !== null && !defaultValidatorRoleName) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: `Workflow "${w.name}" has a default validator role that cannot be exported`,
            });
          }
          return {
            name: w.name,
            coordinatorRoleName: coordName,
            participantRoleNames: participants,
            isGoalWorkflow: w.isGoalWorkflow,
            isCollabWorkflow: w.isCollabWorkflow,
            description: w.description,
            delegationStyle: w.delegationStyle,
            coordinatorAgentOverride: w.agentOverrides?.[w.coordinatorRoleId],
            participantAgentOverrides: Object.fromEntries(
              participants.flatMap((name) => {
                const roleId = allRoles.find((role) => role.name === name)?.id;
                const config = roleId ? w.agentOverrides?.[roleId] : undefined;
                return config ? [[name, config] as const] : [];
              }),
            ),
            defaultValidatorRoleName,
            coordinatorIsManager,
          };
        })
        .filter((w): w is NonNullable<typeof w> => w != null);

      const exportKinds = allKinds.map((k) => ({
        name: k.name,
        description: k.description,
      }));

      const transferWarnings: string[] = [];
      if (documentCount > 0) {
        transferWarnings.push(
          `${String(documentCount)} task-owned ${documentCount === 1 ? "document" : "documents"} skipped: documents cannot be transferred without their tasks`,
        );
      }
      if (wireframeCount > 0) {
        transferWarnings.push(
          `${String(wireframeCount)} ${wireframeCount === 1 ? "wireframe" : "wireframes"} skipped: wireframe identities, revisions, and task associations are not transferred`,
        );
      }
      const exportMemories = allMemories
        // Task identity is intentionally not portable. Archived rule sources
        // are also omitted: their active agent_rules row carries the editable
        // data and the user explicitly does not need source archives exported.
        .filter((memory) => memory.migratedToRuleAt === null)
        .map((m) => ({
          seq: m.seq,
          description: m.description,
          kindName: kindIdToName.get(m.kindId) ?? "unknown",
          content: m.content,
          readOnly: m.readOnly,
          visibility: m.visibility,
          taskScoped: false,
        }));

      const exportPromptRules = allPromptRules.map((rule) => ({
        name: rule.name,
        content: rule.content,
        modelMatch: rule.modelMatch,
        audienceMask: rule.audienceMask,
        enabled: rule.enabled,
        position: rule.position,
      }));

      const exportCommandGuardrails = allCommandGuardrails.map((guardrail) => ({
        name: guardrail.name,
        reason: guardrail.reason,
        commandPrefix: guardrail.commandPrefix,
        modelMatch: guardrail.modelMatch,
        audienceMask: guardrail.audienceMask,
        enabled: guardrail.enabled,
        position: guardrail.position,
      }));

      const exportProjectModels = allProjectModels.map((model) => ({
        modelMatch: model.modelMatch,
        autoCompactTokens: model.autoCompactTokens,
        maxCompactions: model.maxCompactions,
        enabled: model.enabled,
      }));

      const pollSettings = pollGuardrailSettingsSchema.parse(project.pollGuardrailSettings);
      const exportPollGuardrailSettings = {
        mode: pollSettings.mode,
        audiences: audienceNamesFromMask(pollSettings.audienceMask),
        windowMs: pollSettings.windowMs,
        nudgeThreshold: pollSettings.nudgeThreshold,
        interruptThreshold: pollSettings.interruptThreshold,
        interruptDelayMs: pollSettings.interruptDelayMs,
      };

      const manifest = {
        version: 4 as const,
        exportedAt: new Date().toISOString(),
        projectSlug: project.slug,
        warnings: transferWarnings,
      };

      // Build ZIP
      const zip = new JSZip();
      zip.file("manifest.json", JSON.stringify(manifest, null, 2));
      zip.file("roles.json", JSON.stringify(exportRoles, null, 2));
      zip.file("workflows.json", JSON.stringify(exportWorkflows, null, 2));
      zip.file("memory-kinds.json", JSON.stringify(exportKinds, null, 2));
      zip.file("memories.json", JSON.stringify(exportMemories, null, 2));
      zip.file("prompt-rules.json", JSON.stringify(exportPromptRules, null, 2));
      zip.file("command-guardrails.json", JSON.stringify(exportCommandGuardrails, null, 2));
      zip.file("guardrail-settings.json", JSON.stringify(exportPollGuardrailSettings, null, 2));
      zip.file("model-compaction-policies.json", JSON.stringify(exportProjectModels, null, 2));
      if (project.harnessSettings) {
        zip.file("harness-settings.json", JSON.stringify(project.harnessSettings, null, 2));
      }

      const buf = await zip.generateAsync({ type: "nodebuffer" });
      const zipBase64 = buf.toString("base64");

      return {
        zipBase64,
        filename: `${project.slug}-export-${String(Date.now())}.zip`,
        warnings: transferWarnings,
      };
    }),

  import: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        zipBase64: z.string().min(1).max(MAX_ZIP_BASE64_CHARS),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);

      // Decode ZIP
      const buf = Buffer.from(input.zipBase64, "base64");
      const zip = await JSZip.loadAsync(buf);

      // Validate manifest
      const manifest = await readJsonFromZip(zip, "manifest.json", manifestSchema);

      // Read data (array sizes bounded to reject oversized / crafted bundles)
      const importRoles = await readJsonFromZip(
        zip,
        "roles.json",
        z.array(exportedRoleSchema).max(MAX_ROLES),
      );
      const importWorkflows = await readJsonFromZip(
        zip,
        "workflows.json",
        z.array(exportedWorkflowSchema).max(MAX_WORKFLOWS),
      );
      const importKinds = await readJsonFromZip(
        zip,
        "memory-kinds.json",
        z.array(exportedMemoryKindSchema).max(MAX_MEMORY_KINDS),
      );
      const importMemories = await readJsonFromZip(
        zip,
        "memories.json",
        z.array(exportedMemorySchema).max(MAX_MEMORIES),
      );
      if (zip.file("documents.json")) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Task-owned documents cannot be imported without their tasks",
        });
      }
      const importPromptRules = await readJsonFromZip(
        zip,
        "prompt-rules.json",
        z.array(exportedPromptRuleSchema).max(MAX_PROMPT_RULES),
      );
      const importCommandGuardrails = await readJsonFromZip(
        zip,
        "command-guardrails.json",
        z.array(exportedCommandGuardrailSchema).max(MAX_COMMAND_GUARDRAILS),
      );
      const importProjectModels = await readJsonFromZip(
        zip,
        "model-compaction-policies.json",
        z.array(exportedProjectModelSchema).max(MAX_PROJECT_MODELS),
      );
      const importHarnessSettings = zip.file("harness-settings.json")
        ? await readJsonFromZip(zip, "harness-settings.json", harnessSettingsSchema)
        : null;
      const importPollGuardrailSettings = zip.file("guardrail-settings.json")
        ? await readJsonFromZip(zip, "guardrail-settings.json", editablePollGuardrailSettingsSchema)
        : null;

      const transferableMemories = importMemories.filter((memory) => !memory.taskScoped);
      const importedMemoryRows = transferableMemories;
      if (
        importedMemoryRows.some((memory) => memory.readOnly && memory.kindName !== UNC_KIND_NAME)
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Read-only non-unc memories are not supported in project imports",
        });
      }

      const baseWarnings = [
        ...manifest.warnings,
        ...importMemories
          .filter((memory) => memory.taskScoped)
          .map(
            (memory) =>
              `Memory memory://${String(memory.seq)} ("${memory.description}") skipped: task-scoped memories cannot be imported without their task`,
          ),
      ];

      // Per-project settings drive chunking + embed model when queuing imported
      // memories for reindex (mirrors memory.create).
      const settings = resolveMemorySettings(project.memorySettings);

      const summary = {
        roles: { created: 0, updated: 0 },
        workflows: { created: 0, updated: 0, skipped: 0 },
        memoryKinds: { created: 0, updated: 0 },
        memories: { created: 0, indexed: 0, indexFailed: 0 },
        documents: { created: 0 },
        promptRules: { created: 0 },
        commandGuardrails: { created: 0 },
        projectModels: { created: 0, updated: 0 },
        pollGuardrailSettings: { updated: false },
        warnings: [...baseWarnings],
      };

      // Inputs for the post-commit embedding/chunk reindex. Embedding-model
      // inference must NOT run inside the import transaction (never hold DB locks
      // across inference — see incremental.ts); collected here during the tx and
      // indexed afterwards, so imported memories still become searchable.
      const indexInputs: {
        id: string;
        content: string;
        description: string;
        kindName: string;
        readOnly: boolean;
      }[] = [];

      // Wrap in withDbRetry (mirrors memory.create): a transient serialization /
      // deadlock conflict aborts the transaction, and a retry must start a FRESH
      // one. Reset the accumulators at the top of each attempt so a retry can't
      // double-count summary totals or duplicate warnings.
      await withDbRetry(() =>
        ctx.db.transaction(async (tx) => {
          summary.roles = { created: 0, updated: 0 };
          summary.workflows = { created: 0, updated: 0, skipped: 0 };
          summary.memoryKinds = { created: 0, updated: 0 };
          summary.memories = { created: 0, indexed: 0, indexFailed: 0 };
          summary.documents = { created: 0 };
          summary.promptRules = { created: 0 };
          summary.commandGuardrails = { created: 0 };
          summary.projectModels = { created: 0, updated: 0 };
          summary.pollGuardrailSettings = { updated: false };
          summary.warnings.splice(0, summary.warnings.length, ...baseWarnings);
          indexInputs.length = 0;

          // Project first, the order memory writers and quota policy use. Import
          // reads the committed max seq and inserts memories past it under this
          // lock. Runtime `save_memory` reads the max under the same lock, so
          // import and a runtime save never insert the same seq into
          // `memories_project_seq_uidx`. Client-MCP and tRPC saves read the max
          // before taking this lock.
          await tx
            .select({ id: projects.id })
            .from(projects)
            .where(eq(projects.id, input.projectId))
            .for("no key update");

          // Workflow writers lock project roles before workflow rows. Import
          // mutates both, so take the same broad role lock before either stage.
          await lockProjectValidatorRoles(tx, input.projectId);

          // Preflight every target-local counter before the first write. The tx
          // already makes the merge atomic; doing this up front also avoids doing
          // substantial work only to discover an overflowing position/revision.
          let memorySeqOffset = 0;
          if (transferableMemories.length > 0) {
            const minExportSeq = Math.min(...transferableMemories.map((memory) => memory.seq));
            const maxRows = await tx
              .select({ value: max(memories.seq) })
              .from(memories)
              .where(eq(memories.projectId, input.projectId));
            const [stageMax] = await tx
              .select({ value: max(memoryStages.seq) })
              .from(memoryStages)
              .where(eq(memoryStages.projectId, input.projectId));
            const [counter] = await tx
              .select()
              .from(memorySeqCounters)
              .where(eq(memorySeqCounters.projectId, input.projectId));
            memorySeqOffset =
              Math.max(maxRows[0]?.value ?? 0, stageMax?.value ?? 0, (counter?.nextSeq ?? 1) - 1) -
              minExportSeq +
              1;
          }
          const preparedPromptRules = sortByExportedPosition(importPromptRules).map((rule) =>
            exportedPromptRuleSchema.parse({
              ...rule,
              content: rewriteMemoryRefs(rule.content, memorySeqOffset),
            }),
          );
          const ruleMaxRows = await tx
            .select({ value: max(agentRules.position) })
            .from(agentRules)
            .where(eq(agentRules.projectId, input.projectId));
          let nextRulePosition = nextAppendPosition(
            ruleMaxRows[0]?.value,
            preparedPromptRules.length,
            "prompt rules",
          );

          const guardrailMaxRows = await tx
            .select({ value: max(projectCommandGuardrails.position) })
            .from(projectCommandGuardrails)
            .where(eq(projectCommandGuardrails.projectId, input.projectId));
          let nextGuardrailPosition = nextAppendPosition(
            guardrailMaxRows[0]?.value,
            importCommandGuardrails.length,
            "command guardrails",
          );

          /* ——— Step 1: Memory kinds ——— */
          const kindNameToId = new Map<string, string>();

          const existingKinds = await tx
            .select()
            .from(memoryKinds)
            .where(eq(memoryKinds.projectId, input.projectId));
          const existingKindsByName = new Map(existingKinds.map((k) => [k.name, k]));

          for (const ik of importKinds) {
            const existing = existingKindsByName.get(ik.name);
            if (existing) {
              // Update description
              if (existing.name !== UNC_KIND_NAME) {
                await tx
                  .update(memoryKinds)
                  .set({ description: ik.description })
                  .where(eq(memoryKinds.id, existing.id));
              }
              kindNameToId.set(ik.name, existing.id);
              summary.memoryKinds.updated++;
            } else {
              const id = ulid();
              await tx.insert(memoryKinds).values({
                id,
                projectId: input.projectId,
                name: ik.name,
                description: ik.description,
              });
              kindNameToId.set(ik.name, id);
              summary.memoryKinds.created++;
            }
          }

          // Ensure unc kind is in the map (it's always seeded)
          if (!kindNameToId.has(UNC_KIND_NAME)) {
            const uncRow = existingKindsByName.get(UNC_KIND_NAME);
            if (uncRow) kindNameToId.set(UNC_KIND_NAME, uncRow.id);
          }

          /* ——— Step 2: Roles ——— */
          const roleNameToId = new Map<string, string>();

          const existingRoles = await tx
            .select()
            .from(roles)
            .where(and(eq(roles.projectId, input.projectId), isNull(roles.deletedAt)));
          const existingRolesByName = new Map(existingRoles.map((r) => [r.name, r]));

          for (const ir of importRoles) {
            const existing = existingRolesByName.get(ir.name);
            // A well-formed bundle never carries the manager role (export omits
            // it); a crafted one could match the target's manager role by name and
            // mutate its prompt/agent/validator flag. Refuse to touch it.
            if (existing?.id === project.managerRoleId) {
              summary.warnings.push(
                `Role "${ir.name}" skipped: it is this project's manager role and cannot be overwritten by import`,
              );
              continue;
            }
            if (existing) {
              let nextIsValidator = ir.isValidator;
              let defaultRepairs: WorkflowDefaultValidatorRepair[] = [];
              if (ir.isValidator !== existing.isValidator) {
                const locked = await lockAndValidateRoleValidatorMutation(tx, {
                  projectId: input.projectId,
                  roleId: existing.id,
                  action: ir.isValidator ? "mark_validator" : "unmark_validator",
                });
                if (locked.violation) {
                  nextIsValidator = existing.isValidator;
                  summary.warnings.push(
                    `Role "${ir.name}": validator flag not applied — ${locked.violation.message}`,
                  );
                } else {
                  defaultRepairs = locked.defaultRepairs;
                }
              }
              await tx
                .update(roles)
                .set({
                  description: ir.description,
                  systemPrompt: ir.systemPrompt,
                  agent: ir.agent,
                  isValidator: nextIsValidator,
                  // avatarVariant is deliberately NOT updated: the face is
                  // seeded from the role id, which this branch keeps, so
                  // applying the bundle's variant would reroll an established
                  // role's face to something arbitrary for no gain.
                })
                .where(eq(roles.id, existing.id));
              await applyWorkflowDefaultValidatorRepairs(tx, defaultRepairs);
              roleNameToId.set(ir.name, existing.id);
              summary.roles.updated++;
            } else {
              const id = crypto.randomUUID();
              await tx.insert(roles).values({
                id,
                projectId: input.projectId,
                name: ir.name,
                description: ir.description,
                systemPrompt: ir.systemPrompt,
                agent: ir.agent,
                isValidator: ir.isValidator,
                avatarVariant: ir.avatarVariant,
              });
              roleNameToId.set(ir.name, id);
              summary.roles.created++;
            }
          }

          /* ——— Step 3: Workflows ——— */
          const existingWorkflows = await tx
            .select()
            .from(workflows)
            .where(and(eq(workflows.projectId, input.projectId), isNull(workflows.deletedAt)));
          const existingWfByName = new Map(existingWorkflows.map((w) => [w.name, w]));
          const validatorRoleRows = await tx
            .select({
              id: roles.id,
              projectId: roles.projectId,
              name: roles.name,
              isValidator: roles.isValidator,
              deletedAt: roles.deletedAt,
            })
            .from(roles)
            .where(eq(roles.projectId, input.projectId));
          const managerRoleName = validatorRoleRows.find(
            (role) => role.id === project.managerRoleId,
          )?.name;

          // Created workflows get sequential positions from max+1 (mirrors
          // workflow.create) so imports sort AFTER existing rows and preserve the
          // exported relative order rather than all colliding at 0.
          const maxPosRows = await tx
            .select({ value: max(workflows.position) })
            .from(workflows)
            .where(eq(workflows.projectId, input.projectId));
          let nextPosition = (maxPosRows[0]?.value ?? -1) + 1;

          for (const iw of importWorkflows) {
            if (existingWfByName.get(iw.name)?.isManagerWorkflow)
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: "The Manager workflow is protected and cannot be imported",
              });
            // Refuse raw Manager references before name resolution, which
            // never maps the target's Manager role and would silently drop it.
            if (
              iw.coordinatorIsManager ||
              (managerRoleName !== undefined &&
                (iw.coordinatorRoleName === managerRoleName ||
                  iw.participantRoleNames.includes(managerRoleName)))
            ) {
              summary.warnings.push(
                `Workflow "${iw.name}" skipped: ${MANAGER_ROLE_WORKFLOW_MESSAGE}`,
              );
              summary.workflows.skipped++;
              continue;
            }
            const coordId = roleNameToId.get(iw.coordinatorRoleName);
            if (!coordId) {
              summary.warnings.push(
                `Workflow "${iw.name}" skipped: coordinator role "${iw.coordinatorRoleName}" not found`,
              );
              summary.workflows.skipped++;
              continue;
            }
            // Dedupe participants and drop the coordinator: a duplicate
            // (workflowId, roleId) would violate the composite PK and abort the
            // whole transaction. Skip-with-warning instead.
            const resolvedParticipants = iw.participantRoleNames
              .map((n) => roleNameToId.get(n))
              .filter((id): id is string => id != null && id !== coordId);
            const participantIds = [...new Set(resolvedParticipants)];
            if (participantIds.length !== resolvedParticipants.length) {
              summary.warnings.push(`Workflow "${iw.name}": dropped duplicate participant role(s)`);
            }
            // A bundle without a default leaves the choice to
            // `resolveDefaultValidatorRoleId`: a valid current default, else the
            // sole active validator participant. Bundles exported from
            // workflows with one validator and no stored default import with
            // that validator as default.
            const requestedDefaultValidatorRoleId =
              iw.defaultValidatorRoleName == null
                ? undefined
                : roleNameToId.get(iw.defaultValidatorRoleName);
            if (
              iw.defaultValidatorRoleName != null &&
              requestedDefaultValidatorRoleId === undefined
            ) {
              summary.warnings.push(
                `Workflow "${iw.name}" skipped: default validator role "${iw.defaultValidatorRoleName}" not found`,
              );
              summary.workflows.skipped++;
              continue;
            }
            const agentOverrides = Object.fromEntries([
              ...(iw.coordinatorAgentOverride
                ? [[coordId, iw.coordinatorAgentOverride] as const]
                : []),
              ...Object.entries(iw.participantAgentOverrides).flatMap(([roleName, config]) => {
                const roleId = roleNameToId.get(roleName);
                return roleId && participantIds.includes(roleId) ? [[roleId, config] as const] : [];
              }),
            ]);

            const existing = existingWfByName.get(iw.name);
            const lockedExisting = existing
              ? await lockWorkflowForKind(tx, existing.id, "update")
              : undefined;

            if (lockedExisting?.isManagerWorkflow) {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: "The Manager workflow is protected and cannot be imported",
              });
            }
            if (Object.keys(agentOverrides).length > MAX_AGENT_OVERRIDES) {
              summary.warnings.push(
                `Workflow "${iw.name}" skipped: at most ${String(MAX_AGENT_OVERRIDES)} agent overrides are allowed`,
              );
              summary.workflows.skipped++;
              continue;
            }
            const incomingFlags = {
              isGoalWorkflow: iw.isGoalWorkflow,
              isCollabWorkflow: iw.isCollabWorkflow,
            };
            try {
              assertWorkflowKindFlags(incomingFlags);
            } catch {
              summary.warnings.push(
                `Workflow "${iw.name}" skipped: ${WORKFLOW_KIND_CONFLICT_MESSAGE}`,
              );
              summary.workflows.skipped++;
              continue;
            }

            // Round-trip workflow identity, but never reinterpret existing task
            // rows or strand a standard-only API key. A blocked import keeps the
            // target workflow's identity while still importing its safe fields.
            let finalIsGoalWorkflow = lockedExisting
              ? lockedExisting.isGoalWorkflow
              : iw.isGoalWorkflow;
            let finalIsCollabWorkflow = lockedExisting
              ? lockedExisting.isCollabWorkflow
              : iw.isCollabWorkflow;
            if (
              lockedExisting &&
              (iw.isGoalWorkflow !== lockedExisting.isGoalWorkflow ||
                iw.isCollabWorkflow !== lockedExisting.isCollabWorkflow)
            ) {
              const blockers = await workflowKindChangeBlockers(
                tx,
                lockedExisting.id,
                incomingFlags,
              );
              if (hasWorkflowKindChangeBlockers(blockers)) {
                summary.warnings.push(
                  `Workflow "${iw.name}": ${workflowKindChangeBlockedMessage(blockers, incomingFlags)}`,
                );
              } else {
                finalIsGoalWorkflow = iw.isGoalWorkflow;
                finalIsCollabWorkflow = iw.isCollabWorkflow;
              }
            }

            const effectiveDefaultValidatorRoleId = resolveDefaultValidatorRoleId({
              roleIds: participantIds,
              requestedDefaultValidatorRoleId,
              currentDefaultValidatorRoleId: lockedExisting?.defaultValidatorRoleId,
              roleRows: validatorRoleRows,
            });

            // Probe the effective role set: the bundle can wire pre-existing
            // validator roles into a workflow and reach a state the authoring
            // surfaces forbid. Skip with a warning — one bad workflow must not
            // abort the whole transaction.
            const violation = await findWorkflowValidatorViolation(tx, {
              coordinatorRoleId: coordId,
              roleIds: participantIds,
              defaultValidatorRoleId: effectiveDefaultValidatorRoleId,
            });
            if (violation) {
              summary.warnings.push(`Workflow "${iw.name}" skipped: ${violation}`);
              summary.workflows.skipped++;
              continue;
            }
            if (existing) {
              await tx
                .update(workflows)
                .set({
                  coordinatorRoleId: coordId,
                  description: iw.description,
                  delegationStyle: iw.delegationStyle,
                  isGoalWorkflow: finalIsGoalWorkflow,
                  isCollabWorkflow: finalIsCollabWorkflow,
                  agentOverrides: Object.keys(agentOverrides).length > 0 ? agentOverrides : null,
                  defaultValidatorRoleId: null,
                })
                .where(eq(workflows.id, existing.id));
              // Re-create workflow_roles — participants only; the coordinator role
              // is tracked via workflows.coordinatorRoleId and must NOT be inserted.
              await tx.delete(workflowRoles).where(eq(workflowRoles.workflowId, existing.id));
              for (const roleId of participantIds) {
                await tx.insert(workflowRoles).values({ workflowId: existing.id, roleId });
              }
              if (effectiveDefaultValidatorRoleId !== null) {
                await tx
                  .update(workflows)
                  .set({ defaultValidatorRoleId: effectiveDefaultValidatorRoleId })
                  .where(eq(workflows.id, existing.id));
              }
              summary.workflows.updated++;
            } else {
              const id = crypto.randomUUID();
              await tx.insert(workflows).values({
                id,
                projectId: input.projectId,
                name: iw.name,
                coordinatorRoleId: coordId,
                position: nextPosition,
                isGoalWorkflow: iw.isGoalWorkflow,
                isCollabWorkflow: iw.isCollabWorkflow,
                description: iw.description,
                delegationStyle: iw.delegationStyle,
                agentOverrides: Object.keys(agentOverrides).length > 0 ? agentOverrides : null,
                defaultValidatorRoleId: null,
              });
              nextPosition++;
              // Participants only; the coordinator role is tracked via
              // workflows.coordinatorRoleId and must NOT be inserted.
              for (const roleId of participantIds) {
                await tx.insert(workflowRoles).values({ workflowId: id, roleId });
              }
              if (effectiveDefaultValidatorRoleId !== null) {
                await tx
                  .update(workflows)
                  .set({ defaultValidatorRoleId: effectiveDefaultValidatorRoleId })
                  .where(eq(workflows.id, id));
              }
              summary.workflows.created++;
            }
          }

          /* ——— Step 4: Memories ——— */
          if (importedMemoryRows.length > 0) {
            // Insert all memories first
            const insertedMemories: {
              id: string;
              seq: number;
              content: string;
              values: typeof memories.$inferInsert;
            }[] = [];
            for (const im of importedMemoryRows) {
              const kindId = kindNameToId.get(im.kindName);
              if (!kindId) {
                throw new TRPCError({
                  code: "BAD_REQUEST",
                  message: `Memory kind "${im.kindName}" not found and not in export`,
                });
              }
              const newSeq = im.seq + memorySeqOffset;
              const rewrittenContent = rewriteMemoryRefs(im.content, memorySeqOffset);
              // Enforce the same content cap as memory.create — a bundle must not
              // smuggle oversized content past the limit (unc kind is exempt).
              if (
                im.kindName !== UNC_KIND_NAME &&
                rewrittenContent.length > MEMORY_CONTENT_MAX_DEFAULT
              ) {
                throw new TRPCError({
                  code: "BAD_REQUEST",
                  message: `Memory content exceeds ${String(MEMORY_CONTENT_MAX_DEFAULT)} characters. Remove prose and narration, leave facts, split it into smaller atomic memories if it still doesn't fit.`,
                });
              }
              const id = ulid();
              const now = new Date();
              insertedMemories.push({
                id,
                seq: newSeq,
                content: rewrittenContent,
                values: {
                  id,
                  projectId: input.projectId,
                  seq: newSeq,
                  description: im.description,
                  kindId,
                  content: rewrittenContent,
                  readOnly: im.readOnly,
                  visibility: im.visibility,
                  createdByAgentId: null,
                  createdAt: now,
                  updatedAt: now,
                },
              });
              indexInputs.push({
                id,
                content: rewrittenContent,
                description: im.description,
                kindName: im.kindName,
                readOnly: im.readOnly,
              });
              summary.memories.created++;
            }

            // Insert and sync memories after the project and sorted source/target locks.
            const syncResults = await writeAndSyncConnections(
              tx,
              insertedMemories.map((memory) => ({
                fromMemoryId: memory.id,
                projectId: input.projectId,
                content: memory.content,
                source: { kind: "new" as const, seq: memory.seq },
              })),
              async () => {
                if (insertedMemories.length > 0) {
                  const firstSeq = Math.min(...insertedMemories.map((row) => row.seq));
                  const nextSeq = Math.max(...insertedMemories.map((row) => row.seq)) + 1;
                  const [reserved] = await tx
                    .insert(memorySeqCounters)
                    .values({ projectId: input.projectId, nextSeq })
                    .onConflictDoUpdate({
                      target: memorySeqCounters.projectId,
                      set: { nextSeq },
                      setWhere: sql`${memorySeqCounters.nextSeq} <= ${firstSeq}`,
                    })
                    .returning();
                  if (!reserved)
                    throw new TRPCError({
                      code: "CONFLICT",
                      message: "Memory sequence changed during import; retry the import",
                    });
                }
                for (const memory of insertedMemories) {
                  await tx.insert(memories).values(memory.values);
                }
              },
            );
            for (const sync of syncResults) {
              if (sync.missing.length > 0) {
                throw new TRPCError({
                  code: "BAD_REQUEST",
                  message: `Memory references not found after import: ${sync.missing.map((s) => `memory://${String(s)}`).join(", ")}`,
                });
              }
            }
          }

          /* ——— Step 5: Prompt rules ——— */
          for (const rule of preparedPromptRules) {
            await tx.insert(agentRules).values({
              id: ulid(),
              projectId: input.projectId,
              name: rule.name,
              content: rule.content,
              modelMatch: rule.modelMatch,
              audienceMask: rule.audienceMask,
              enabled: rule.enabled,
              position: nextRulePosition++,
              // Imported ids and archive relationships are installation-local.
              // The editable rule is portable; its source memory is not.
              sourceMemoryId: null,
            });
            summary.promptRules.created++;
          }

          /* ——— Step 6: Command guardrails ——— */
          for (const guardrail of sortByExportedPosition(importCommandGuardrails)) {
            await tx.insert(projectCommandGuardrails).values({
              id: ulid(),
              projectId: input.projectId,
              name: guardrail.name,
              reason: guardrail.reason,
              commandPrefix: [...guardrail.commandPrefix],
              modelMatch: guardrail.modelMatch,
              audienceMask: guardrail.audienceMask,
              enabled: guardrail.enabled,
              position: nextGuardrailPosition++,
            });
            summary.commandGuardrails.created++;
          }

          /* ——— Step 7: Poll guardrail settings ——— */
          if (importPollGuardrailSettings) {
            const result = await updateProjectPollGuardrailSettings(tx, {
              projectId: input.projectId,
              input: importPollGuardrailSettings,
            });
            summary.pollGuardrailSettings.updated = result.changed;
          }

          if (importHarnessSettings) {
            await tx
              .update(projects)
              .set({ harnessSettings: importHarnessSettings })
              .where(eq(projects.id, input.projectId));
          }

          /* ——— Step 8: Model compaction policies ——— */
          const existingProjectModels = await tx
            .select({ modelMatch: projectModels.modelMatch })
            .from(projectModels)
            .where(eq(projectModels.projectId, input.projectId));
          const existingModelNames = new Set(existingProjectModels.map((row) => row.modelMatch));
          for (const model of importProjectModels) {
            await tx
              .insert(projectModels)
              .values({
                id: ulid(),
                projectId: input.projectId,
                ...model,
              })
              .onConflictDoUpdate({
                target: [projectModels.projectId, projectModels.modelMatch],
                set: {
                  autoCompactTokens: model.autoCompactTokens,
                  maxCompactions: model.maxCompactions,
                  enabled: model.enabled,
                  updatedAt: new Date(),
                },
              });
            if (existingModelNames.has(model.modelMatch)) summary.projectModels.updated++;
            else {
              summary.projectModels.created++;
              existingModelNames.add(model.modelMatch);
            }
          }
        }),
      );
      if (importHarnessSettings || importPollGuardrailSettings) {
        await publishProjectChanged(ctx.db, input.projectId);
      }

      if (summary.roles.created + summary.roles.updated > 0) {
        await publishRoleChanged(ctx.db, input.projectId);
      }
      if (summary.workflows.created + summary.workflows.updated > 0) {
        await publishWorkflowChanged(ctx.db, input.projectId);
      }

      // Post-commit: embed + index the imported memories so they're visible to
      // semantic search. Inference runs OUTSIDE any transaction (per
      // incremental.ts); the cheap chunk/embedding row writes are then applied in
      // a short transaction. Indexing is derived, backfillable data — a failure
      // here must not undo the committed import.
      //
      // A failure IS reported, though. Nothing sweeps unindexed memories back up:
      // only the write path (incremental.ts, on a later edit) and a manual
      // Reindex rebuild them, so an import whose embedding pass failed leaves
      // memories that no search can ever return, indefinitely and invisibly.
      // Every skipped memory is counted and surfaced as an import warning telling
      // the operator to run Reindex.
      if (indexInputs.length > 0) {
        const computed: {
          id: string;
          index: NonNullable<Awaited<ReturnType<typeof computeMemoryIndexSafe>>>;
        }[] = [];
        for (const m of indexInputs) {
          const index = await computeMemoryIndexSafe(
            {
              content: m.content,
              description: m.description,
              kindName: m.kindName,
              readOnly: m.readOnly,
            },
            settings,
            { projectId: input.projectId, memoryId: m.id },
          );
          if (index) computed.push({ id: m.id, index });
          else summary.memories.indexFailed += 1;
        }
        if (computed.length > 0) {
          try {
            await ctx.db.transaction(async (tx) => {
              // Memory rows before edges, as every other memory writer locks them.
              const held = await lockMemoriesForIndex(
                tx,
                input.projectId,
                computed.map(({ id }) => id),
              );
              await applyMemoryIndexes(
                tx,
                input.projectId,
                computed.flatMap(({ id, index }) =>
                  held.has(id) ? [{ memoryId: id, index, existing: true }] : [],
                ),
              );
            });
            await armMemoryGraphWork(ctx.db, input.projectId);
            summary.memories.indexed = computed.length;
          } catch (err) {
            // The import already committed; indexing is backfillable, so never
            // fail the response over it — but the rows ARE unsearchable until a
            // reindex, so the whole batch counts as failed.
            summary.memories.indexFailed += computed.length;
            console.error(
              "[project-transfer] post-import memory indexing failed",
              { projectId: input.projectId, memories: computed.length },
              err,
            );
          }
        }
        if (summary.memories.indexFailed > 0) {
          console.error("[project-transfer] imported memories left unindexed", {
            projectId: input.projectId,
            indexed: summary.memories.indexed,
            failed: summary.memories.indexFailed,
          });
          summary.warnings.push(
            `${String(summary.memories.indexFailed)} of ${String(indexInputs.length)} imported memories could not be embedded and will NOT be returned by search until you run Reindex (memory settings).`,
          );
        }
      }

      return summary;
    }),
});
