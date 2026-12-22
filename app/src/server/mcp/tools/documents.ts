import { DOCUMENT_RATIONALE_MAX } from "@/server/engine/document-rationale-limit";
import { renderDocumentDiff } from "../render/reads";
import * as z from "zod";
import { CANVAS_DOCUMENT_KIND_NAME, DOCUMENT_LIMITS } from "@/lib/document-markdown";
import { parseDocumentTaskRefSource, parseUncRef } from "@/lib/unc-ref";
import type { AppDb } from "@/server/db/client";
import { eq } from "drizzle-orm";
import { documentKinds } from "@/server/db/schema";
import { McpToolError } from "@/server/engine/delivery";
import {
  assertAgentDocumentBodyCitesNoEntities,
  documentCanvasOwnerTaskIds,
  mcpCreateNativeDocument,
  mcpListDocuments,
  mcpUpdateNativeDocument,
  mcpUpdateProviderDocument,
  resolveAuthorizedDocumentWriteTarget,
} from "@/server/engine/documents";
import {
  createDocumentProposal,
  createDocumentProposalPostcommit,
  documentProposalMutationCommand,
  flushDocumentProposalPostcommit,
  updateDocumentProposal,
  type DocumentProposalMutationResult,
  type DocumentProposalPostcommit,
} from "@/server/engine/document-proposals";
import { resolveAuthorizedDocumentReadTarget } from "@/server/engine/document-attachments";
import { resultInvalidationOwnerPrelock } from "@/server/engine/validation-rounds";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import { resolveDocumentDiff } from "@/server/engine/document-diffs";
import { RuntimeMaterializationBuilder } from "@/server/mcp/runtime-materialization";
import { MAX_WRITE_AGENT_FILE_BYTES } from "@/server/runtime/protocol";
import {
  type RuntimeMcpMutationFenceOptions,
  withRuntimeMcpMaterializationFence,
  loadRuntimeMcpIoAuthoritySnapshot,
} from "@/server/mcp/mutation-authority";
import {
  agentFilePathInputSchema,
  hasAtMostOneInput,
  hasExactlyOneInput,
  optionalInlineInput,
  requireInlineInput,
} from "@/server/mcp/path-inputs";
import {
  type RunMutationTool,
  type RunRuntimeIoMutationTool,
  type RunTool,
  type ToolRegistrar,
  type ToolCallExtra,
  unfencedMutationRunner,
  unfencedRuntimeIoMutationRunner,
} from "../register-tools";

const MAX_TITLE = DOCUMENT_LIMITS.title;
const MAX_BODY = DOCUMENT_LIMITS.body;
const managerCanvasUpdateTool = "update_document" as const;
const documentRevisionRefSchema = z
  .string()
  .refine(
    (value) => parseUncRef(value)?.kind === "documentRevision",
    "Expected an exact document revision ref",
  );
const exactDocumentSourceRefSchema = z
  .string()
  .refine(
    (value) => parseDocumentTaskRefSource(value) !== null,
    "Expected an exact document revision or proposal ref",
  );
const taskRefSchema = z
  .string()
  .refine((value) => parseUncRef(value)?.kind === "task", "Expected a task ref");
const rationaleSchema = z
  .string()
  .min(1, "rationale is required")
  .max(DOCUMENT_RATIONALE_MAX)
  .describe("Why this mutation is necessary; retained in the document audit log");

interface DocumentReadToolOptions {
  defaultScope?: "task" | "project";
  manager?: boolean;
}

function documentDiffSourceToken(ref: string | null): string {
  if (ref === null) return "empty";
  const parsed = parseDocumentTaskRefSource(ref);
  if (parsed === null) throw new McpToolError("document diff source is invalid");
  if (parsed.kind === "documentRevision") return `revision-${String(parsed.revision)}`;
  return parsed.baseRevision === null
    ? `proposal-${String(parsed.proposal)}`
    : `revision-${String(parsed.baseRevision)}-proposal-${String(parsed.proposal)}`;
}

interface CreateDocumentPathInput {
  title: string;
  kind?: string;
  body?: string;
  body_path?: string;
  rationale: string;
}

