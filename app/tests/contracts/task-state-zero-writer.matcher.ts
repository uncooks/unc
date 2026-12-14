// The `typescript` 7 package has no compiler API. `@typescript/typescript6` is
// the TS 6 compiler API, published to run side by side with TS 7.
import ts from "@typescript/typescript6";

const SCHEMA_MODULE = "@/server/db/schema";
const CREATE_MODULE = "@/server/task-state/create";

export const LEGACY_TASK_STATUS_LITERALS = [
  "created",
  "planning",
  "running",
  "review",
  "completed",
  "cancelled",
  "failed",
] as const;

/**
 * Every retained reducer column. A9 consumes this matcher and MUST also enable
 * `unc/no-owner-write-outside-task-boundary` in `.oxlintrc.json`.
 */
export const COMPOSITE_TASK_STATE_STORAGE_FIELDS = [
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
] as const;

const compositeStorageFields = new Set<string>(COMPOSITE_TASK_STATE_STORAGE_FIELDS);
const compositeMutationFields = new Set<string>([
  ...COMPOSITE_TASK_STATE_STORAGE_FIELDS,
  "closure",
  "deliverableReviewOwner",
]);

const legacyLiterals = new Set<string>(LEGACY_TASK_STATUS_LITERALS);
const terminalLiterals = new Set(["completed", "cancelled", "failed"]);
const archivedLiterals = new Set(["completed", "cancelled"]);

export type TaskStateEvidenceKind = "writer" | "reader" | "shadow";
export type TaskStateEvidenceClass =
  | "task-table-mutation"
  | "composite-state-mutation"
  | "indirect-task-create"
  | "task-delete"
  | "task-entity-eviction"
  | "raw-sql-write"
  | "raw-composite-state-sql-write"
  | "unresolved-sql"
  | "task-field-read"
  | "raw-sql-read"
  | "task-status-alias"
  | "legacy-literal-set"
  | "lifecycle-deduction"
  | "slack-desired-state"
  | "dev-task-terminal-state"
  | "legacy-status-event";

export interface TaskStateEvidence {
  kind: TaskStateEvidenceKind;
  class: TaskStateEvidenceClass;
  file: string;
  line: number;
  column: number;
  symbol: string;
  field: string;
  detail: string;
  /** Stable registry key. Source positions are diagnostic only. */
  site: string;
}

export interface TaskStateClassification {
  writers: TaskStateEvidence[];
  readers: TaskStateEvidence[];
  shadows: TaskStateEvidence[];
}

type Ref =
  | { kind: "tasks" }
  | { kind: "task-states" }
  | { kind: "schema" }
  | { kind: "task-column"; field: string }
  | { kind: "task-state-column"; field: string }
  | { kind: "other-table" }
  | { kind: "other-column" };

const STATUS_ALIAS_IDENTIFIERS = new Set([
  "TaskStatus",
  "taskStatus",
  "taskStatusEnum",
  "taskStatusSchema",
  "taskStatusWireSchema",
  "mcpTaskStatusSchema",
  "isTerminalTaskStatus",
  "TERMINAL_TASK_STATUSES",
  "ARCHIVED_TASK_STATUSES",
  "finishedAtFor",
  "legacyStatusForCompositeState",
  "taskStatusTone",
  "taskStatusPresentation",
  "isArchivedSidebarTask",
  "bucketDashboardTasks",
  "taskCardSelect",
  "taskCardChanged",
  "taskMatchesListInput",
  "setTaskStatus",
]);
const DEDUCTION_FIELDS = new Set([
  "phase",
  "outcome",
  "planGate",
  "assessMode",
  "currentPlanId",
  "activePlanValidationRoundId",
  "activeResultValidationRoundId",
  "pendingUserQuestionIds",
  "attention",
  "activity",
  "mode",
]);
const DEDUCTION_ANCHORS = new Set([
  "phase",
  "outcome",
  "planGate",
  "assessMode",
  "activePlanValidationRoundId",
  "activeResultValidationRoundId",
  "pendingUserQuestionIds",
  "attention",
  "activity",
]);

function normalizePath(file: string): string {
  return file.replaceAll("\\", "/");
}

function scriptKind(file: string): ts.ScriptKind {
  return file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
}

