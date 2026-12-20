import { updateTaskPolicy } from "../helpers/fixtures";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
// The `typescript` 7 package has no compiler API. `@typescript/typescript6` is
// the TS 6 compiler API, published to run side by side with TS 7.
import ts from "@typescript/typescript6";
import { and, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { describe, expect, it } from "vitest";
import {
  artifacts,
  events,
  resultAttemptPublications,
  resultAttempts,
  resultItems,
  resultValidationLinks,
  taskResults,
  taskStates,
  tasks,
  validationFindings,
  validationRounds,
  validations,
} from "@/server/db/schema";
import {
  materializeStoredTaskPresentation,
  storedTaskPresentationSelect,
} from "@/server/task-state/presentation-read";
import { taskRouter } from "@/server/trpc/routers/task";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { seedSubmittedResult } from "../helpers/result-fixtures";
import { allocateTaskOwnedProjectSerial } from "@/server/engine/serials";
import {
  classifyTaskStateSource,
  COMPOSITE_TASK_STATE_STORAGE_FIELDS,
} from "./task-state-zero-writer.matcher";

const ROOT = path.resolve(import.meta.dirname, "../../");
const PRESENTATION_READ_MODULE = "@/server/task-state/presentation-read";
const RESOLVE_MODULE = "@/server/task-state/resolve";
const PRESENTATION_READ_PATH = "src/server/task-state/presentation-read.ts";
const ENTITY_RECOMPUTE_PATH = "src/server/task-state/entity-recompute.ts";
const RESOLVE_PATH = "src/server/task-state/resolve.ts";
const MATERIALIZING_READERS = [RESOLVE_PATH, "src/server/trpc/routers/task.ts"] as const;
const RESOLVING_READERS = ["src/server/mcp/tools/read.ts"] as const;
const SELECT_ONLY_READERS = [
  "src/server/engine/task-views.ts",
  "src/server/trpc/routers/task-heavy-slices.ts",
] as const;
const PUBLIC_READERS = [
  ...MATERIALIZING_READERS,
  ...RESOLVING_READERS,
  ...SELECT_ONLY_READERS,
] as const;

function source(relativePath: string): string {
  return readFileSync(path.join(ROOT, relativePath), "utf8");
}

function sourceFile(relativePath: string): ts.SourceFile {
  return ts.createSourceFile(
    relativePath,
    source(relativePath),
    ts.ScriptTarget.Latest,
    true,
    relativePath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
}

function importedNames(file: ts.SourceFile, moduleName: string): Map<string, string> {
  const imported = new Map<string, string>();
  for (const statement of file.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteralLike(statement.moduleSpecifier) ||
      statement.moduleSpecifier.text !== moduleName
    ) {
      continue;
    }
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      imported.set(element.propertyName?.text ?? element.name.text, element.name.text);
    }
  }
  return imported;
}

function importedModules(file: ts.SourceFile): Set<string> {
  return new Set(
    file.statements.flatMap((statement) =>
      ts.isImportDeclaration(statement) && ts.isStringLiteralLike(statement.moduleSpecifier)
        ? [statement.moduleSpecifier.text]
        : [],
    ),
  );
}

function unwrap(expression: ts.Expression): ts.Expression {
  let current = expression;
  for (;;) {
    if (ts.isParenthesizedExpression(current)) current = current.expression;
    else if (ts.isAsExpression(current)) current = current.expression;
    else if (ts.isSatisfiesExpression(current)) current = current.expression;
    else if (ts.isNonNullExpression(current)) current = current.expression;
    else return current;
  }
}

function memberName(node: ts.PropertyAccessExpression | ts.ElementAccessExpression) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  const argument = unwrap(node.argumentExpression);
  return ts.isStringLiteralLike(argument) ? argument.text : undefined;
}

interface TaskStateReadAudit {
  fields: { field: string; line: number }[];
  wholeTableSelections: number[];
}