interface UpdateDocumentPathInput {
  ref: string;
  title?: string;
  kind?: string;
  body?: string;
  body_path?: string;
  rationale: string;
}

function createDocumentInputSchema(runtime: boolean) {
  const shared = {
    title: z.string().min(1).max(MAX_TITLE),
    kind: z.string().optional().describe("One of list_document_kinds; defaults to general"),
    rationale: rationaleSchema,
  };
  return runtime
    ? z
        .strictObject({
          ...shared,
          body: z.string().max(MAX_BODY).optional(),
          body_path: agentFilePathInputSchema.optional(),
        })
        .refine(
          (input) => hasExactlyOneInput(input.body, input.body_path),
          "Exactly one of body or body_path is required",
        )
    : z.strictObject({ ...shared, body: z.string().max(MAX_BODY) });
}

function updateDocumentInputSchema(runtime: boolean, ref: z.ZodType<string>) {
  const shared = {
    ref,
    title: z.string().min(1).max(MAX_TITLE).optional(),
    kind: z.string().optional().describe("One of list_document_kinds"),
    rationale: rationaleSchema,
  };
  return runtime
    ? z
        .strictObject({
          ...shared,
          body: z.string().max(MAX_BODY).optional().describe("The whole new body, markdown"),
          body_path: agentFilePathInputSchema.optional(),
        })
        .refine(
          (input) => hasAtMostOneInput(input.body, input.body_path),
          "body and body_path are mutually exclusive",
        )
    : z.strictObject({
        ...shared,
        body: z.string().max(MAX_BODY).optional().describe("The whole new body, markdown"),
      });
}

/** Project-scoped reads available to task agents and managers. */
export function registerDocumentReadTools(
  server: ToolRegistrar,
  db: AppDb,
  session: ResolvedMcpSession,
  runTool: RunTool,
  options: DocumentReadToolOptions = {},
): void {
  const defaultScope = options.defaultScope ?? "task";
  const manager = options.manager === true;
  server.registerTool(
    "list_documents",
    {
      description: manager
        ? "List documents available to this task. Search the task or current project, including explicitly attached documents."
        : "List documents available to this task. Search the task or current project, including explicitly attached documents.",
      inputSchema: {
        scope: z
          .enum(["task", "project"])
          .optional()
          .describe(`${defaultScope} (default) or the other scope`),
        kind: z.string().optional().describe("Filter by kind; see list_document_kinds"),
        task_id: taskRefSchema.optional().describe("Owning task ref; overrides scope"),
        query: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .optional()
          .describe("Full-text title and body search"),
      },
    },
    async (input: {
      scope?: "task" | "project";
      kind?: string;
      task_id?: string;
      query?: string;
    }) =>
      runTool("list_documents", input, async () =>
        mcpListDocuments(db, session, { ...input, scope: input.scope ?? defaultScope }),
      ),
  );

  // The kind vocabulary is per-project and user-defined, so it cannot live in a
  // tool's input schema the way the old fixed enum did. This is where an agent
  // reads it before filing a document.
  server.registerTool(
    "list_document_kinds",
    {
      description: "List document kinds for the current project.",
      inputSchema: {},
    },
    async (input: Record<string, never>) =>
      runTool("list_document_kinds", input, async () => {
        const rows = await db
          .select({ name: documentKinds.name, description: documentKinds.description })
          .from(documentKinds)
          .where(eq(documentKinds.projectId, session.projectId))
          .orderBy(documentKinds.name);
        return { kinds: rows };
      }),
  );

  server.registerTool(
    "diff_document",
    {
      description: "Show a document diff in a file for runtime sessions or inline for client MCP.",
      inputSchema: {
        ref: exactDocumentSourceRefSchema,
        against: exactDocumentSourceRefSchema.optional(),
      },
    },
    (input: { ref: string; against?: string }) =>
      runTool("diff_document", input, () =>
        withRuntimeMcpMaterializationFence(db, session, "diff_document", async (db) => {
          const resolved = await resolveDocumentDiff(db, session, input);
          const inline = {
            document_ref: resolved.documentRef,
            from_ref: resolved.fromRef,
            to_ref: resolved.toRef,
            body: resolved.body,
          };
          if (session.source === "client_mcp") return inline;
          const builder = new RuntimeMaterializationBuilder(
            await loadRuntimeMcpIoAuthoritySnapshot(db, session),
          );

          const diffBytes = Buffer.byteLength(resolved.body, "utf8");
          if (diffBytes > MAX_WRITE_AGENT_FILE_BYTES)
            throw new McpToolError(
              `Cannot materialize document diff: ${String(diffBytes)} UTF-8 bytes exceeds the ${String(MAX_WRITE_AGENT_FILE_BYTES)} byte file limit. Diff closer revisions or read the two revisions directly.`,
            );
          const to = parseDocumentTaskRefSource(resolved.toRef);
          if (to === null) throw new McpToolError("document diff target is invalid");
          const relativePath = `${to.projectSlug}/doc/${String(to.documentSequence)}/diff/${documentDiffSourceToken(resolved.fromRef)}-to-${documentDiffSourceToken(resolved.toRef)}.diff`;
          const rendered = {
            document_ref: resolved.documentRef,
            from_ref: resolved.fromRef,
            to_ref: resolved.toRef,
            path: builder.file(relativePath, resolved.body),
          };
          return session.presentation === "machine"
            ? builder.json(inline, rendered)
            : builder.plain(renderDocumentDiff(inline), renderDocumentDiff(rendered), inline);
        }),
      ),
  );
}