function unwrapExpression(node: ts.Expression): ts.Expression {
  let current = node;
  for (;;) {
    if (ts.isParenthesizedExpression(current)) current = current.expression;
    else if (ts.isAsExpression(current)) current = current.expression;
    else if (ts.isSatisfiesExpression(current)) current = current.expression;
    else if (ts.isNonNullExpression(current)) current = current.expression;
    else if (ts.isAwaitExpression(current)) current = current.expression;
    else return current;
  }
}

function propertyName(node: ts.PropertyName | undefined): string | undefined {
  if (node === undefined) return undefined;
  if (ts.isIdentifier(node) || ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) {
    return node.text;
  }
  if (ts.isComputedPropertyName(node)) {
    const expression = unwrapExpression(node.expression);
    if (
      ts.isStringLiteralLike(expression) ||
      ts.isNoSubstitutionTemplateLiteral(expression) ||
      ts.isNumericLiteral(expression)
    ) {
      return expression.text;
    }
  }
  return undefined;
}

function literalText(node: ts.Expression): string | undefined {
  const value = unwrapExpression(node);
  return ts.isStringLiteralLike(value) ? value.text : undefined;
}

function importModule(statement: ts.ImportDeclaration): string | undefined {
  return ts.isStringLiteralLike(statement.moduleSpecifier)
    ? statement.moduleSpecifier.text
    : undefined;
}

function dynamicSchemaImport(node: ts.Expression): boolean {
  const expression = unwrapExpression(node);
  return (
    ts.isCallExpression(expression) &&
    expression.expression.kind === ts.SyntaxKind.ImportKeyword &&
    expression.arguments.length === 1 &&
    expression.arguments[0] !== undefined &&
    ts.isStringLiteralLike(expression.arguments[0]) &&
    expression.arguments[0].text === SCHEMA_MODULE
  );
}

function nearestSymbol(node: ts.Node, source: ts.SourceFile): string {
  let current: ts.Node = node;
  for (;;) {
    if (
      (ts.isFunctionDeclaration(current) || ts.isClassDeclaration(current)) &&
      current.name !== undefined
    ) {
      return current.name.text;
    }
    if (ts.isMethodDeclaration(current) || ts.isPropertyDeclaration(current)) {
      const name = propertyName(current.name);
      if (name !== undefined) return name;
    }
    if (
      ts.isVariableDeclaration(current) &&
      ts.isIdentifier(current.name) &&
      current.initializer !== undefined &&
      (ts.isArrowFunction(unwrapExpression(current.initializer)) ||
        ts.isFunctionExpression(unwrapExpression(current.initializer))) &&
      current.initializer.pos <= node.pos &&
      node.end <= current.initializer.end
    ) {
      return current.name.text;
    }
    if (ts.isPropertyAssignment(current)) {
      const name = propertyName(current.name);
      if (
        name !== undefined &&
        current.initializer.pos <= node.pos &&
        node.end <= current.initializer.end
      ) {
        return name;
      }
    }
    if (ts.isSourceFile(current)) break;
    current = current.parent;
  }
  return source.fileName;
}

function enclosingVariableName(node: ts.Node): string | undefined {
  let current: ts.Node = node;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isArrayLiteralExpression(current)
  ) {
    current = current.parent;
  }
  return ts.isVariableDeclaration(current) && ts.isIdentifier(current.name)
    ? current.name.text
    : undefined;
}

function calleeName(call: ts.CallExpression): string | undefined {
  const expression = unwrapExpression(call.expression);
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  return undefined;
}

function memberName(node: ts.Node): string | undefined {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node)) {
    return literalText(node.argumentExpression);
  }
  return undefined;
}

function memberBase(node: ts.Node): ts.Expression | undefined {
  if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))
    return node.expression;
  return undefined;
}

function isSqlTag(
  node: ts.Expression,
  sqlNames: ReadonlySet<string>,
  drizzleNamespaces: ReadonlySet<string>,
): boolean {
  const expression = unwrapExpression(node);
  return (
    (ts.isIdentifier(expression) && sqlNames.has(expression.text)) ||
    (ts.isPropertyAccessExpression(expression) &&
      expression.name.text === "sql" &&
      ts.isIdentifier(expression.expression) &&
      drizzleNamespaces.has(expression.expression.text))
  );
}

function rawSqlLiteral(node: ts.Expression): string | undefined {
  const expression = unwrapExpression(node);
  if (ts.isStringLiteralLike(expression) || ts.isNoSubstitutionTemplateLiteral(expression)) {
    return expression.text;
  }
  return undefined;
}