/** Resolve direct schema imports and Drizzle aliases, then inspect the AST. */
function auditTaskStateReads(relativePath: string): TaskStateReadAudit {
  const file = sourceFile(relativePath);
  const tableNames = new Set<string>();
  const schemaNamespaces = new Set<string>();
  const aliasFactories = new Set<string>();
  const drizzleNamespaces = new Set<string>();
  for (const statement of file.statements) {
    if (
      ts.isImportDeclaration(statement) &&
      ts.isStringLiteralLike(statement.moduleSpecifier) &&
      statement.moduleSpecifier.text === "drizzle-orm"
    ) {
      const bindings = statement.importClause?.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) drizzleNamespaces.add(bindings.name.text);
      if (bindings && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          if ((element.propertyName?.text ?? element.name.text) === "aliasedTable") {
            aliasFactories.add(element.name.text);
          }
        }
      }
    }
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteralLike(statement.moduleSpecifier) ||
      statement.moduleSpecifier.text !== "@/server/db/schema"
    ) {
      continue;
    }
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) schemaNamespaces.add(bindings.name.text);
    if (bindings && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) {
        if ((element.propertyName?.text ?? element.name.text) === "taskStates") {
          tableNames.add(element.name.text);
        }
      }
    }
  }

  const isTaskStateTable = (raw: ts.Expression): boolean => {
    const expression = unwrap(raw);
    if (ts.isIdentifier(expression)) return tableNames.has(expression.text);
    return (
      ts.isPropertyAccessExpression(expression) &&
      expression.name.text === "taskStates" &&
      ts.isIdentifier(expression.expression) &&
      schemaNamespaces.has(expression.expression.text)
    );
  };

  // `aliasedTable(taskStates, ...)` is common in list predicates. Resolve alias
  // chains before inspecting field access.
  for (let pass = 0; pass < 8; pass += 1) {
    const before = tableNames.size;
    const visitAliases = (node: ts.Node): void => {
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer !== undefined
      ) {
        const initializer = unwrap(node.initializer);
        const isAliasCall =
          ts.isCallExpression(initializer) &&
          ((ts.isIdentifier(initializer.expression) &&
            aliasFactories.has(initializer.expression.text)) ||
            (ts.isPropertyAccessExpression(initializer.expression) &&
              initializer.expression.name.text === "aliasedTable" &&
              ts.isIdentifier(initializer.expression.expression) &&
              drizzleNamespaces.has(initializer.expression.expression.text)));
        if (
          ts.isCallExpression(initializer) &&
          isAliasCall &&
          initializer.arguments[0] !== undefined &&
          isTaskStateTable(initializer.arguments[0])
        ) {
          tableNames.add(node.name.text);
        }
      }
      ts.forEachChild(node, visitAliases);
    };
    visitAliases(file);
    if (tableNames.size === before) break;
  }

  const fields: TaskStateReadAudit["fields"] = [];
  const wholeTableSelections: number[] = [];
  const lineOf = (node: ts.Node) =>
    file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
  const isInsideSelectArgument = (node: ts.Node): boolean => {
    let current = node;
    while (!ts.isSourceFile(current.parent)) {
      const parent = current.parent;
      if (
        ts.isCallExpression(parent) &&
        parent.arguments.some((argument) => argument === current) &&
        ts.isPropertyAccessExpression(parent.expression) &&
        ["select", "selectDistinct"].includes(parent.expression.name.text)
      ) {
        return true;
      }
      current = parent;
    }
    return false;
  };
  const visit = (node: ts.Node): void => {
    if (
      (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
      isTaskStateTable(node.expression)
    ) {
      const field = memberName(node);
      if (field !== undefined && !field.startsWith("$")) fields.push({ field, line: lineOf(node) });
    }
    if (
      (ts.isSpreadAssignment(node) || ts.isSpreadElement(node)) &&
      isTaskStateTable(node.expression)
    ) {
      wholeTableSelections.push(lineOf(node));
    }
    if (
      ts.isPropertyAssignment(node) &&
      isTaskStateTable(node.initializer) &&
      isInsideSelectArgument(node)
    ) {
      wholeTableSelections.push(lineOf(node));
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ["select", "selectDistinct"].includes(node.expression.name.text) &&
      node.arguments.some((argument) => isTaskStateTable(argument))
    ) {
      wholeTableSelections.push(lineOf(node));
    }
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      ["getColumns", "getTableColumns"].includes(node.expression.text) &&
      node.arguments[0] !== undefined &&
      isTaskStateTable(node.arguments[0])
    ) {
      wholeTableSelections.push(lineOf(node));
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "from" &&
      node.arguments[0] !== undefined &&
      isTaskStateTable(node.arguments[0])
    ) {
      const receiver = unwrap(node.expression.expression);
      if (
        ts.isCallExpression(receiver) &&
        ts.isPropertyAccessExpression(receiver.expression) &&
        ["select", "selectDistinct"].includes(receiver.expression.name.text) &&
        receiver.arguments.length === 0
      ) {
        wholeTableSelections.push(lineOf(receiver));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return { fields, wholeTableSelections };
}

function callCount(file: ts.SourceFile, localName: string): number {
  let count = 0;
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === localName
    ) {
      count += 1;
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return count;
}

function serverSources(directory = path.join(ROOT, "src/server")): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...serverSources(absolute));
    else if (entry.isFile() && /\.tsx?$/.test(entry.name)) files.push(absolute);
  }
  return files;
}