/** Project-level document management for manager MCP sessions. */
export function registerManagerDocumentTools(
  server: ToolRegistrar,
  db: AppDb,
  session: ResolvedMcpSession,
  runTool: RunTool,
  runMutationTool: RunMutationTool = unfencedMutationRunner(db, runTool),
  runRuntimeIoMutationTool: RunRuntimeIoMutationTool = unfencedRuntimeIoMutationRunner(
    db,
    session,
    runTool,
  ),
): void {
  registerDocumentReadTools(server, db, session, runTool, {
    defaultScope: "project",
    manager: true,
  });

  server.registerTool(
    "create_document",
    {
      description: "Create a document in the project Library.",
      inputSchema: createDocumentInputSchema(session.source === "runtime"),
    },
    async (rawInput: CreateDocumentPathInput, extra: ToolCallExtra) => {
      const input = createDocumentToolInput(rawInput);
      return runMutationTool("create_document", input, async (toolDb) =>
        mcpCreateNativeDocument(
          toolDb,
          session,
          input,
          documentProposalMutationCommand(session, "create_document", extra.requestId),
        ),
      );
    },
  );

  server.registerTool(
    "update_document",
    {
      description:
        "Update a document by its exact current revision ref. Proposal refs are not accepted.",
      inputSchema: updateDocumentInputSchema(
        session.source === "runtime",
        documentRevisionRefSchema.describe("Exact revision ref returned by read"),
      ),
    },
    async (rawInput: UpdateDocumentPathInput, extra: ToolCallExtra) => {
      const input = updateDocumentToolInput(rawInput);
      let target;
      try {
        target = await resolveAuthorizedDocumentWriteTarget(db, session, input.ref);
      } catch (error) {
        const refusal =
          error instanceof Error ? error : new McpToolError("document update refused");
        return runTool("update_document", input, () => Promise.reject(refusal));
      }
      if (target.providerBacked && session.source === "runtime") {
        return runRuntimeIoMutationTool(managerCanvasUpdateTool, input, async (toolDb) =>
          mcpUpdateProviderDocument(
            toolDb,
            session,
            input,
            documentProposalMutationCommand(session, "update_document", extra.requestId),
            {},
            target,
          ),
        );
      }
      if (target.providerBacked) {
        return runMutationTool("update_document", input, async (toolDb) =>
          mcpUpdateProviderDocument(
            toolDb,
            session,
            input,
            documentProposalMutationCommand(session, "update_document", extra.requestId),
            {},
            target,
          ),
        );
      }
      return runMutationTool(
        "update_document",
        input,
        async (toolDb) =>
          mcpUpdateNativeDocument(
            toolDb,
            session,
            input,
            documentProposalMutationCommand(session, "update_document", extra.requestId),
            target,
          ),
        documentCanvasOwnerPrelock(target.documentId),
      );
    },
  );
}