function sqlTokens(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\n\r]*/g, " ")
    .replace(/["`]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function sqlClassification(text: string): {
  mutation: boolean;
  read: boolean;
  target?: "tasks" | "task-states";
  fields: string[];
} {
  const normalized = sqlTokens(text);
  const qualified = (table: string) =>
    String.raw`(?:[a-z_][\w$]*\.)?${table}(?:\s+(?:as\s+)?[a-z_][\w$]*)?`;
  const compositeTable = qualified("task_states");
  const legacyTable = qualified("tasks");
  const compositeUpdate = new RegExp(String.raw`\bupdate\s+${compositeTable}\s+set\b`, "i").test(
    normalized,
  );
  const compositeInsert = new RegExp(String.raw`\binsert\s+into\s+${compositeTable}\b`, "i").test(
    normalized,
  );
  const compositeDelete = new RegExp(String.raw`\bdelete\s+from\s+${compositeTable}\b`, "i").test(
    normalized,
  );
  const legacyUpdate = new RegExp(String.raw`\bupdate\s+${legacyTable}\s+set\b`, "i").test(
    normalized,
  );
  const legacyInsert = new RegExp(String.raw`\binsert\s+into\s+${legacyTable}\b`, "i").test(
    normalized,
  );
  const legacyDelete = new RegExp(String.raw`\bdelete\s+from\s+${legacyTable}\b`, "i").test(
    normalized,
  );
  const target =
    compositeUpdate || compositeInsert || compositeDelete
      ? "task-states"
      : legacyUpdate || legacyInsert || legacyDelete
        ? "tasks"
        : undefined;
  const fields: string[] = [];
  if (target === "task-states") {
    for (const field of COMPOSITE_TASK_STATE_STORAGE_FIELDS) {
      const sqlName = field.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
      if (new RegExp(String.raw`\b(?:[a-z_][\w$]*\.)?${sqlName}\b`, "i").test(normalized)) {
        fields.push(field);
      }
    }
  } else {
    if (/\b(?:[a-z_][\w$]*\.)?(?:status|task_status|taskstatus)\b/i.test(normalized))
      fields.push("status");
    if (/\b(?:[a-z_][\w$]*\.)?(?:finished_at|finishedat)\b/i.test(normalized))
      fields.push("finishedAt");
  }
  const taskMention = new RegExp(String.raw`\b${legacyTable}\b`, "i").test(normalized);
  return {
    mutation:
      target !== undefined && (target === "task-states" || legacyDelete || fields.length > 0),
    read: target === undefined && taskMention && fields.length > 0,
    ...(target === undefined ? {} : { target }),
    fields: fields.length === 0 && target === "task-states" ? ["unknown"] : fields,
  };
}

export function classifyTaskStateSource(
  fileName: string,
  sourceText: string,
): TaskStateClassification {
  const file = normalizePath(fileName);
  const source = ts.createSourceFile(
    file,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    scriptKind(file),
  );
  const refs = new Map<string, Ref>();
  const createNames = new Set<string>(["createTaskWithLifecycle"]);
  const createNamespaces = new Set<string>();
  const aliasNames = new Set<string>(["alias"]);
  const sqlNames = new Set<string>(["sql"]);
  const drizzleNamespaces = new Set<string>();
  const safePatchNames = new Set<string>();
  const sqlVariables = new Map<string, ts.Expression>();

  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const moduleName = importModule(statement);
    const bindings = statement.importClause?.namedBindings;
    if (moduleName === SCHEMA_MODULE && bindings !== undefined) {
      if (ts.isNamespaceImport(bindings)) refs.set(bindings.name.text, { kind: "schema" });
      else {
        for (const item of bindings.elements) {
          const imported = item.propertyName?.text ?? item.name.text;
          if (imported === "tasks") refs.set(item.name.text, { kind: "tasks" });
          else if (imported === "taskStates") refs.set(item.name.text, { kind: "task-states" });
          else refs.set(item.name.text, { kind: "other-table" });
        }
      }
    }
    if (moduleName === CREATE_MODULE && bindings !== undefined && ts.isNamespaceImport(bindings)) {
      createNamespaces.add(bindings.name.text);
    }
    if (moduleName === "drizzle-orm" && bindings !== undefined && ts.isNamespaceImport(bindings)) {
      drizzleNamespaces.add(bindings.name.text);
    }
    if (bindings !== undefined && ts.isNamedImports(bindings)) {
      for (const item of bindings.elements) {
        const imported = item.propertyName?.text ?? item.name.text;
        if (moduleName === CREATE_MODULE && imported === "createTaskWithLifecycle") {
          createNames.add(item.name.text);
        }
        if (moduleName === "drizzle-orm" && imported === "alias") aliasNames.add(item.name.text);
        if (moduleName === "drizzle-orm" && imported === "sql") sqlNames.add(item.name.text);
      }
    }
  }

  const resolveRef = (raw: ts.Expression): Ref | undefined => {
    const node = unwrapExpression(raw);
    if (ts.isIdentifier(node)) return refs.get(node.text);
    if (dynamicSchemaImport(node)) return { kind: "schema" };
    const name = memberName(node);
    const base = memberBase(node);
    if (name !== undefined && base !== undefined) {
      const resolved = resolveRef(base);
      if (resolved?.kind === "schema" && name === "tasks") return { kind: "tasks" };
      if (resolved?.kind === "schema" && name === "taskStates") return { kind: "task-states" };
      if (resolved?.kind === "schema") return { kind: "other-table" };
      if (resolved?.kind === "tasks" && (name === "status" || name === "finishedAt")) {
        return { kind: "task-column", field: name };
      }
      if (resolved?.kind === "tasks") return { kind: "other-column" };
      if (resolved?.kind === "task-states" && compositeStorageFields.has(name)) {
        return { kind: "task-state-column", field: name };
      }
      if (resolved?.kind === "task-states") return { kind: "other-column" };
      if (resolved?.kind === "other-table") return { kind: "other-column" };
    }
    if (ts.isCallExpression(node) && aliasNames.has(calleeName(node) ?? "") && node.arguments[0]) {
      return resolveRef(node.arguments[0]);
    }
    return undefined;
  };

  const explicitPatchKeys = (type: ts.TypeNode | undefined): string[] | undefined => {
    if (type === undefined) return undefined;
    let candidate = type;
    if (
      ts.isTypeReferenceNode(candidate) &&
      ts.isIdentifier(candidate.typeName) &&
      candidate.typeName.text === "Partial" &&
      candidate.typeArguments?.length === 1 &&
      candidate.typeArguments[0] !== undefined
    )
      candidate = candidate.typeArguments[0];
    if (!ts.isTypeLiteralNode(candidate)) return undefined;
    if (candidate.members.length === 0) return undefined;
    const keys: string[] = [];
    for (const member of candidate.members) {
      if (!("name" in member)) return undefined;
      const name = propertyName(member.name);
      if (name === undefined) return undefined;
      keys.push(name);
    }
    return keys;
  };

  const isCreateRef = (raw: ts.Expression): boolean => {
    const node = unwrapExpression(raw);
    if (ts.isIdentifier(node)) return createNames.has(node.text);
    if (memberName(node) !== "createTaskWithLifecycle") return false;
    const base = memberBase(node);
    if (base === undefined) return false;
    const expression = unwrapExpression(base);
    return (
      (ts.isIdentifier(expression) && createNamespaces.has(expression.text)) ||
      (ts.isCallExpression(expression) &&
        expression.expression.kind === ts.SyntaxKind.ImportKeyword &&
        expression.arguments[0] !== undefined &&
        ts.isStringLiteralLike(expression.arguments[0]) &&
        expression.arguments[0].text === CREATE_MODULE)
    );
  };

  // A small, deliberately bounded alias graph. Repeated passes cover chains.
  for (let pass = 0; pass < 8; pass += 1) {
    const aliasesBefore = JSON.stringify([
      [...refs.entries()],
      [...createNames],
      [...aliasNames],
      [...sqlNames],
      [...sqlVariables.keys()],
    ]);
    const visitAliases = (node: ts.Node): void => {
      if (ts.isVariableDeclaration(node) && node.initializer !== undefined) {
        if (ts.isIdentifier(node.name)) {
          const keys = explicitPatchKeys(node.type);
          if (
            keys !== undefined &&
            !keys.some((key) => key === "status" || key === "taskStatus" || key === "finishedAt")
          )
            safePatchNames.add(node.name.text);
          const initForSql = unwrapExpression(node.initializer);
          if (
            ts.isTaggedTemplateExpression(initForSql) ||
            ts.isStringLiteralLike(initForSql) ||
            ts.isNoSubstitutionTemplateLiteral(initForSql) ||
            (ts.isCallExpression(initForSql) && calleeName(initForSql) === "raw")
          )
            sqlVariables.set(node.name.text, node.initializer);
          else if (ts.isIdentifier(initForSql) && sqlVariables.has(initForSql.text)) {
            sqlVariables.set(node.name.text, node.initializer);
          }
          const resolved = resolveRef(node.initializer);
          if (
            resolved !== undefined &&
            JSON.stringify(refs.get(node.name.text)) !== JSON.stringify(resolved)
          ) {
            refs.set(node.name.text, resolved);
          }
          const init = unwrapExpression(node.initializer);
          if (isCreateRef(init) && !createNames.has(node.name.text)) {
            createNames.add(node.name.text);
          }
          if (isSqlTag(init, sqlNames, drizzleNamespaces) && !sqlNames.has(node.name.text)) {
            sqlNames.add(node.name.text);
          }
          if (
            ((ts.isIdentifier(init) && aliasNames.has(init.text)) ||
              (ts.isPropertyAccessExpression(init) &&
                init.name.text === "alias" &&
                ts.isIdentifier(init.expression) &&
                drizzleNamespaces.has(init.expression.text))) &&
            !aliasNames.has(node.name.text)
          ) {
            aliasNames.add(node.name.text);
          }
        } else if (ts.isObjectBindingPattern(node.name)) {
          const resolved = resolveRef(node.initializer);
          if (resolved?.kind === "schema") {
            for (const element of node.name.elements) {
              const imported =
                propertyName(element.propertyName) ??
                (ts.isIdentifier(element.name) ? element.name.text : undefined);
              if (imported === "tasks" && ts.isIdentifier(element.name)) {
                refs.set(element.name.text, { kind: "tasks" });
              }
              if (imported === "taskStates" && ts.isIdentifier(element.name)) {
                refs.set(element.name.text, { kind: "task-states" });
              }
            }
          }
        }
      }
      ts.forEachChild(node, visitAliases);
    };
    visitAliases(source);
    const aliasesAfter = JSON.stringify([
      [...refs.entries()],
      [...createNames],
      [...aliasNames],
      [...sqlNames],
      [...sqlVariables.keys()],
    ]);
    if (aliasesAfter === aliasesBefore) break;
  }

  const evidence: TaskStateEvidence[] = [];
  const ordinals = new Map<string, number>();
  const add = (
    kind: TaskStateEvidenceKind,
    klass: TaskStateEvidenceClass,
    node: ts.Node,
    field: string,
    detail: string,
  ): void => {
    const symbol = nearestSymbol(node, source);
    const base = `${file}::${symbol}::${klass}::${field}`;
    const ordinal = kind === "writer" ? (ordinals.get(base) ?? 0) + 1 : undefined;
    if (ordinal !== undefined) ordinals.set(base, ordinal);
    const site = ordinal === undefined ? base : `${base}#${String(ordinal)}`;
    if (evidence.some((item) => item.site === site)) return;
    const start = source.getLineAndCharacterOfPosition(node.getStart(source));
    evidence.push({
      kind,
      class: klass,
      file,
      line: start.line + 1,
      column: start.character + 1,
      symbol,
      field,
      detail,
      site,
    });
  };

  const fieldsInObject = (
    raw: ts.Expression,
    target: "tasks" | "task-states" = "tasks",
  ): { fields: Set<string>; unresolved: boolean } => {
    const node = unwrapExpression(raw);
    const fields = new Set<string>();
    if (ts.isIdentifier(node) && safePatchNames.has(node.text))
      return { fields, unresolved: false };
    if (ts.isConditionalExpression(node)) {
      const yes = fieldsInObject(node.whenTrue, target);
      const no = fieldsInObject(node.whenFalse, target);
      yes.fields.forEach((field) => fields.add(field));
      no.fields.forEach((field) => fields.add(field));
      return { fields, unresolved: yes.unresolved || no.unresolved };
    }
    if (ts.isArrayLiteralExpression(node)) {
      let unresolved = node.elements.length === 0;
      for (const element of node.elements) {
        const nested = fieldsInObject(
          ts.isSpreadElement(element) ? element.expression : element,
          target,
        );
        nested.fields.forEach((field) => fields.add(field));
        unresolved ||= nested.unresolved;
      }
      return { fields, unresolved };
    }
    if (!ts.isObjectLiteralExpression(node)) return { fields, unresolved: true };
    let unresolved = false;
    for (const property of node.properties) {
      if (ts.isSpreadAssignment(property)) {
        const expression = unwrapExpression(property.expression);
        if (ts.isCallExpression(expression) && calleeName(expression) === "finishedAtFor") {
          fields.add("finishedAt");
        } else if (ts.isObjectLiteralExpression(expression)) {
          const nested = fieldsInObject(expression, target);
          nested.fields.forEach((field) => fields.add(field));
          unresolved ||= nested.unresolved;
        } else if (ts.isConditionalExpression(expression)) {
          const yes = fieldsInObject(expression.whenTrue, target);
          const no = fieldsInObject(expression.whenFalse, target);
          yes.fields.forEach((field) => fields.add(field));
          no.fields.forEach((field) => fields.add(field));
          unresolved ||= yes.unresolved || no.unresolved;
        } else {
          unresolved = true;
        }
      } else {
        const name = propertyName(property.name);
        if (ts.isComputedPropertyName(property.name) && name === undefined) unresolved = true;
        if (target === "tasks") {
          if (name === "status" || name === "taskStatus") fields.add("status");
          if (name === "finishedAt" || name === "finished_at") fields.add("finishedAt");
        } else if (name !== undefined && compositeMutationFields.has(name)) {
          fields.add(name);
        }
      }
    }
    return { fields, unresolved };
  };

  const sqlText = (
    node: ts.Expression,
    seen: ReadonlySet<string> = new Set(),
  ): { text?: string; unresolved: boolean } => {
    const expression = unwrapExpression(node);
    if (ts.isIdentifier(expression) && !seen.has(expression.text)) {
      const stored = sqlVariables.get(expression.text);
      if (stored !== undefined) return sqlText(stored, new Set([...seen, expression.text]));
    }
    const literal = rawSqlLiteral(expression);
    if (literal !== undefined) return { text: literal, unresolved: false };
    if (
      ts.isTaggedTemplateExpression(expression) &&
      isSqlTag(expression.tag, sqlNames, drizzleNamespaces)
    ) {
      if (ts.isNoSubstitutionTemplateLiteral(expression.template)) {
        return { text: expression.template.text, unresolved: false };
      }
      let text = expression.template.head.text;
      let unresolved = false;
      for (const span of expression.template.templateSpans) {
        const ref = resolveRef(span.expression);
        if (ref?.kind === "tasks") text += " tasks ";
        else if (ref?.kind === "task-states") text += " task_states ";
        else if (ref?.kind === "task-column")
          text += ` tasks.${ref.field === "finishedAt" ? "finished_at" : ref.field} `;
        else if (ref?.kind === "task-state-column") {
          const sqlName = ref.field.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
          text += ` task_states.${sqlName} `;
        } else if (ref?.kind === "other-table") text += " other_table ";
        else if (ref?.kind === "other-column") text += " other_table.column ";
        else {
          const before = text;
          text += " ? ";
          // Value interpolation is safe. An unresolved interpolation in a SQL
          // identifier/verb position is handled by the normalized shape below.
          if (
            before.trim() === "" ||
            /\b(?:update|insert\s+into|delete\s+from|from|join|set)\s*$/i.test(before) ||
            /^\s*=/.test(span.literal.text) ||
            (/\binsert\s+into\s+(?:[a-z_][\w$]*\.)?task_states\s*\([^)]*$/i.test(before) &&
              !/\bvalues\s*\([^)]*$/i.test(before))
          )
            unresolved = true;
        }
        text += span.literal.text;
      }
      return { text, unresolved };
    }
    if (
      ts.isCallExpression(expression) &&
      ts.isPropertyAccessExpression(expression.expression) &&
      isSqlTag(expression.expression.expression, sqlNames, drizzleNamespaces) &&
      expression.expression.name.text === "raw"
    ) {
      return expression.arguments[0] === undefined
        ? { unresolved: true }
        : sqlText(expression.arguments[0], seen);
    }
    return { unresolved: true };
  };

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const name = calleeName(node);

      // Drizzle mutation of either compatibility tasks or authoritative taskStates.
      if ((name === "set" || name === "values") && ts.isPropertyAccessExpression(node.expression)) {
        const receiver = unwrapExpression(node.expression.expression);
        if (ts.isCallExpression(receiver)) {
          const operation = calleeName(receiver);
          const table = receiver.arguments[0] && resolveRef(receiver.arguments[0]);
          if (
            (table?.kind === "tasks" || table?.kind === "task-states") &&
            ((operation === "update" && name === "set") ||
              (operation === "insert" && name === "values"))
          ) {
            const payload = node.arguments[0]
              ? fieldsInObject(node.arguments[0], table.kind)
              : { fields: new Set<string>(), unresolved: true };
            if (payload.unresolved) payload.fields.add("dynamic");
            if (table.kind === "task-states" && payload.fields.size === 0) {
              payload.fields.add("unknown");
            }
            if (payload.fields.size > 0) {
              add(
                "writer",
                table.kind === "tasks" ? "task-table-mutation" : "composite-state-mutation",
                node,
                [...payload.fields].sort().join(","),
                `${operation}(${table.kind === "tasks" ? "tasks" : "taskStates"}).${name}(...)`,
              );
            }
          }
        }
      }

      if (name === "delete" && node.arguments[0] !== undefined) {
        const table = resolveRef(node.arguments[0]);
        if (table?.kind === "tasks" || table?.kind === "task-states") {
          add(
            "writer",
            "task-delete",
            node,
            table.kind === "tasks" ? "task" : "taskState",
            `delete(${table.kind === "tasks" ? "tasks" : "taskStates"})`,
          );
        }
      }

      if (name === "evict") {
        add("writer", "task-entity-eviction", node, "taskId", "task entity store eviction");
      }

      if (name !== undefined && createNames.has(name)) {
        const payload = node.arguments[1] && unwrapExpression(node.arguments[1]);
        let fields = new Set<string>(["dynamic"]);
        if (payload && ts.isObjectLiteralExpression(payload)) {
          const taskProperty = payload.properties.find(
            (property): property is ts.PropertyAssignment =>
              ts.isPropertyAssignment(property) && propertyName(property.name) === "task",
          );
          if (taskProperty) {
            const taskPayload = fieldsInObject(taskProperty.initializer);
            fields = taskPayload.fields;
            if (taskPayload.unresolved) fields.add("dynamic");
          } else if (
            payload.properties.some(
              (property) =>
                ts.isShorthandPropertyAssignment(property) && property.name.text === "task",
            )
          )
            fields = new Set(["dynamic"]);
        }
        if (fields.size === 0) fields.add("dynamic");
        add(
          "writer",
          "indirect-task-create",
          node,
          [...fields].sort().join(","),
          `${name}(...) writes a tasks row`,
        );
      }

      if (
        (name === "execute" || name === "query") &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.arguments[0] !== undefined
      ) {
        // tRPC's .query(callback) is not a database statement.
        const first = unwrapExpression(node.arguments[0]);
        if (!ts.isArrowFunction(first) && !ts.isFunctionExpression(first)) {
          const statement = sqlText(first);
          if (statement.text !== undefined) {
            const classified = sqlClassification(statement.text);
            if (classified.mutation) {
              if (statement.unresolved && !classified.fields.includes("unknown")) {
                classified.fields.push("unknown");
              }
              add(
                "writer",
                classified.target === "task-states"
                  ? "raw-composite-state-sql-write"
                  : "raw-sql-write",
                node,
                classified.fields.sort().join(","),
                sqlTokens(statement.text),
              );
            } else if (classified.read) {
              add(
                "reader",
                "raw-sql-read",
                node,
                classified.fields.sort().join(","),
                sqlTokens(statement.text),
              );
            } else if (statement.unresolved) {
              add(
                "writer",
                "unresolved-sql",
                node,
                "unknown",
                "mutation-capable SQL could not be resolved",
              );
            }
          } else if (statement.unresolved) {
            add(
              "writer",
              "unresolved-sql",
              node,
              "unknown",
              "mutation-capable SQL could not be resolved",
            );
          }
        }
      }

      if (
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "raw" &&
        isSqlTag(node.expression.expression, sqlNames, drizzleNamespaces) &&
        !(
          ts.isCallExpression(node.parent) &&
          node.parent.arguments.some((argument) => argument === node) &&
          (calleeName(node.parent) === "execute" || calleeName(node.parent) === "query")
        )
      ) {
        const statement = node.arguments[0] && sqlText(node);
        if (statement?.unresolved) {
          add(
            "writer",
            "unresolved-sql",
            node,
            "unknown",
            "sql.raw(...) argument is not a literal",
          );
        } else if (statement?.text !== undefined) {
          const classified = sqlClassification(statement.text);
          if (classified.mutation) {
            if (statement.unresolved && !classified.fields.includes("unknown")) {
              classified.fields.push("unknown");
            }
            add(
              "writer",
              classified.target === "task-states"
                ? "raw-composite-state-sql-write"
                : "raw-sql-write",
              node,
              classified.fields.sort().join(","),
              sqlTokens(statement.text),
            );
          }
        }
      }
    }

    const resolved = ts.isExpression(node) ? resolveRef(node) : undefined;
    if (resolved?.kind === "task-column") {
      const parent = node.parent;
      const isMutationTableArgument =
        ts.isCallExpression(parent) &&
        parent.arguments[0] === node &&
        (calleeName(parent) === "update" || calleeName(parent) === "insert");
      if (!isMutationTableArgument) {
        add("reader", "task-field-read", node, resolved.field, node.getText(source));
      }
    }

    if (ts.isIdentifier(node) && STATUS_ALIAS_IDENTIFIERS.has(node.text)) {
      add("shadow", "task-status-alias", node, node.text, `legacy alias ${node.text}`);
    }
    if (
      (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
      memberName(node) === "taskStatus"
    ) {
      add("shadow", "task-status-alias", node, "taskStatus", node.getText(source));
    }

    if (ts.isArrayLiteralExpression(node)) {
      const values = node.elements
        .map((element) => literalText(element))
        .filter((value): value is string => value !== undefined && legacyLiterals.has(value));
      const present = new Set(values);
      const full = LEGACY_TASK_STATUS_LITERALS.every((value) => present.has(value));
      const terminal = [...terminalLiterals].every((value) => present.has(value));
      const archived = [...archivedLiterals].every((value) => present.has(value));
      const declaration = enclosingVariableName(node);
      if (declaration === "slackTaskNotificationStateEnum") {
        add(
          "shadow",
          "slack-desired-state",
          node,
          "desiredState",
          `[${node.elements
            .map((element) => literalText(element))
            .filter(Boolean)
            .join(",")}]`,
        );
      } else if (full || terminal || archived) {
        add(
          "shadow",
          "legacy-literal-set",
          node,
          full ? "full" : terminal ? "terminal" : "archived",
          `[${values.join(",")}]`,
        );
      }
    }

    if (ts.isIdentifier(node) && DEDUCTION_FIELDS.has(node.text)) {
      const parent = node.parent;
      if (
        (ts.isPropertyAssignment(parent) || ts.isShorthandPropertyAssignment(parent)) &&
        propertyName(parent.name) === node.text
      ) {
        const object = parent.parent;
        const keys = ts.isObjectLiteralExpression(object)
          ? object.properties
              .map((property) => propertyName(property.name))
              .filter((name): name is string => name !== undefined)
          : [];
        if (file.includes("/task-state/") || keys.some((key) => DEDUCTION_ANCHORS.has(key))) {
          add(
            "shadow",
            "lifecycle-deduction",
            parent,
            node.text,
            `composite deduction ${node.text}`,
          );
        }
      }
    }

    if (
      file === "src/server/db/schema.ts" &&
      ts.isIdentifier(node) &&
      node.text === "terminalStatus" &&
      (ts.isPropertyAssignment(node.parent) || ts.isPropertySignature(node.parent)) &&
      propertyName(node.parent.name) === "terminalStatus"
    ) {
      add(
        "shadow",
        "dev-task-terminal-state",
        node,
        "terminalStatus",
        "durable dev-task terminal projection",
      );
    }

    if (
      ts.isStringLiteralLike(node) &&
      (node.text === "UserCreateTask" || node.text === "UserUpdateTaskStatus")
    ) {
      add("shadow", "legacy-status-event", node, node.text, `legacy event ${node.text}`);
    }

    ts.forEachChild(node, visit);
  };
  visit(source);

  const unique = [...new Map(evidence.map((item) => [item.site, item])).values()];
  return {
    writers: unique.filter((item) => item.kind === "writer"),
    readers: unique.filter((item) => item.kind === "reader"),
    shadows: unique.filter((item) => item.kind === "shadow"),
  };
}