const reviewActions = (
  actions: readonly { kind: string; ownerKind: string; ownerId: string | null }[],
) => actions.filter((action) => ["accept_deliverable", "reject_deliverable"].includes(action.kind));

async function loadPresentation(db: TestDb, taskId: string) {
  const [row] = await db
    .select({ task: tasks, ...storedTaskPresentationSelect })
    .from(tasks)
    .leftJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(eq(tasks.id, taskId))
    .limit(1);
  if (!row) throw new Error("task presentation fixture is missing");
  return materializeStoredTaskPresentation(row.task, row);
}

function createTaskCaller(db: TestDb, fixture: ScaffoldResult) {
  const now = new Date();
  return taskRouter.createCaller({
    db,
    session: {
      session: {
        id: "authoritative-owner-session",
        userId: fixture.userId,
        expiresAt: new Date(now.getTime() + 86_400_000),
        token: "test",
        createdAt: now,
        updatedAt: now,
        activeOrganizationId: fixture.accountId,
      },
      user: {
        id: fixture.userId,
        name: "owner-reader",
        email: "owner-reader@example.com",
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
    },
  });
}

async function setAssessDeliverable(db: TestDb, taskId: string): Promise<void> {
  await db
    .update(taskStates)
    .set({
      phase: "assess",
      outcome: null,
      closureCause: null,
      planGate: "none",
      assessMode: "deliverable",
      finishedAt: null,
    })
    .where(eq(taskStates.taskId, taskId));
}

async function insertResultCandidate(
  db: TestDb,
  fixture: ScaffoldResult,
  input: {
    cycle?: number;
    resultState?: "open" | "accepted";
    currentAttemptState?: "submitted" | "changes_requested";
    addNonCurrentSubmittedAttempt?: boolean;
  } = {},
) {
  const resultId = ulid();
  const attemptId = ulid();
  const cycle = input.cycle ?? 1;
  const resultState = input.resultState ?? "open";
  await db.insert(taskResults).values({
    id: resultId,
    projectId: fixture.projectId,
    taskId: fixture.taskId,
    cycle,
    number: 1,
    state: resultState,
    ...(resultState === "accepted"
      ? { acceptanceCause: "automatic_acceptance" as const, acceptedAt: new Date() }
      : {}),
  });
  await db.insert(resultAttempts).values({
    id: attemptId,
    projectId: fixture.projectId,
    taskId: fixture.taskId,
    resultId,
    cycle,
    attemptNumber: 1,
    coordinatorAgentId: fixture.coordinator.id,
    commandId: `read-boundary:${attemptId}`,
    summary: "Result owner candidate",
    requestHash: "a".repeat(64),
    validationRequired: false,
    state: input.currentAttemptState ?? "submitted",
  });
  await db
    .update(taskResults)
    .set({ currentAttemptId: attemptId })
    .where(eq(taskResults.id, resultId));
  let nonCurrentAttemptId: string | null = null;
  if (input.addNonCurrentSubmittedAttempt) {
    nonCurrentAttemptId = ulid();
    await db.insert(resultAttempts).values({
      id: nonCurrentAttemptId,
      projectId: fixture.projectId,
      taskId: fixture.taskId,
      resultId,
      cycle,
      attemptNumber: 2,
      coordinatorAgentId: fixture.coordinator.id,
      commandId: `read-boundary:${nonCurrentAttemptId}`,
      summary: "Stale submitted attempt",
      requestHash: "b".repeat(64),
      validationRequired: false,
      state: "submitted",
    });
  }
  return { resultId, attemptId, nonCurrentAttemptId };
}

async function setValidationRequired(db: TestDb, attemptId: string): Promise<void> {
  const [updated] = await db
    .update(resultAttempts)
    .set({ validationRequired: true })
    .where(eq(resultAttempts.id, attemptId))
    .returning({ id: resultAttempts.id });
  if (!updated) throw new Error("Result attempt fixture is missing");
}

async function linkValidation(
  db: TestDb,
  fixture: ScaffoldResult,
  result: { resultId: string; attemptId: string },
  input: { state: "running" | "blocking_findings" | "gate_open" },
): Promise<string> {
  const roundId = ulid();
  const validationId = ulid();
  const serial = await allocateTaskOwnedProjectSerial(db, fixture.taskId, "validation");
  const settled = input.state !== "running";
  await db
    .update(validationRounds)
    .set({ status: "cancelled", settledAt: new Date() })
    .where(
      and(eq(validationRounds.taskId, fixture.taskId), eq(validationRounds.status, "running")),
    );
  await db.insert(validationRounds).values({
    id: roundId,
    projectId: fixture.projectId,
    taskId: fixture.taskId,
    targetKind: "result",
    resultId: result.resultId,
    attemptId: result.attemptId,
    status: settled ? "settled" : "running",
    settlementReason: settled ? "all validation passes are terminal" : null,
    noticeSentAt: settled ? new Date() : null,
    settledAt: settled ? new Date() : null,
  });
  await db.insert(validations).values({
    id: validationId,
    taskId: fixture.taskId,
    projectId: serial.projectId,
    number: serial.number,
    kind: "result",
    roundId,
    attemptId: result.attemptId,
    status: settled ? "completed" : "running",
    completedAt: settled ? new Date() : null,
  });
  if (input.state === "blocking_findings") {
    const findingId = ulid();
    await db.insert(validationFindings).values({
      id: findingId,
      projectId: fixture.projectId,
      validationId,
      attemptId: result.attemptId,
      position: 0,
      severity: "BLOCKER",
      title: "Blocking validation finding",
      status: "open",
      decisionStatus: "none",
      lineageRootFindingId: findingId,
    });
  }
  await db.insert(resultValidationLinks).values({
    id: ulid(),
    projectId: fixture.projectId,
    taskId: fixture.taskId,
    resultId: result.resultId,
    attemptId: result.attemptId,
    validationId,
    validationTaskId: fixture.taskId,
  });
  return validationId;
}

describe("public task presentation read boundary", () => {
  it("selects only retained task-state columns in every public reader", () => {
    expect(COMPOSITE_TASK_STATE_STORAGE_FIELDS).toEqual([
      "taskId",
      "lifecycleVersion",
      "cycle",
      "phase",
      "outcome",
      "closureCause",
      "planGate",
      "assessMode",
      "pausedAt",
      "pausedBy",
      "phaseChangedAt",
      "finishedAt",
      "lastLifecycleEventId",
      "lastLifecycleSubjectKind",
      "projectionUpdatedAt",
    ]);
    const allowed = new Set<string>(COMPOSITE_TASK_STATE_STORAGE_FIELDS);
    for (const relativePath of [PRESENTATION_READ_PATH, ENTITY_RECOMPUTE_PATH, ...PUBLIC_READERS]) {
      const audit = auditTaskStateReads(relativePath);
      expect(
        audit.wholeTableSelections,
        `${relativePath} selects every task_states column`,
      ).toEqual([]);
      expect(
        audit.fields.filter(({ field }) => !allowed.has(field)),
        `${relativePath} reads a non-reducer task_states column`,
      ).toEqual([]);
    }
  });

  it("routes public presentation readers through the sanctioned selector and materializer", () => {
    for (const relativePath of [...MATERIALIZING_READERS, ...SELECT_ONLY_READERS]) {
      const imports = importedNames(sourceFile(relativePath), PRESENTATION_READ_MODULE);
      expect(imports.has("storedTaskPresentationSelect"), relativePath).toBe(true);
    }
    for (const relativePath of MATERIALIZING_READERS) {
      const file = sourceFile(relativePath);
      const imports = importedNames(file, PRESENTATION_READ_MODULE);
      const materializer = imports.get("materializeStoredTaskPresentation");
      expect(materializer, relativePath).toBeDefined();
      expect(callCount(file, materializer ?? ""), relativePath).toBeGreaterThan(0);
    }
    for (const relativePath of RESOLVING_READERS) {
      const imports = importedNames(sourceFile(relativePath), RESOLVE_MODULE);
      expect(imports.has("resolveTaskState"), relativePath).toBe(true);
    }

    const coreImports = importedNames(sourceFile(PRESENTATION_READ_PATH), "@/server/db/schema");
    for (const ownerBundle of ["artifacts", "events", "resultAttemptPublications", "validations"]) {
      expect(coreImports.has(ownerBundle), `presentation-read imports ${ownerBundle}`).toBe(false);
    }

    for (const relativePath of [PRESENTATION_READ_PATH, RESOLVE_PATH]) {
      const modules = importedModules(sourceFile(relativePath));
      expect(modules.has("@/server/task-state/owners"), relativePath).toBe(false);
      expect(
        [...importedNames(sourceFile(relativePath), "@/server/lifecycle/reducer").keys()].filter(
          (name) => name !== "LifecycleEventRecord",
        ),
        relativePath,
      ).toEqual(relativePath === PRESENTATION_READ_PATH ? ["replayTaskLifecycleChain"] : []);
      expect(classifyTaskStateSource(relativePath, source(relativePath)).writers).toEqual([]);
    }

    const directComposers = serverSources()
      .map((absolute) => path.relative(ROOT, absolute))
      .filter((relativePath) => relativePath !== PRESENTATION_READ_PATH)
      .filter((relativePath) => {
        const file = sourceFile(relativePath);
        return (
          importedNames(file, "@/lib/task-state/action-policy").has("deriveTaskAvailableActions") ||
          importedNames(file, "@/lib/task-state/presentation-dto").has("taskPresentationSchema")
        );
      });
    expect(directComposers).toEqual([]);
  });

  it("keeps a current Result attempt authoritative after publication and unrelated rows", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, { withWorker: false });
      await updateTaskPolicy(db, fixture.taskId, { deliveryCode: "not_required" });
      const result = await seedSubmittedResult(db, fixture.taskId, "Authoritative Result");

      const staleAttemptId = ulid();
      await db.insert(resultAttempts).values({
        id: staleAttemptId,
        projectId: fixture.projectId,
        taskId: fixture.taskId,
        resultId: result.resultId,
        cycle: 1,
        attemptNumber: 2,
        coordinatorAgentId: fixture.coordinator.id,
        commandId: `stale-attempt:${staleAttemptId}`,
        summary: "Non-current submitted attempt",
        requestHash: "c".repeat(64),
        validationRequired: false,
      });

      const itemId = ulid();
      const artifactId = ulid();
      const publicationId = ulid();
      await db.insert(resultItems).values({
        id: itemId,
        projectId: fixture.projectId,
        attemptId: result.attemptId,
        position: 0,
        registeredType: "repository_snapshot",
        role: "primary",
        title: "unc/read-boundary",
        displayMetadata: {},
        snapshotSourceTaskId: fixture.taskId,
        snapshotBranch: "unc/read-boundary",
        snapshotHeadSha: "d".repeat(40),
        snapshotProvider: "github",
      });
      await db.insert(artifacts).values({
        seq: 1,
        id: artifactId,
        taskId: fixture.taskId,
        projectId: fixture.projectId,
        agentId: fixture.coordinator.id,
        type: "pr",
        refData: { providerId: "pr-648", headBranch: "unc/read-boundary" },
        prNumber: 648,
        prUrl: "https://example.test/pull/648",
      });
      await db.insert(resultAttemptPublications).values({
        id: publicationId,
        projectId: fixture.projectId,
        taskId: fixture.taskId,
        resultId: result.resultId,
        attemptId: result.attemptId,
        primaryItemId: itemId,
        provider: "github",
        providerPullRequestId: "pr-648",
        providerPullRequestNumber: 648,
        providerPullRequestUrl: "https://example.test/pull/648",
        baseBranch: "main",
        headBranch: "unc/read-boundary",
        submittedHeadSha: "d".repeat(40),
        publicationCommandId: `publish:${publicationId}`,
      });
      const [state] = await db
        .select({ lifecycleHead: taskStates.lastLifecycleEventId })
        .from(taskStates)
        .where(eq(taskStates.taskId, fixture.taskId));
      if (!state?.lifecycleHead) throw new Error("fixture lifecycle head is missing");
      const publicationEventId = ulid();
      await db.insert(events).values({
        id: publicationEventId,
        taskId: fixture.taskId,
        eventType: "ResultPublished",
        source: "system",
        payload: {
          type: "ResultPublished",
          cycle: 1,
          resultId: result.resultId,
          attemptId: result.attemptId,
          itemId,
          publicationId,
        },
        lifecycleSubjectKind: "task",
        lifecycleTaskId: fixture.taskId,
        previousLifecycleEventId: state.lifecycleHead,
      });
      await db
        .update(taskStates)
        .set({ lastLifecycleEventId: publicationEventId, lastLifecycleSubjectKind: "task" })
        .where(eq(taskStates.taskId, fixture.taskId));
      await db.insert(validations).values({
        id: ulid(),
        taskId: fixture.taskId,
        projectId: sql`(SELECT project_id FROM tasks WHERE id = ${fixture.taskId})`,
        number: 20002,
        kind: "result",
        status: "completed",
        completedAt: new Date(),
      });

      const other = await scaffoldTask(db, { withWorker: false, taskNumber: 2 });
      await seedSubmittedResult(db, other.taskId, "Unrelated task Result");

      const expected = [
        { kind: "accept_deliverable", ownerKind: "result", ownerId: result.attemptId },
        { kind: "reject_deliverable", ownerKind: "result", ownerId: result.attemptId },
      ];
      const presentation = await loadPresentation(db, fixture.taskId);
      expect(reviewActions(presentation.availableActions)).toEqual(expected);

      const caller = createTaskCaller(db, fixture);
      const task = await caller.get({ projectId: fixture.projectId, id: fixture.taskId });
      expect(reviewActions(task?.state.availableActions ?? [])).toEqual(expected);
      const actions = await caller.actions({
        projectId: fixture.projectId,
        taskId: fixture.taskId,
      });
      expect(reviewActions(actions?.availableActions ?? [])).toEqual(expected);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("offers Accept and Request changes in every validation state", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, { withWorker: false });
      await updateTaskPolicy(db, fixture.taskId, { deliveryCode: "not_required" });
      const result = await seedSubmittedResult(db, fixture.taskId, "Validation-gated Result");
      await setValidationRequired(db, result.attemptId);

      const staleAttemptId = ulid();
      await db.insert(resultAttempts).values({
        id: staleAttemptId,
        projectId: fixture.projectId,
        taskId: fixture.taskId,
        resultId: result.resultId,
        cycle: 1,
        attemptNumber: 2,
        coordinatorAgentId: fixture.coordinator.id,
        commandId: `stale-validation-window:${staleAttemptId}`,
        summary: "Stale validation candidate",
        requestHash: "e".repeat(64),
        validationRequired: false,
      });

      // Validation never withholds Accept: accepting cancels a running round.
      const bothActions = async () => {
        expect(
          reviewActions((await loadPresentation(db, fixture.taskId)).availableActions),
        ).toEqual([
          { kind: "accept_deliverable", ownerKind: "result", ownerId: result.attemptId },
          { kind: "reject_deliverable", ownerKind: "result", ownerId: result.attemptId },
        ]);
      };
      await bothActions();

      await linkValidation(
        db,
        fixture,
        { resultId: result.resultId, attemptId: staleAttemptId },
        {
          state: "gate_open",
        },
      );
      await bothActions();
      await linkValidation(db, fixture, result, { state: "running" });
      await bothActions();
      await linkValidation(db, fixture, result, { state: "blocking_findings" });
      await bothActions();
      await linkValidation(db, fixture, result, { state: "gate_open" });

      await bothActions();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects wrong-cycle, settled, rejected, unrelated, and closed Result owners", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const wrongCycle = await scaffoldTask(db, { withWorker: false, taskNumber: 11 });
      await setAssessDeliverable(db, wrongCycle.taskId);
      await insertResultCandidate(db, wrongCycle, { cycle: 2 });

      const rejected = await scaffoldTask(db, { withWorker: false, taskNumber: 12 });
      await setAssessDeliverable(db, rejected.taskId);
      await insertResultCandidate(db, rejected, {
        currentAttemptState: "changes_requested",
        addNonCurrentSubmittedAttempt: true,
      });

      const settled = await scaffoldTask(db, { withWorker: false, taskNumber: 13 });
      await setAssessDeliverable(db, settled.taskId);
      await insertResultCandidate(db, settled, { resultState: "accepted" });

      const unrelated = await scaffoldTask(db, { withWorker: false, taskNumber: 14 });
      await setAssessDeliverable(db, unrelated.taskId);
      const other = await scaffoldTask(db, { withWorker: false, taskNumber: 15 });
      await setAssessDeliverable(db, other.taskId);
      await insertResultCandidate(db, other);

      const closed = await scaffoldTask(db, { withWorker: false, taskNumber: 16 });
      await setAssessDeliverable(db, closed.taskId);
      await insertResultCandidate(db, closed);
      await db
        .update(taskStates)
        .set({
          phase: "closed",
          outcome: "success",
          closureCause: "user",
          planGate: "none",
          assessMode: "none",
          finishedAt: new Date(),
        })
        .where(eq(taskStates.taskId, closed.taskId));

      for (const fixture of [wrongCycle, rejected, settled, unrelated, closed]) {
        const presentation = await loadPresentation(db, fixture.taskId);
        expect(reviewActions(presentation.availableActions), fixture.taskId).toEqual([]);
        expect(presentation.attention, fixture.taskId).not.toContain("deliverable_review");
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