/**
 * Mutations available only to non-manager answer tasks.
 *
 * A write to a document bound to a live Slack Canvas talks to Slack, so it runs
 * through the two-phase runtime-I/O runner: the generation fence holds task
 * and agent row locks through commit, and a Canvas mutation checkpoints every
 * dispatched step in its own committed transaction before the provider call —
 * neither survives being nested inside that fence. A native write is one
 * short transaction and takes the fence.
 */
export function registerDocumentWriteTools(
  server: ToolRegistrar,
  db: AppDb,
  session: ResolvedMcpSession,
  runTool: RunTool,
  runMutationTool: RunMutationTool = unfencedMutationRunner(db, runTool),
  runRuntimeIoMutationTool: RunRuntimeIoMutationTool = unfencedRuntimeIoMutationRunner(
    db,
    session,
    runTool,
  ),
): void {
  server.registerTool(
    "create_document",
    {
      description: "Create a document.",
      inputSchema: createDocumentInputSchema(session.source === "runtime"),
    },
    async (rawInput: CreateDocumentPathInput, extra: ToolCallExtra) => {
      const input = createDocumentToolInput(rawInput);
      return runMutationTool("create_document", input, async (db) =>
        mcpCreateNativeDocument(
          db,
          session,
          input,
          documentProposalMutationCommand(session, "create_document", extra.requestId),
        ),
      );
    },
  );

  server.registerTool(
    "update_document",
    {
      description: "Update the document revision or proposal named by ref.",
      inputSchema: updateDocumentInputSchema(
        session.source === "runtime",
        documentRevisionRefSchema.describe("Exact revision ref returned by read"),
      ),
    },
    async (rawInput: UpdateDocumentPathInput, extra: ToolCallExtra) => {
      const input = updateDocumentToolInput(rawInput);
      return runDirectDocumentUpdate(
        db,
        session,
        { runTool, runMutationTool, runRuntimeIoMutationTool },
        input,
        extra,
      );
    },
  );
}

interface CreateDocumentToolInput {
  title: string;
  kind?: string;
  body: string;
  rationale: string;
}

interface UpdateDocumentToolInput {
  ref: string;
  title?: string;
  kind?: string;
  body?: string;
  rationale: string;
}

/** Every agent document write builds its input here, so every one refuses a body that cites unc entities. */
function createDocumentToolInput(rawInput: CreateDocumentPathInput): CreateDocumentToolInput {
  const body = requireInlineInput(
    rawInput.body,
    "body_path" in rawInput ? rawInput.body_path : undefined,
    "body_path",
  );
  assertAgentDocumentBodyCitesNoEntities(body);
  return { title: rawInput.title, kind: rawInput.kind, body, rationale: rawInput.rationale };
}

function updateDocumentToolInput(rawInput: UpdateDocumentPathInput): UpdateDocumentToolInput {
  const body = optionalInlineInput(
    rawInput.body,
    "body_path" in rawInput ? rawInput.body_path : undefined,
    "body_path",
  );
  if (body !== undefined) assertAgentDocumentBodyCitesNoEntities(body);
  return {
    ref: rawInput.ref,
    title: rawInput.title,
    kind: rawInput.kind,
    body,
    rationale: rawInput.rationale,
  };
}

/**
 * One exact-revision direct update. A document bound to a live Slack Canvas
 * talks to Slack, so it takes the two-phase runtime-I/O runner; a native
 * document takes the fence.
 */
async function runDirectDocumentUpdate(
  db: AppDb,
  session: ResolvedMcpSession,
  runners: {
    runTool: RunTool;
    runMutationTool: RunMutationTool;
    runRuntimeIoMutationTool: RunRuntimeIoMutationTool;
  },
  input: UpdateDocumentToolInput,
  extra: ToolCallExtra,
) {
  let target;
  try {
    target = await resolveAuthorizedDocumentWriteTarget(db, session, input.ref);
  } catch (error) {
    const refusal = error instanceof Error ? error : new McpToolError("document update refused");
    return runners.runTool("update_document", input, () => Promise.reject(refusal));
  }
  return target.providerBacked
    ? runners.runRuntimeIoMutationTool("update_document", input, async (db) =>
        mcpUpdateProviderDocument(
          db,
          session,
          input,
          documentProposalMutationCommand(session, "update_document", extra.requestId),
          {},
          target,
        ),
      )
    : runners.runMutationTool(
        "update_document",
        input,
        async (db) =>
          mcpUpdateNativeDocument(
            db,
            session,
            input,
            documentProposalMutationCommand(session, "update_document", extra.requestId),
            target,
          ),
        documentCanvasOwnerPrelock(target.documentId),
      );
}

/**
 * Fence options for a native direct update. The write takes the document
 * owner's Canvas advisory lock, and mirror conversion and task retention take
 * that lock before the task row, so the fence takes it before the session task.
 */
function documentCanvasOwnerPrelock(documentId: string): RuntimeMcpMutationFenceOptions {
  return { prelock: { canvasTasks: (db) => documentCanvasOwnerTaskIds(db, documentId) } };
}

/**
 * Run one proposal write under the MCP fence. A proposal may invalidate the
 * task's submitted Result in the same transaction, so the fence first locks
 * the goal task and the running validation round's validator tasks and
 * runtimes. Result invalidation and document publication run after commit.
 */
function runDocumentProposalTool(
  runMutationTool: RunMutationTool,
  session: ResolvedMcpSession,
  toolName: "create_document" | "update_document",
  input: object,
  write: (
    toolDb: AppDb,
    postcommit: DocumentProposalPostcommit,
  ) => Promise<DocumentProposalMutationResult>,
) {
  // Reset per fenced attempt: a rolled-back attempt leaves nothing to publish.
  let postcommit = createDocumentProposalPostcommit();
  return runMutationTool(
    toolName,
    input,
    (toolDb) => {
      postcommit = createDocumentProposalPostcommit();
      return write(toolDb, postcommit);
    },
    {
      prelock: resultInvalidationOwnerPrelock(session.taskId),
      postCommit: (rootDb) => flushDocumentProposalPostcommit(rootDb, postcommit),
    },
  );
}

function runCreateDocumentProposal(
  runMutationTool: RunMutationTool,
  session: ResolvedMcpSession,
  input: CreateDocumentToolInput,
  extra: ToolCallExtra,
) {
  return runDocumentProposalTool(
    runMutationTool,
    session,
    "create_document",
    input,
    (toolDb, postcommit) =>
      createDocumentProposal(
        toolDb,
        session,
        input,
        documentProposalMutationCommand(session, "create_document", extra.requestId),
        postcommit,
      ),
  );
}

function runUpdateDocumentProposal(
  runMutationTool: RunMutationTool,
  session: ResolvedMcpSession,
  input: UpdateDocumentToolInput,
  extra: ToolCallExtra,
) {
  return runDocumentProposalTool(
    runMutationTool,
    session,
    "update_document",
    input,
    (toolDb, postcommit) =>
      updateDocumentProposal(
        toolDb,
        session,
        input,
        documentProposalMutationCommand(session, "update_document", extra.requestId),
        postcommit,
      ),
  );
}

/** Immutable proposal writes for tasks whose Result is required. */
export function registerDocumentProposalTools(
  server: ToolRegistrar,
  session: ResolvedMcpSession,
  runMutationTool: RunMutationTool,
): void {
  server.registerTool(
    "create_document",
    {
      description: "Create a document.",
      inputSchema: createDocumentInputSchema(session.source === "runtime"),
    },
    async (rawInput: CreateDocumentPathInput, extra: ToolCallExtra) =>
      runCreateDocumentProposal(runMutationTool, session, createDocumentToolInput(rawInput), extra),
  );

  server.registerTool(
    "update_document",
    {
      description: "Update the document revision or proposal named by ref.",
      inputSchema: updateDocumentInputSchema(session.source === "runtime", z.string()),
    },
    async (rawInput: UpdateDocumentPathInput, extra: ToolCallExtra) =>
      runUpdateDocumentProposal(runMutationTool, session, updateDocumentToolInput(rawInput), extra),
  );
}

const SLACK_DOCUMENT_RULE = `In a Slack task only '${CANVAS_DOCUMENT_KIND_NAME}' documents are written directly; they are scratch space synced to Slack Canvas. Every other write returns a proposal ref, and a user sees it only through submit_result. A proposal written after submit_result invalidates that Result: submit again with every proposal.`;

/**
 * Slack task writes with an optional Result: a `canvas` document stays a
 * direct write, and every other write is a proposal. Changing a document's
 * kind to or from `canvas` is a proposal too.
 */
export function registerDocumentHybridTools(
  server: ToolRegistrar,
  db: AppDb,
  session: ResolvedMcpSession,
  runTool: RunTool,
  runMutationTool: RunMutationTool,
  runRuntimeIoMutationTool: RunRuntimeIoMutationTool,
): void {
  server.registerTool(
    "create_document",
    {
      description: `Create a document. Kind '${CANVAS_DOCUMENT_KIND_NAME}' creates it directly and returns its revision ref; any other kind, or no kind, creates a proposal. ${SLACK_DOCUMENT_RULE}`,
      inputSchema: createDocumentInputSchema(session.source === "runtime"),
    },
    async (rawInput: CreateDocumentPathInput, extra: ToolCallExtra) => {
      const input = createDocumentToolInput(rawInput);
      if (input.kind !== CANVAS_DOCUMENT_KIND_NAME) {
        return runCreateDocumentProposal(runMutationTool, session, input, extra);
      }
      return runMutationTool("create_document", input, async (toolDb) =>
        mcpCreateNativeDocument(
          toolDb,
          session,
          input,
          documentProposalMutationCommand(session, "create_document", extra.requestId),
        ),
      );
    },
  );

  server.registerTool(
    "update_document",
    {
      description: `Update the document revision or proposal named by ref. A '${CANVAS_DOCUMENT_KIND_NAME}' document that stays '${CANVAS_DOCUMENT_KIND_NAME}' is updated directly; a proposal ref, any other document, or a kind change to or from '${CANVAS_DOCUMENT_KIND_NAME}' creates a proposal. ${SLACK_DOCUMENT_RULE}`,
      inputSchema: updateDocumentInputSchema(session.source === "runtime", z.string()),
    },
    async (rawInput: UpdateDocumentPathInput, extra: ToolCallExtra) => {
      const input = updateDocumentToolInput(rawInput);
      if (!(await isDirectCanvasUpdate(db, session, input))) {
        return runUpdateDocumentProposal(runMutationTool, session, input, extra);
      }
      return runDirectDocumentUpdate(
        db,
        session,
        { runTool, runMutationTool, runRuntimeIoMutationTool },
        input,
        extra,
      );
    },
  );
}

/**
 * Route a hybrid update: a revision ref of a readable `canvas` document whose
 * resulting kind stays `canvas` is direct. Anything else, including a ref this
 * read cannot resolve, goes to the proposal path, which reports its own
 * refusal. The direct write re-checks the kind under the document lock.
 */
async function isDirectCanvasUpdate(
  db: AppDb,
  session: ResolvedMcpSession,
  input: UpdateDocumentToolInput,
): Promise<boolean> {
  if (parseUncRef(input.ref)?.kind !== "documentRevision") return false;
  if ((input.kind ?? CANVAS_DOCUMENT_KIND_NAME) !== CANVAS_DOCUMENT_KIND_NAME) return false;
  const current = await resolveAuthorizedDocumentReadTarget(db, session, input.ref).catch(
    () => null,
  );
  return current?.document.kind === CANVAS_DOCUMENT_KIND_NAME;
}
