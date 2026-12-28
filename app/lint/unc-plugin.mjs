/**
 * Project-local oxlint rules.
 *
 * @see https://oxc.rs/docs/guide/usage/linter/writing-js-plugins
 */

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const INTERNAL_REF_SCHEMES = new Set([
  "unc",
  "memory",
  "agent",
  "upload",
  "user",
  "task",
  "todo",
  "document",
  "artifact",
  "evidence",
]);

const URL_BRACKETS = new Map([
  ["(", ")"],
  ["[", "]"],
  ["{", "}"],
]);
const URL_CLOSING_BRACKETS = new Set(URL_BRACKETS.values());

function endOfCommentUrl(text, schemeStart, start) {
  const opener = text[schemeStart - 1];
  if (opener === "<") {
    // Inside angle delimiters, an apostrophe in the URL is not a closer.
    const angleTail = /[^\s<>]*>/y;
    angleTail.lastIndex = start;
    if (angleTail.test(text)) return angleTail.lastIndex;
  }

  const punctuation = /[\s<>"'`()\[\]{}]/g;
  const outerBracket = URL_BRACKETS.get(opener);
  const closing = [];
  punctuation.lastIndex = start;
  let match;
  while ((match = punctuation.exec(text)) !== null) {
    const character = match[0];
    // An apostrophe is valid URL content unless it closes a single-quoted URL.
    if (character === "'" && opener !== "'") continue;
    // Paired brackets can belong to the URL itself, e.g. an IPv6 host.
    const bracket = URL_BRACKETS.get(character);
    if (bracket !== undefined) closing.push(bracket);
    else if (character === closing.at(-1)) closing.pop();
    // An unmatched closing bracket ends markup only if it matches the wrapper.
    else if (character === outerBracket || !URL_CLOSING_BRACKETS.has(character)) return match.index;
  }
  return text.length;
}

const noInternalRefsInComments = {
  meta: {
    docs: { description: "Keep code comments readable without internal entity references" },
  },
  create(context) {
    return {
      Program() {
        const source = context.sourceCode;
        const scheme = /(?<![A-Za-z0-9+.-])([A-Za-z][A-Za-z0-9+.-]*):\/\//g;
        for (const { value, range } of source.getAllComments()) {
          let match;
          while ((match = scheme.exec(value)) !== null) {
            if (!INTERNAL_REF_SCHEMES.has(match[1].toLowerCase())) {
              // A URL's path, query and fragment aren't standalone refs.
              scheme.lastIndex = endOfCommentUrl(value, match.index, scheme.lastIndex);
              continue;
            }

            const start = range[0] + 2 + match.index;
            context.report({
              loc: {
                start: source.getLocFromIndex(start),
                end: source.getLocFromIndex(start + match[0].length),
              },
              message: `Replace this internal entity reference (${match[0]}) with a standalone explanation or a code reference.`,
            });
          }
        }
      },
    };
  },
};

/** DDL that changes the schema and outlives the statement that ran it. */
const CREATING_DDL = [
  { re: /\balter\s+table\s+\S+\s+add\s+constraint\s+"?([a-z0-9_]+)"?/gi, kind: "constraint" },
  { re: /\bcreate\s+(?:or\s+replace\s+)?function\s+"?([a-z0-9_]+)"?/gi, kind: "function" },
  { re: /\bcreate\s+(?:constraint\s+)?trigger\s+"?([a-z0-9_]+)"?/gi, kind: "trigger" },
  {
    re: /\bcreate\s+(?:unique\s+)?index\s+(?:concurrently\s+)?(?:if\s+not\s+exists\s+)?"?([a-z0-9_]+)"?/gi,
    kind: "index",
  },
  {
    re: /\balter\s+table\s+\S+\s+(?:add|drop)\s+column\s+(?:if\s+(?:not\s+)?exists\s+)?"?([a-z0-9_]+)"?/gi,
    kind: "column",
  },
  { re: /\bcreate\s+table\s+(?:if\s+not\s+exists\s+)?"?([a-z0-9_]+)"?/gi, kind: "table" },
  { re: /\bdrop\s+table\s+(?:if\s+exists\s+)?"?([a-z0-9_]+)"?/gi, kind: "table" },
];

/** The matching undo for each kind, as it would appear anywhere in the file. */
function cleanupPattern(kind, name) {
  const n = `"?${name}"?`;
  switch (kind) {
    case "constraint":
      return new RegExp(`drop\\s+constraint\\s+(?:if\\s+exists\\s+)?${n}`, "i");
    case "function":
      return new RegExp(`drop\\s+function\\s+(?:if\\s+exists\\s+)?${n}`, "i");
    case "trigger":
      return new RegExp(`drop\\s+trigger\\s+(?:if\\s+exists\\s+)?${n}`, "i");
    case "index":
      return new RegExp(`drop\\s+index\\s+(?:if\\s+exists\\s+)?${n}`, "i");
    case "column":
      return new RegExp(`drop\\s+column\\s+(?:if\\s+exists\\s+)?${n}`, "i");
    case "table":
      return new RegExp(`drop\\s+table\\s+(?:if\\s+exists\\s+)?${n}`, "i");
    default:
      // A dropped table cannot be restored by any statement in the same file,
      // so nothing counts as cleanup — only `fresh: true` does.
      return null;
  }
}

const noUnrestoredTestDdl = {
  meta: {
    docs: {
      description:
        "Test DDL must be undone, or the spec must take a dedicated database, " +
        "because tests/helpers/db.ts shares one PGlite across the tests in a file",
    },
  },
  create(context) {
    const filename = context.filename ?? context.sourceCode.getFilename?.() ?? "";
    if (!/[\\/]tests[\\/].*\.test\.ts$/.test(filename)) return {};
    // The real-Postgres lane builds a throwaway database per spec, so DDL there
    // is already isolated.
    if (filename.endsWith(".postgres.test.ts")) return {};

    const text = context.sourceCode.text;
    // `createTestDatabase({ fresh: true })` is the explicit opt-out.
    if (/createTestDatabase\(\s*\{[^}]*\bfresh\s*:\s*true/.test(text)) return {};

    /** Report once per offending object, not once per matching literal. */
    const seen = new Set();

    const check = (node, raw) => {
      for (const { re, kind } of CREATING_DDL) {
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(raw)) !== null) {
          // `IF NOT EXISTS` is the idempotent-guard idiom: the author expects
          // the object to be there already, and where it is, the statement is a
          // no-op that creates no drift. Where it is not, the schema
          // fingerprint in tests/helpers/db.ts still catches it at runtime.
          if (/\bif\s+not\s+exists\b/i.test(m[0])) continue;
          const name = m[1];
          const key = `${kind}:${name}`;
          if (seen.has(key)) continue;
          const undo = cleanupPattern(kind, name);
          if (undo && undo.test(text)) continue;
          seen.add(key);
          context.report({
            node,
            message:
              `This test creates ${kind} "${name}" and never drops it. ` +
              "tests/helpers/db.ts reuses one PGlite for every test in a file and " +
              "resets it with DELETE, which cannot undo DDL — the next test inherits " +
              "the change (it is caught by the schema fingerprint, at the cost of a " +
              "full rebuild). Drop it in a finally block, or take a dedicated " +
              "database with createTestDatabase({ fresh: true }).",
          });
        }
      }
    };

    return {
      TemplateLiteral(node) {
        check(node, node.quasis.map((q) => q.value.cooked ?? q.value.raw).join(" "));
      },
      Literal(node) {
        if (typeof node.value === "string") check(node, node.value);
      },
    };
  },
};

/**
 * Types whose values pin every query to ONE connection: a drizzle transaction
 * handle, or a raw node-postgres client. The per-file alias walk below resolves
 * local aliases (`type DirectoryDb = AppDb | Tx`), but an imported name has no
 * declaration to read, so cross-file names are listed here. Anything ending in
 * `Tx` is treated as a transaction handle by convention.
 */
const SINGLE_CONNECTION_TYPES = new Set(["Client", "PoolClient", "TaskStateCutoverSqlClient"]);
const COMBINATORS = new Set(["all", "allSettled", "race", "any"]);

const isSingleConnectionName = (name) => name.endsWith("Tx") || SINGLE_CONNECTION_TYPES.has(name);

const isFunctionNode = (node) =>
  node.type === "FunctionDeclaration" ||
  node.type === "FunctionExpression" ||
  node.type === "ArrowFunctionExpression";

/**
 * ESTree child keys per node type, bound from `context.sourceCode.visitorKeys`
 * when a rule is created (see the export below). Oxlint materialises AST
 * properties lazily, so reading only the child keys avoids deserialising
 * `parent`, `loc`, `range` and every scalar on each node a rule walks.
 */
let visitorKeys = null;

/** Keys to read when the bound visitor keys do not list a node type. */
const fallbackKeys = (node) =>
  Object.keys(node).filter((key) => key !== "parent" && key !== "loc" && key !== "range");

/** Every child node, in visitor-key order. */
function children(node) {
  const out = [];
  for (const key of visitorKeys?.[node.type] ?? fallbackKeys(node)) {
    const value = node[key];
    if (!value || typeof value !== "object") continue;
    if (Array.isArray(value)) {
      for (const item of value)
        if (item && typeof item === "object" && typeof item.type === "string") out.push(item);
    } else if (typeof value.type === "string") out.push(value);
  }
  return out;
}

function walk(node, visit) {
  if (visit(node) === false) return;
  for (const child of children(node)) walk(child, visit);
}

// `Parameters<Parameters<AppDb["transaction"]>[0]>[0]`
const isTransactionIndexedAccess = (node) =>
  node.type === "TSIndexedAccessType" &&
  node.indexType?.type === "TSLiteralType" &&
  node.indexType.literal?.value === "transaction";

/** Alias names that resolve to a transaction handle or a single-connection client. */
function collectSingleConnectionTypes(program) {
  const aliases = new Map();
  walk(program, (node) => {
    if (node.type !== "TSTypeAliasDeclaration" || node.id?.type !== "Identifier") return;
    const refs = new Set();
    let transactionParam = false;
    walk(node.typeAnnotation, (type) => {
      if (type.type === "TSTypeReference" && type.typeName?.type === "Identifier") {
        refs.add(type.typeName.name);
      }
      if (isTransactionIndexedAccess(type)) transactionParam = true;
    });
    aliases.set(node.id.name, { refs, transactionParam });
  });

  const names = new Set();
  for (const [name, info] of aliases) {
    if (info.transactionParam || isSingleConnectionName(name)) names.add(name);
  }
  for (let pass = 0; pass < aliases.size + 1; pass += 1) {
    let grew = false;
    for (const [name, info] of aliases) {
      if (names.has(name)) continue;
      for (const ref of info.refs) {
        if (names.has(ref) || isSingleConnectionName(ref)) {
          names.add(name);
          grew = true;
          break;
        }
      }
    }
    if (!grew) break;
  }
  return names;
}

function annotationIsSingleConnection(annotation, names) {
  let hit = false;
  walk(annotation, (type) => {
    if (type.type === "TSTypeReference" && type.typeName?.type === "Identifier") {
      const { name } = type.typeName;
      if (names.has(name) || isSingleConnectionName(name)) hit = true;
    }
  });
  return hit;
}

const defaultedBinding = (pattern) =>
  pattern?.type === "AssignmentPattern" ? pattern.left : pattern;

/** Handles a function pins to one connection: annotated params, plus a `.transaction` callback's first param. */
function functionHandles(fn, names, transactionCallbacks) {
  const handles = new Set();
  for (const raw of fn.params ?? []) {
    const param = defaultedBinding(raw);
    if (param.type !== "Identifier" || !param.typeAnnotation) continue;
    if (annotationIsSingleConnection(param.typeAnnotation, names)) handles.add(param.name);
  }
  const callbackParam = transactionCallbacks.get(fn);
  if (callbackParam) handles.add(callbackParam);
  return handles;
}

/** In `db.transaction(async (tx) => …)`, the callback's first param is the pinned handle. */
function collectTransactionCallbacks(program) {
  const found = new Map();
  walk(program, (node) => {
    if (
      node.type !== "CallExpression" ||
      memberPropertyName(unwrapAstExpression(node.callee)) !== "transaction"
    )
      return;
    const callback = unwrapAstExpression(node.arguments?.[0]);
    if (!callback || !isFunctionNode(callback)) return;
    const param = defaultedBinding(callback.params?.[0]);
    if (param?.type === "Identifier") found.set(callback, param.name);
  });
  return found;
}

/**
 * Names declared in this function body, WITHOUT descending into nested
 * functions. A local holding an unawaited query builder (drizzle builders are
 * lazy, so the query fires when the combinator subscribes), or a local helper
 * closing over the handle, both reach the connection without naming it in the
 * combinator's argument.
 */
function collectLocals(fn) {
  const locals = new Map();
  const body = fn.body;
  if (!body) return locals;
  const descend = (node) => {
    if (node !== body && isFunctionNode(node)) {
      if (node.type === "FunctionDeclaration" && node.id?.type === "Identifier") {
        locals.set(node.id.name, node);
      }
      return;
    }
    if (node.type === "VariableDeclarator" && node.id?.type === "Identifier" && node.init) {
      locals.set(node.id.name, node.init);
    }
    for (const child of children(node)) descend(child);
  };
  descend(body);
  return locals;
}

const lookup = (scope, name, key) => {
  for (let s = scope; s; s = s.parent) {
    const hit = key === "handles" ? s.handles.has(name) : s.locals.get(name);
    if (hit) return hit;
  }
  return undefined;
};

/** Identifiers this subtree READS: a property name or a declaration id is not a read. */
function readIdentifiers(node, found = new Set()) {
  if (node.type === "Identifier") {
    found.add(node.name);
    return found;
  }
  if (node.type === "MemberExpression") {
    readIdentifiers(node.object, found);
    if (node.computed) readIdentifiers(node.property, found);
    return found;
  }
  if (node.type === "Property") {
    if (node.computed) readIdentifiers(node.key, found);
    if (node.value) readIdentifiers(node.value, found);
    return found;
  }
  for (const child of children(node)) readIdentifiers(child, found);
  return found;
}

/** Does this expression reach a pinned connection, directly or through one local hop? */
function reachesHandle(node, scope, depth = 0) {
  if (depth > 3) return false;
  for (const name of readIdentifiers(node)) {
    if (lookup(scope, name, "handles")) return true;
    const local = lookup(scope, name, "locals");
    if (local && reachesHandle(local, scope, depth + 1)) return true;
  }
  return false;
}

function hasMapFanOut(node) {
  let mapped = false;
  walk(node, (child) => {
    if (
      child.type === "CallExpression" &&
      child.callee?.type === "MemberExpression" &&
      !child.callee.computed &&
      child.callee.property?.name === "map"
    ) {
      mapped = true;
    }
  });
  return mapped;
}

const noSingleConnectionQueryConcurrency = {
  meta: {
    docs: {
      description:
        "Queries scheduled together on one drizzle transaction handle or one pg Client " +
        "multiplex a single connection: pg queues them, warns since 8.16 and removes the " +
        "behaviour in pg@9. Await them in sequence.",
    },
  },
  create(context) {
    return {
      Program(program) {
        const names = collectSingleConnectionTypes(program);
        const transactionCallbacks = collectTransactionCallbacks(program);

        const check = (node, scope) => {
          if (
            node.type !== "CallExpression" ||
            node.callee?.type !== "MemberExpression" ||
            node.callee.computed ||
            node.callee.object?.type !== "Identifier" ||
            node.callee.object.name !== "Promise" ||
            !COMBINATORS.has(node.callee.property?.name)
          ) {
            return;
          }
          const argument = node.arguments?.[0];
          if (!argument) return;
          const elements =
            argument.type === "ArrayExpression"
              ? argument.elements.filter((element) => element !== null)
              : [argument];
          let pinned = 0;
          for (const element of elements) {
            if (!reachesHandle(element, scope)) continue;
            pinned += hasMapFanOut(element) ? 2 : 1;
          }
          if (pinned < 2) return;
          context.report({
            node,
            message:
              `Promise.${node.callee.property.name} schedules ${String(pinned)} operations on a ` +
              "handle pinned to ONE connection (a drizzle transaction, or a pg Client). " +
              "node-postgres does not pipeline: it queues them and writes the next only after " +
              "ReadyForQuery for the previous one, so this wins no wall-clock, warns in pg 8 " +
              "and breaks in pg@9. Await them in sequence. A Pool-backed AppDb is the only " +
              "handle that may run queries concurrently.",
          });
        };

        const visit = (node, scope) => {
          const inner = isFunctionNode(node)
            ? {
                parent: scope,
                handles: functionHandles(node, names, transactionCallbacks),
                locals: collectLocals(node),
              }
            : scope;
          check(node, inner);
          for (const child of children(node)) visit(child, inner);
        };

        visit(program, { parent: null, handles: new Set(), locals: new Map() });
      },
    };
  },
};

/**
 * Calls whose arguments describe a row being written: drizzle's `.set()` and
 * `.values()`, and the `onConflictDoUpdate` config that carries its own `set`.
 */
const WRITE_CALLS = new Set(["set", "values", "onConflictDoUpdate"]);

/**
 * The clauses of a raw statement that persist a value. Everything outside them
 * — a `WHERE expires_at <= now()` — only reads the clock.
 */
const WRITE_CLAUSE = /\bset\b|\bvalues\b/gi;
const WRITE_CLAUSE_END = /\bwhere\b|\bfrom\b|\breturning\b|\bon\s+conflict\b/i;

/** The slices of raw SQL where a value is being written into a column. */
function writeClauses(text) {
  const out = [];
  WRITE_CLAUSE.lastIndex = 0;
  for (let m; (m = WRITE_CLAUSE.exec(text)) !== null;) {
    const rest = text.slice(m.index + m[0].length);
    const end = WRITE_CLAUSE_END.exec(rest);
    out.push(end === null ? rest : rest.slice(0, end.index));
  }
  return out;
}

/**
 * Openers that put the clock beyond this rule's reach: an explicit millisecond
 * truncation, and `extract(epoch from …)`, which leaves the timestamp domain
 * for a number that no Date decoder ever touches.
 */
const SAFE_NOW_REGION = /date_trunc\(\s*'milliseconds?'\s*,|extract\(\s*epoch\s+from\b/gi;

/**
 * Blank out every region that already handles precision, parens balanced, so
 * what remains is only the `now()` that reaches a column untruncated.
 */
function stripSafeNowRegions(text) {
  let out = text;
  for (;;) {
    SAFE_NOW_REGION.lastIndex = 0;
    const match = SAFE_NOW_REGION.exec(out);
    if (match === null) return out;
    let depth = 1;
    let i = match.index + match[0].length;
    for (; i < out.length && depth > 0; i += 1) {
      if (out[i] === "(") depth += 1;
      else if (out[i] === ")") depth -= 1;
    }
    out = out.slice(0, match.index) + " ".repeat(i - match.index) + out.slice(i);
  }
}

const isSqlTag = (tag) =>
  (tag?.type === "Identifier" && tag.name === "sql") ||
  (tag?.type === "MemberExpression" &&
    tag.object?.type === "Identifier" &&
    tag.object.name === "sql");

/** The template's SQL with each `${…}` interpolation standing in as a parameter. */
const templateText = (quasi) => quasi.quasis.map((q) => q.value.cooked ?? q.value.raw).join(" ? ");

const noUntruncatedSqlNow = {
  meta: {
    docs: {
      description:
        "A timestamp persisted from PostgreSQL `now()` must be truncated to milliseconds, " +
        "because a JS Date cannot represent the microseconds and any later equality " +
        "comparison against the round-tripped value matches nothing",
    },
  },
  create(context) {
    return {
      Program(program) {
        const persistsNow = (text) => /\bnow\(\)/i.test(stripSafeNowRegions(text));

        const report = (node, texts) => {
          if (!texts.some(persistsNow)) return;
          context.report({
            node,
            message:
              "This persists PostgreSQL `now()` at microsecond precision. Drizzle decodes " +
              "the column into a JS Date, which holds only milliseconds, so the value that " +
              "comes back is not the value that was stored — an equality predicate over it " +
              "(an owner CAS, a claim token) then matches zero rows, forever. Wrap it as " +
              "`date_trunc('milliseconds', now())`, or bind a JS Date to write the process " +
              "clock instead.",
          });
        };

        const visit = (node, writing) => {
          const inWriteCall =
            node.type === "CallExpression" &&
            node.callee?.type === "MemberExpression" &&
            !node.callee.computed &&
            WRITE_CALLS.has(node.callee.property?.name);

          if (node.type === "TaggedTemplateExpression" && isSqlTag(node.tag)) {
            // A comparison (`expires_at < now()`) reads the clock without storing
            // it, so only a write position carries the precision into a column.
            // Inside `.set()`/`.values()` the whole template IS the written value;
            // a raw statement is narrowed to its SET and VALUES clauses.
            const text = templateText(node.quasi);
            report(node, writing ? [text] : writeClauses(text));
          }

          for (const child of children(node)) {
            visit(child, inWriteCall ? true : writing);
          }
        };

        visit(program, false);
      },
    };
  },
};

/**
 * Concrete tables behind `taskEntityDependencySourceEnum`, excluding declared
 * sources and journal facts. The `reducer` source maps to `task_states`. A
 * contract test compares this list with the TypeScript registry.
 */
export const TASK_ENTITY_OWNER_TABLES = [
  "account_integration_entities",
  "agents",
  "artifacts",
  "document_changelog",
  "document_observations",
  "document_proposals",
  "document_revisions",
  "documents",
  "forge_ci_head_states",
  "fork_spawn_attempts",
  "plans",
  "projects",
  "provider_event_receipts",
  "result_attempt_publications",
  "result_attempts",
  "result_items",
  "result_member_merge_commands",
  "result_reviews",
  "result_validation_links",
  "task_agent_pause_scopes",
  "task_agent_resume_owners",
  "task_attachments",
  "task_effects",
  "task_followup_cycle_owners",
  "task_results",
  "tasks",
  "todos",
  "validations",
  "task_states",
];

const SCHEMA_MODULE = "@/server/db/schema";
const BOUNDARY_METHODS = new Set(["mutateInTransaction", "mutateBatchInTransaction"]);

/**
 * `commitTaskCardMutation` and `commitOptionalTaskCardMutation` run their mutate callback
 * inside `boundary.mutateInTransaction` and publish with a settlement proof, so a write in
 * that callback is already inside the boundary. Only these exact exports count, and only
 * when the file imports them from here under a name nothing else in the file redeclares.
 */
const BOUNDARY_WRAPPER_IMPORTS = new Map([
  [
    "@/server/task-state/card-publication",
    new Map([
      ["commitTaskCardMutation", { callbackIndex: 2 }],
      ["commitOptionalTaskCardMutation", { callbackIndex: 2 }],
    ]),
  ],
  [
    "@/server/engine/project-quota-policy",
    new Map([["mutateProjectQuotaPolicy", { callbackIndex: 3, table: "projects" }]]),
  ],
]);
const DATABASE_RECEIVER = /^(?:inner|.*(?:db|tx|client|writer|database|connection|pool))$/i;

/** Stable reason codes consumed by the contract fixtures. */
export const OWNER_WRITE_UNCLASSIFIABLE_REASONS = [
  "assembled-sql",
  "computed-table",
  "generic-mutation-map",
  "spread-table",
];

/**
 * The owner-write allowlist and post-hoc publication ceilings catch different
 * failures. This list catches a mutation that cannot publish because it never
 * enters the boundary. The post-hoc list below can only count compatibility
 * publisher calls, so a writer that publishes nothing is invisible there.
 * Shrinking this list is the only ratchet that closes both kinds of hole.
 */
export const TASK_ENTITY_OWNER_WRITE_ALLOWLIST = [
  {
    file: "src/server/db/dev-seed.ts",
    reason:
      "Direct writes to agents, plans and unclassified database mutations await boundary migration.",
  },
  {
    file: "src/server/db/wave1-deletion.ts",
    reason:
      "Direct writes to document_observations, result_attempts, result_items, result_reviews, result_validation_links, task_results await boundary migration.",
  },
  {
    file: "src/server/engine/task-ref-attachments.ts",
    reason:
      "Citation changes commit with the enclosing task interaction under the prepared owner batch.",
  },
  {
    file: "src/server/engine/wireframe-attachments.ts",
    reason: "Wireframe participation changes are committed by the enclosing task interaction.",
  },
  {
    file: "src/server/engine/agent-launch.ts",
    reason: "Direct writes to agents await boundary migration.",
  },
  {
    file: "src/server/engine/artifacts.ts",
    reason: "Unclassified database mutations await boundary migration.",
  },
  {
    file: "src/server/engine/delivery.ts",
    reason: "Direct writes to agents, result_attempts await boundary migration.",
  },
  {
    file: "src/server/engine/document-attachment-producers.ts",
    reason:
      "Attachment ingress writes inside caller-owned transactions; the caller publishes task_attachments after commit.",
  },
  {
    file: "src/server/engine/document-attachments.ts",
    reason:
      "Attachment grant and revision advancement write inside caller-owned transactions and publish affected tasks after commit.",
  },
  {
    file: "src/server/engine/document-proposals.ts",
    reason:
      "Proposal creation writes inside caller-owned transactions and publishes document_proposals after commit.",
  },
  {
    file: "src/server/engine/documents.ts",
    reason:
      "Direct writes to document_observations and unclassified database mutations await boundary migration.",
  },
  {
    file: "src/server/engine/dormancy-wake.ts",
    reason: "Direct writes to task_effects, tasks await boundary migration.",
  },
  {
    file: "src/server/engine/goal-tools.ts",
    reason:
      "Goal-child commands reserve the goal AND child card cursors before locking either task; the boundary allocates after its callback and cannot express the paired reservation.",
  },
  {
    file: "src/server/engine/hard-deletion.ts",
    reason:
      "Project and account deletion cascades delete tasks and projects; awaits boundary migration.",
  },
  {
    file: "src/server/engine/lifecycle.ts",
    reason: "Direct writes to agents and unclassified database mutations await boundary migration.",
  },
  {
    file: "src/server/engine/goal-terminal-cascade.ts",
    reason:
      "The goal cascade owes the goal card its `goalChildren` refresh, which the entity dependency registry does not model; the boundary would find nothing changed and allocate no version.",
  },
  {
    file: "src/server/engine/plan.ts",
    reason:
      "addWorkerForContext runs a caller-supplied onPrepared hook; the deferred goal validator locks runtime capacity before any task card, so a task-first boundary here would deadlock against runtime deletion.",
  },
  {
    file: "src/server/engine/result-validation-lifecycle.ts",
    reason:
      "Every write here is inside an `onApplied` callback handed to the shared `runValidationLifecycleMutation`, which owns the transaction; the rule only accepts a callback the boundary lexically contains.",
  },
  {
    file: "src/server/engine/results/submission.ts",
    reason:
      "Result submission writes run inside `captureValidationEntityPublication.mutate`, which delegates to the entity boundary; the rule recognizes lexically contained boundary callbacks.",
  },
  {
    file: "src/server/engine/results/publication.ts",
    reason:
      "Publication settles under `reserveTaskCardMutation`, which takes the project card counter before the task row; the boundary allocates after its callback and would invert that order against the paths that reserve first.",
  },
  {
    file: "src/server/engine/results/cancellation.ts",
    reason: "Direct writes to result_attempts, task_results await boundary migration.",
  },
  {
    file: "src/server/engine/results/invalidation.ts",
    reason: "Direct writes to result_attempts, todos, validations await boundary migration.",
  },
  {
    file: "src/server/engine/results/document-application.ts",
    reason:
      "Native document application settles proposals in its Result transaction and publishes the affected document tasks after commit.",
  },
  {
    file: "src/server/engine/results/provider-document-application.ts",
    reason:
      "Provider document application settles proposals in its Result transaction and publishes the affected document tasks after commit.",
  },
  {
    file: "src/server/engine/results/provider-merge-binding-repair.ts",
    reason:
      "Provider binding repair inserts an idempotency receipt inside its Result transaction and publishes provider_event_receipts after commit.",
  },
  {
    file: "src/server/engine/results/provider-merge-reconciliation.ts",
    reason:
      "Provider merge reconciliation updates its idempotency receipt inside a caller-owned transaction and publishes after commit.",
  },
  {
    file: "src/server/engine/results/provider-terminal.ts",
    reason:
      "Provider terminal ingress owns receipt transactions and publishes provider_event_receipts after each committed outcome.",
  },
  {
    file: "src/server/engine/results/review.ts",
    reason:
      "Direct writes to result_attempts, result_reviews, task_results, task_states, todos, validations and unclassified database mutations await boundary migration.",
  },
  {
    file: "src/server/engine/review.ts",
    reason:
      "Direct writes to plans, task_followup_cycle_owners, task_states, tasks, validations and unclassified database mutations await boundary migration.",
  },
  {
    file: "src/server/engine/runtime-pinning.ts",
    reason: "Direct writes to tasks await boundary migration.",
  },
  {
    file: "src/server/engine/spawn-repair.ts",
    reason:
      "Direct writes to task_effects and unclassified database mutations await boundary migration.",
  },
  {
    file: "src/server/engine/system-input-counter.ts",
    reason: "Direct writes to agents and unclassified database mutations await boundary migration.",
  },
  {
    file: "src/server/engine/validation.ts",
    reason: "Direct writes to agents, todos, validations await boundary migration.",
  },
  {
    file: "src/server/engine/validator-session-lifecycle.ts",
    reason: "Validator recycling moved here with its existing direct agent projection write.",
  },
  {
    file: "src/server/integrations/provider-e2e-fixtures.ts",
    reason: "The provider E2E fixture seam installs simulated owner rows.",
  },
  {
    file: "src/server/integrations/entity-names.ts",
    reason:
      "Integration entity name cache writes to account_integration_entities; channel-name callers publish account_integration_entities.channel_name to bound tasks after commit.",
  },
  {
    file: "src/server/integrations/provider-entities.ts",
    reason: "Direct writes to document_observations await boundary migration.",
  },
  {
    file: "src/server/integrations/slack/canvas-round-trip-service.ts",
    reason:
      "`documents.task_id` is nullable, so a pulled canvas observation has no task to lock; the boundary needs an owner that may not exist.",
  },
  {
    file: "src/server/lifecycle/projector.ts",
    reason: "Reducer projection writes are the retained task_states authority.",
  },
  {
    file: "src/server/runtime/signals.ts",
    reason:
      "Direct writes to agents, task_effects, tasks and unclassified database mutations await boundary migration.",
  },
  {
    file: "src/server/runtime/signals/lifecycle.ts",
    reason: "Direct writes to result_attempts, task_effects, validations await boundary migration.",
  },
  {
    file: "src/server/task-state/card-cursor.ts",
    reason: "Direct writes to tasks await boundary migration.",
  },
  {
    file: "src/server/task-state/create.ts",
    reason: "Task creation installs tasks and task_states before the boundary can lock the task.",
  },
  {
    file: "src/server/task-state/effects/arm.ts",
    reason: "Unclassified database mutations await boundary migration.",
  },
  {
    file: "src/server/task-state/effects/lease.ts",
    reason:
      "Direct writes to task_effects and unclassified database mutations await boundary migration.",
  },
  {
    file: "src/server/task-state/effects/runtime-spawn-settlement.ts",
    reason: "Direct writes to task_effects await boundary migration.",
  },
  {
    file: "src/server/task-state/effects/runtime-spawn.ts",
    reason: "Direct writes to agents await boundary migration.",
  },
  {
    file: "src/server/task-state/effects/runtime-stop.ts",
    reason: "Direct writes to agents and unclassified database mutations await boundary migration.",
  },
  {
    file: "src/server/task-state/fixture-preset.ts",
    reason: "The explicit test and E2E preset seam installs fixture owner state.",
  },
  {
    file: "src/server/task-state/owner-mutations.ts",
    reason:
      "Direct writes to artifacts, todos and unclassified database mutations await boundary migration.",
  },
  {
    file: "src/server/task-state/plan-approval-owners.ts",
    reason: "Direct writes to plans, todos, validations await boundary migration.",
  },
  {
    file: "src/server/task-state/plan-cycle.ts",
    reason: "Direct writes to plans await boundary migration.",
  },
  {
    file: "src/server/task-state/runtime-capacity.ts",
    reason:
      "The live transition's write belongs to a caller callback of `transitionAgentToLiveAtomically`, which owns the transaction; the boundary cannot name a callback it does not lexically contain.",
  },
  {
    file: "src/server/task-state/seams/first-start.ts",
    reason:
      "Canonical first-start transactions advance task_states lifecycleVersion and allocate their own card cursors, including one for the goal parent the boundary would not name.",
  },
  {
    file: "src/server/task-state/setup-owner-mutation.ts",
    reason: "Unclassified database mutations await boundary migration.",
  },
  {
    file: "src/server/task-state/terminal-writers.ts",
    reason:
      "Direct writes to agents, plans, task_followup_cycle_owners, task_states and validations await boundary migration.",
  },
  {
    file: "src/server/trpc/routers/e2e.ts",
    reason: "The E2E-only router installs and removes fixture owner rows.",
  },
  {
    file: "src/server/trpc/routers/project.ts",
    reason: "Direct writes to tasks await boundary migration.",
  },
];

/** Reviewed per-file ceilings for post-hoc publication without a boundary pre-image. */
export const TASK_ENTITY_POSTHOC_PUBLICATION_ALLOWLIST = [
  {
    file: "src/server/engine/agent-execution-repo.ts",
    maxCalls: 1,
    reason: "Post-hoc publication awaits task entity boundary migration.",
  },
  {
    file: "src/server/engine/agent-retire.ts",
    maxCalls: 1,
    reason: "Post-hoc publication awaits task entity boundary migration.",
  },
  {
    file: "src/server/engine/archive-failure.ts",
    maxCalls: 1,
    reason: "Post-hoc publication awaits task entity boundary migration.",
  },
  {
    file: "src/server/engine/artifacts.ts",
    maxCalls: 1,
    reason: "Post-hoc publication awaits task entity boundary migration.",
  },
  {
    file: "src/server/engine/browser-agent-actions.ts",
    maxCalls: 1,
    reason: "Post-hoc publication awaits task entity boundary migration.",
  },
  {
    file: "src/server/engine/delivery.ts",
    maxCalls: 2,
    reason: "Post-hoc publication awaits task entity boundary migration.",
  },
  {
    file: "src/server/engine/dormancy-wake.ts",
    maxCalls: 1,
    reason: "Post-hoc publication awaits task entity boundary migration.",
  },
  {
    file: "src/server/engine/dormancy.ts",
    maxCalls: 1,
    reason: "Post-hoc publication awaits task entity boundary migration.",
  },
  {
    file: "src/server/engine/events.ts",
    maxCalls: 1,
    reason: "Post-hoc publication awaits task entity boundary migration.",
  },
  {
    file: "src/server/engine/goal-tools.ts",
    maxCalls: 3,
    reason: "Post-hoc publication awaits task entity boundary migration.",
  },
  {
    file: "src/server/engine/long-idle-workers.ts",
    maxCalls: 1,
    reason: "Post-hoc publication awaits task entity boundary migration.",
  },
  {
    file: "src/server/engine/goal-terminal-cascade.ts",
    maxCalls: 1,
    reason: "Post-hoc publication awaits task entity boundary migration.",
  },
  {
    file: "src/server/engine/plan.ts",
    maxCalls: 5,
    reason: "Post-hoc publication awaits task entity boundary migration.",
  },
  {
    file: "src/server/engine/quiescence-nudges.ts",
    maxCalls: 4,
    reason: "Post-hoc publication awaits task entity boundary migration.",
  },
  {
    file: "src/server/engine/results/invalidation.ts",
    maxCalls: 1,
    reason: "Post-hoc publication awaits task entity boundary migration.",
  },
  {
    file: "src/server/engine/results/provider-terminal.ts",
    maxCalls: 1,
    reason: "Post-hoc publication awaits task entity boundary migration.",
  },
  {
    file: "src/server/engine/results/publication.ts",
    maxCalls: 3,
    reason: "Post-hoc publication awaits task entity boundary migration.",
  },
  {
    file: "src/server/engine/results/review.ts",
    maxCalls: 1,
    reason: "Post-hoc publication awaits task entity boundary migration.",
  },
  {
    file: "src/server/engine/review.ts",
    maxCalls: 4,
    reason: "Post-hoc publication awaits task entity boundary migration.",
  },
  {
    file: "src/server/engine/spawn-repair.ts",
    maxCalls: 2,
    reason: "Post-hoc publication awaits task entity boundary migration.",
  },
  {
    file: "src/server/engine/system-input-counter.ts",
    maxCalls: 1,
    reason: "Post-hoc publication awaits task entity boundary migration.",
  },
  {
    file: "src/server/engine/terminal-teardown-backfill.ts",
    maxCalls: 1,
    reason: "Post-hoc publication awaits task entity boundary migration.",
  },
  {
    file: "src/server/engine/todos.ts",
    maxCalls: 4,
    reason: "Post-hoc publication awaits task entity boundary migration.",
  },
  {
    file: "src/server/engine/validation.ts",
    maxCalls: 1,
    reason: "Post-hoc publication awaits task entity boundary migration.",
  },
  {
    file: "src/server/engine/validator-session-lifecycle.ts",
    maxCalls: 1,
    reason: "Validator recycling moved here with its existing post-hoc publication.",
  },
  {
    file: "src/server/runtime/signals.ts",
    maxCalls: 5,
    reason: "Post-hoc publication awaits task entity boundary migration.",
  },
  {
    file: "src/server/runtime/signals/lifecycle.ts",
    maxCalls: 1,
    reason: "Post-hoc publication awaits task entity boundary migration.",
  },
  {
    file: "src/server/task-state/runtime-capacity.ts",
    maxCalls: 1,
    reason: "Post-hoc publication awaits task entity boundary migration.",
  },
  {
    file: "src/server/task-state/seams/first-start.ts",
    maxCalls: 1,
    reason: "Post-hoc publication awaits task entity boundary migration.",
  },
  {
    file: "src/server/task-state/terminal-writers.ts",
    maxCalls: 2,
    reason: "Post-hoc publication awaits task entity boundary migration.",
  },
  {
    file: "src/server/trpc/routers/e2e.ts",
    maxCalls: 1,
    reason: "Post-hoc publication awaits task entity boundary migration.",
  },
];

const schemaExportForTable = (table) =>
  table.replace(/_([a-z])/g, (_match, letter) => letter.toUpperCase());
const OWNER_SCHEMA_EXPORTS = new Map(
  TASK_ENTITY_OWNER_TABLES.map((table) => [schemaExportForTable(table), table]),
);

const memberPropertyName = (node) => {
  if (node?.type !== "MemberExpression") return undefined;
  if (!node.computed && node.property?.type === "Identifier") return node.property.name;
  if (
    node.computed &&
    node.property?.type === "Literal" &&
    typeof node.property.value === "string"
  ) {
    return node.property.value;
  }
  return undefined;
};

const unwrapAstExpression = (node) => {
  let current = node;
  while (
    current?.type === "TSAsExpression" ||
    current?.type === "TSTypeAssertion" ||
    current?.type === "TSSatisfiesExpression" ||
    current?.type === "TSNonNullExpression" ||
    current?.type === "ChainExpression"
  ) {
    current = current.expression;
  }
  return current;
};

function isDatabaseReceiver(node) {
  const value = unwrapAstExpression(node);
  if (value?.type === "Identifier") return DATABASE_RECEIVER.test(value.name);
  if (value?.type !== "MemberExpression") return false;
  const property = memberPropertyName(value);
  return property === "db" || property === "tx" || property === "client";
}

/**
 * `boundaryWrappers` records exact imported publication wrappers and their callback positions.
 * The quota-policy wrapper covers projects writes; card-publication wrappers cover every
 * owner table. A redeclared local name cannot borrow a wrapper exemption.
 */
function isInlineBoundaryCallback(node, boundaryWrappers, table) {
  for (let current = node.parent; current; current = current.parent) {
    if (!isFunctionNode(current)) continue;
    const call = current.parent;
    if (call?.type !== "CallExpression" || !call.arguments?.includes(current)) continue;
    const callee = unwrapAstExpression(call.callee);
    if (callee?.type === "Identifier") {
      const wrapper = boundaryWrappers?.get(callee.name);
      if (
        wrapper &&
        call.arguments[wrapper.callbackIndex] === current &&
        (wrapper.table === undefined || wrapper.table === table)
      )
        return true;
      continue;
    }
    if (callee?.type !== "MemberExpression") continue;
    if (BOUNDARY_METHODS.has(memberPropertyName(callee))) return true;
  }
  return false;
}

function objectKeys(node) {
  const value = unwrapAstExpression(node);
  if (value?.type !== "ObjectExpression")
    return { keys: new Map(), reason: "generic-mutation-map" };
  const keys = new Map();
  for (const property of value.properties ?? []) {
    if (property.type === "SpreadElement") return { keys, reason: "generic-mutation-map" };
    if (property.type !== "Property") return { keys, reason: "generic-mutation-map" };
    let name;
    if (!property.computed && property.key?.type === "Identifier") name = property.key.name;
    else if (property.key?.type === "Literal" && typeof property.key.value === "string") {
      name = property.key.value;
    }
    if (name === undefined) return { keys, reason: "generic-mutation-map" };
    keys.set(name, unwrapAstExpression(property.value));
  }
  return { keys };
}

const EFFECT_LEASE_FIELDS = new Set([
  "state",
  "leaseToken",
  "leaseExpiresAt",
  "attempts",
  "attemptState",
  "dispatchedAt",
  "updatedAt",
]);

/** Claim, renewal and dispatch markers do not change any entity predicate. */
function isEffectLeaseOnlyUpdate(updateCall) {
  let current = updateCall.parent;
  if (current?.type !== "MemberExpression" || memberPropertyName(current) !== "set") return false;
  current = current.parent;
  if (current?.type !== "CallExpression") return false;
  const payload = current.arguments?.[0];
  if (!payload) return false;
  const fields = objectKeys(payload);
  if (fields.reason !== undefined || fields.keys.size === 0) return false;
  for (const field of fields.keys.keys()) if (!EFFECT_LEASE_FIELDS.has(field)) return false;
  const state = fields.keys.get("state");
  if (state !== undefined && !(state.type === "Literal" && state.value === "leased")) return false;
  const attemptState = fields.keys.get("attemptState");
  if (
    attemptState !== undefined &&
    !(
      attemptState.type === "Literal" &&
      (attemptState.value === "claimed" || attemptState.value === "dispatched")
    )
  ) {
    return false;
  }
  return true;
}

/** Dispatch high-water metadata does not move any task-entity predicate. */
function isProviderDispatchMetadataUpdate(updateCall, filename, table) {
  if (
    !filename.endsWith("src/server/db/provider-dispatch-lease.ts") ||
    (table !== "task_effects" && table !== "result_member_merge_commands")
  )
    return false;
  const payload = mutationPayload(updateCall, "update");
  if (!payload) return false;
  const fields = objectKeys(payload);
  return (
    fields.reason === undefined &&
    fields.keys.size === 2 &&
    fields.keys.has("providerDispatchStartedAt") &&
    fields.keys.has("providerDispatchLeaseUntil")
  );
}

function mutationPayload(call, operation) {
  const expected = operation === "insert" ? "values" : operation === "update" ? "set" : undefined;
  if (expected === undefined) return undefined;
  let current = call.parent;
  if (current?.type !== "MemberExpression" || memberPropertyName(current) !== expected)
    return undefined;
  current = current.parent;
  return current?.type === "CallExpression" ? current.arguments?.[0] : undefined;
}

function mutationPayloadIsLiteral(payload) {
  const value = unwrapAstExpression(payload);
  if (value?.type === "ObjectExpression") return objectKeys(value).reason === undefined;
  if (value?.type === "ArrayExpression") {
    return (
      value.elements.length > 0 &&
      value.elements.every(
        (element) => element !== null && objectKeys(element).reason === undefined,
      )
    );
  }
  return false;
}

function sqlMutationTarget(text) {
  const normalized = text
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\n\r]*/g, " ")
    .replace(/["`]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  for (const table of TASK_ENTITY_OWNER_TABLES) {
    const qualified = String.raw`(?:[a-z_][\w$]*\.)?${table}`;
    if (
      new RegExp(
        String.raw`\b(?:update\s+|insert\s+into\s+|delete\s+from\s+)${qualified}\b`,
        "i",
      ).test(normalized)
    ) {
      return { table, normalized };
    }
  }
  return undefined;
}

function isRawEffectLeaseClaim(target) {
  if (target.table !== "task_effects") return false;
  const set = /\bset\s+([\s\S]*?)(?:\bwhere\b|\breturning\b|$)/i.exec(target.normalized)?.[1] ?? "";
  if (!/\bstate\s*=\s*'leased'/i.test(set)) return false;
  const assignments = [...set.matchAll(/\b([a-z_][\w$]*)\s*=/gi)].map((match) => match[1]);
  const allowed = new Set([
    "state",
    "lease_token",
    "lease_expires_at",
    "attempts",
    "attempt_state",
    "dispatched_at",
    "updated_at",
  ]);
  return assignments.length > 0 && assignments.every((field) => allowed.has(field));
}

const POSTHOC_PUBLISHER = "publishCommittedTaskMutationWithoutPreImage";

const EXPRESSION_WRAPPERS = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "TSInstantiationExpression",
  "ParenthesizedExpression",
]);

/** The outermost expression that only re-types `node`, so `(fn as F)()` still reads as a call. */
function outerExpression(node) {
  let current = node;
  while (EXPRESSION_WRAPPERS.has(current.parent?.type) && current.parent.expression === current) {
    current = current.parent;
  }
  return current;
}

const PATTERN_PARENTS = new Set([
  "Property",
  "ObjectPattern",
  "ArrayPattern",
  "AssignmentPattern",
  "RestElement",
  "VariableDeclarator",
  "VariableDeclaration",
]);

/** A declaring identifier whose declaration statement is `export`ed. */
function isExportedDeclarationIdentifier(identifier) {
  let current = identifier;
  while (PATTERN_PARENTS.has(current.parent?.type)) current = current.parent;
  return (
    current.type === "VariableDeclaration" && current.parent?.type === "ExportNamedDeclaration"
  );
}

const objectPatternKey = (property) => {
  if (property?.type !== "Property" || property.parent?.type !== "ObjectPattern") return undefined;
  if (!property.computed && property.key?.type === "Identifier") return property.key.name;
  if (property.key?.type === "Literal" && typeof property.key.value === "string") {
    return property.key.value;
  }
  return undefined;
};

const ALIAS_ASSIGNMENT_OPERATORS = new Set(["=", "||=", "&&=", "??="]);

function identifierBindings(scopeManager) {
  const variableOfIdentifier = new Map();
  const referenceOfIdentifier = new Map();
  for (const scope of scopeManager?.scopes ?? []) {
    for (const variable of scope.variables) {
      for (const identifier of variable.identifiers) variableOfIdentifier.set(identifier, variable);
    }
    for (const reference of scope.references) {
      referenceOfIdentifier.set(reference.identifier, reference);
    }
  }
  return (identifier) =>
    variableOfIdentifier.get(identifier) ?? referenceOfIdentifier.get(identifier)?.resolved;
}

/**
 * Every post-hoc publication site in one file, including uses resolved through bindings.
 * The canonical name called directly or as a qualified property also counts
 * by spelling, as a port carrying that name is treated as the publisher. On top of that, every
 * binding of the imported publisher is followed under any local name: through non-escaping
 * local aliases (`const alias = P`, `alias = P` as a statement), its calls (incl. optional,
 * `new`, `.call`, `.apply`) count, and any other use of the value counts as a forwarding site,
 * because the rule cannot see where a forwarded value is invoked. An alias declared by an
 * exported declaration, or an alias assignment whose result is consumed, is a forwarding site
 * too. A shadowing declaration resolves to its own binding and does not count.
 */
function collectPosthocPublicationSites(program, scopeManager) {
  const bindingOf = identifierBindings(scopeManager);
  const sites = new Map();
  const addSite = (node, kind) => {
    if (!sites.has(node)) sites.set(node, kind);
  };
  const publishers = new Set();
  const pending = [];
  const addPublisher = (variable) => {
    if (!variable || publishers.has(variable)) return;
    publishers.add(variable);
    pending.push(variable);
  };

  walk(program, (node) => {
    if (node.type === "ImportSpecifier") {
      const imported = node.imported?.name ?? node.imported?.value;
      if (imported === POSTHOC_PUBLISHER) addPublisher(bindingOf(node.local));
      return;
    }
    if (objectPatternKey(node) === POSTHOC_PUBLISHER) {
      const value = node.value?.type === "AssignmentPattern" ? node.value.left : node.value;
      if (value?.type === "Identifier") addPublisher(bindingOf(value));
      return;
    }
    if (node.type !== "CallExpression") return;
    const callee = unwrapAstExpression(node.callee);
    const calledName = callee?.type === "Identifier" ? callee.name : memberPropertyName(callee);
    if (calledName === POSTHOC_PUBLISHER) addSite(node, "call");
  });

  while (pending.length > 0) {
    const variable = pending.pop();
    for (const identifier of variable.identifiers) {
      if (isExportedDeclarationIdentifier(identifier)) addSite(identifier, "forward");
    }
    for (const reference of variable.references) {
      const identifier = reference.identifier;
      const parent = identifier.parent;
      if (parent?.type === "TSTypeQuery" || parent?.type === "TSQualifiedName") continue;
      if (
        parent?.type === "ExportSpecifier" &&
        (parent.exportKind === "type" || parent.parent?.exportKind === "type")
      ) {
        continue;
      }
      if (parent?.type === "VariableDeclarator" && parent.id === identifier) continue;
      if (parent?.type === "AssignmentExpression" && parent.left === identifier) continue;
      if (reference.isWrite() && !reference.isRead()) continue;
      const value = outerExpression(identifier);
      const user = value.parent;
      if (
        (user?.type === "CallExpression" || user?.type === "NewExpression") &&
        user.callee === value
      ) {
        addSite(user, "call");
        continue;
      }
      if (
        user?.type === "MemberExpression" &&
        user.object === value &&
        (memberPropertyName(user) === "call" || memberPropertyName(user) === "apply")
      ) {
        const member = outerExpression(user);
        if (member.parent?.type === "CallExpression" && member.parent.callee === member) {
          addSite(member.parent, "call");
          continue;
        }
      }
      if (
        user?.type === "VariableDeclarator" &&
        user.init === value &&
        user.id?.type === "Identifier"
      ) {
        const target = bindingOf(user.id);
        if (target) {
          addPublisher(target);
          continue;
        }
      }
      if (
        user?.type === "AssignmentExpression" &&
        user.right === value &&
        ALIAS_ASSIGNMENT_OPERATORS.has(user.operator) &&
        user.left?.type === "Identifier"
      ) {
        const target = bindingOf(user.left);
        if (target) {
          addPublisher(target);
          if (outerExpression(user).parent?.type !== "ExpressionStatement") {
            addSite(user, "forward");
          }
          continue;
        }
      }
      addSite(identifier, "forward");
    }
  }

  return [...sites]
    .map(([node, kind]) => ({ node, kind }))
    .sort((left, right) => left.node.start - right.node.start);
}

// Production enables this rule in `.oxlintrc.json`. The owner-write file allowlist and the
// per-file post-hoc call ceilings are shrink-only; a ceiling above its counted sites reports.
const noOwnerWriteOutsideTaskBoundary = {
  meta: {
    docs: {
      description:
        "Writes that can move the task entity must occur in an inline " +
        "TaskEntityMutationBoundary callback. This rule has no cross-file call graph, so a " +
        "helper defined elsewhere must move into the callback or take a reviewed allowlist entry. " +
        "Post-hoc publication without a boundary pre-image, called or forwarded under any " +
        "binding, also consumes a reviewed per-file call allowance that must match exactly.",
    },
  },
  create(context) {
    const filename = (context.filename ?? context.sourceCode.getFilename?.() ?? "").replaceAll(
      "\\",
      "/",
    );
    const importedTables = new Map();
    const schemaNamespaces = new Set();
    const aliases = new Map();
    const sqlVariables = new Map();
    const boundaryWrappers = new Map();
    const sqlBuilders = new Map();
    const reported = new Set();

    const report = (node, message) => {
      const key = `${String(node.start)}:${message}`;
      if (reported.has(key)) return;
      reported.add(key);
      context.report({ node, message });
    };

    const isAllowlisted = () =>
      TASK_ENTITY_OWNER_WRITE_ALLOWLIST.some((entry) => filename.endsWith(entry.file));
    const posthocPublicationAllowance = TASK_ENTITY_POSTHOC_PUBLICATION_ALLOWLIST.find((entry) =>
      filename.endsWith(entry.file),
    );

    const reportOwner = (node, operation, table) => {
      if (isInlineBoundaryCallback(node, boundaryWrappers, table) || isAllowlisted()) return;
      report(
        node,
        `${operation} of task entity owner table ${table} is outside an inline ` +
          "TaskEntityMutationBoundary callback. Move the write into mutateInTransaction or " +
          "mutateBatchInTransaction and declare its dependency sources.",
      );
    };

    const reportUnclassifiable = (node, reason, table) => {
      if (isInlineBoundaryCallback(node, boundaryWrappers, table) || isAllowlisted()) return;
      report(
        node,
        `Unclassifiable database mutation [${reason}]. The task owner boundary rule fails ` +
          "closed because this shape could hide an owner-table write. Use a literal schema table " +
          "and an object-literal mutation, or move the operation into an inline boundary callback.",
      );
    };

    const resolveTable = (raw) => {
      const node = unwrapAstExpression(raw);
      if (!node) return undefined;
      if (node.type === "SpreadElement") return { reason: "spread-table" };
      if (node.type === "Identifier") {
        if (importedTables.has(node.name)) return { table: importedTables.get(node.name) };
        if (aliases.has(node.name)) return aliases.get(node.name);
        return { reason: "generic-mutation-map" };
      }
      if (node.type === "MemberExpression") {
        if (node.computed && memberPropertyName(node) === undefined)
          return { reason: "computed-table" };
        const property = memberPropertyName(node);
        if (node.object?.type === "Identifier" && schemaNamespaces.has(node.object.name)) {
          const table = property === undefined ? undefined : OWNER_SCHEMA_EXPORTS.get(property);
          return table === undefined ? { other: true } : { table };
        }
        return { reason: "computed-table" };
      }
      if (node.type === "CallExpression") {
        const callee = unwrapAstExpression(node.callee);
        if (
          (callee?.type === "Identifier" && callee.name === "alias") ||
          memberPropertyName(callee) === "alias"
        ) {
          return resolveTable(node.arguments?.[0]);
        }
      }
      return { reason: "computed-table" };
    };

    const collectImports = (program) => {
      for (const statement of program.body ?? []) {
        if (statement.type !== "ImportDeclaration" || statement.source?.value !== SCHEMA_MODULE)
          continue;
        for (const specifier of statement.specifiers ?? []) {
          if (specifier.type === "ImportNamespaceSpecifier") {
            schemaNamespaces.add(specifier.local.name);
            continue;
          }
          if (specifier.type !== "ImportSpecifier") continue;
          const imported = specifier.imported?.name ?? specifier.imported?.value;
          const table = OWNER_SCHEMA_EXPORTS.get(imported);
          importedTables.set(specifier.local.name, table ?? null);
        }
      }
      walk(program, (node) => {
        if (node.type !== "VariableDeclarator" || node.id?.type !== "Identifier" || !node.init)
          return;
        const resolved = resolveTable(node.init);
        if (resolved !== undefined) aliases.set(node.id.name, resolved);
        const init = unwrapAstExpression(node.init);
        if (
          init?.type === "TaggedTemplateExpression" ||
          init?.type === "Literal" ||
          init?.type === "Identifier" ||
          (init?.type === "CallExpression" && memberPropertyName(init.callee) === "raw")
        ) {
          sqlVariables.set(node.id.name, init);
        }
      });
      collectSqlBuilders(program);
      collectBoundaryWrappers(program);
    };

    /** Expressions the function itself returns, ignoring returns of nested functions. */
    const ownReturnExpressions = (fn) => {
      const body = fn.body;
      if (!body) return [];
      if (body.type !== "BlockStatement") return [body];
      const out = [];
      let bare = false;
      const visit = (node) => {
        if (node !== body && isFunctionNode(node)) return;
        if (node.type === "ReturnStatement") {
          if (node.argument) out.push(node.argument);
          else bare = true;
        }
        for (const child of children(node)) visit(child);
      };
      visit(body);
      return bare ? [] : out;
    };

    /**
     * A statement builder declared in this file. Resolving it lets a raw read or write
     * assembled by a local helper be classified instead of failing closed on the call.
     */
    const collectSqlBuilders = (program) => {
      walk(program, (node) => {
        if (node.type === "FunctionDeclaration" && node.id?.type === "Identifier") {
          sqlBuilders.set(node.id.name, ownReturnExpressions(node));
          return;
        }
        if (node.type !== "VariableDeclarator" || node.id?.type !== "Identifier") return;
        const init = unwrapAstExpression(node.init);
        if (init && isFunctionNode(init)) sqlBuilders.set(node.id.name, ownReturnExpressions(init));
      });
    };

    /**
     * Local names bound to the card-publication wrappers. Any other declaration of the
     * same name anywhere in the file removes it: the rule cannot tell which binding a
     * call site sees, so it keeps the write reportable.
     */
    const collectBoundaryWrappers = (program) => {
      for (const statement of program.body ?? []) {
        if (statement.type !== "ImportDeclaration") continue;
        const exports = BOUNDARY_WRAPPER_IMPORTS.get(statement.source?.value);
        if (!exports) continue;
        for (const specifier of statement.specifiers ?? []) {
          if (specifier.type !== "ImportSpecifier") continue;
          const imported = specifier.imported?.name ?? specifier.imported?.value;
          const wrapper = exports.get(imported);
          if (wrapper) boundaryWrappers.set(specifier.local.name, wrapper);
        }
      }
      if (boundaryWrappers.size === 0) return;
      const shadow = (name) => {
        if (typeof name === "string") boundaryWrappers.delete(name);
      };
      walk(program, (node) => {
        if (node.type === "VariableDeclarator" && node.id?.type === "Identifier") {
          shadow(node.id.name);
          return;
        }
        if (
          (node.type === "FunctionDeclaration" || node.type === "ClassDeclaration") &&
          node.id?.type === "Identifier"
        ) {
          shadow(node.id.name);
        }
        if (node.type === "CatchClause" && node.param?.type === "Identifier") {
          shadow(node.param.name);
          return;
        }
        if (!isFunctionNode(node)) return;
        for (const param of node.params ?? []) {
          if (param?.type === "Identifier") shadow(param.name);
        }
      });
    };

    const templateStatement = (statement) => {
      let text =
        statement.quasi.quasis[0]?.value.cooked ?? statement.quasi.quasis[0]?.value.raw ?? "";
      let structuralUnknown = false;
      for (let index = 0; index < statement.quasi.expressions.length; index += 1) {
        const expression = statement.quasi.expressions[index];
        const table = resolveTable(expression);
        if (table?.table) text += ` ${table.table} `;
        else if (table?.table === null) {
          // A schema export the rule resolved and knows is not an owner table. The ORM
          // branch already ignores these; naming it here keeps `DELETE FROM ${x}` on a
          // non-owner table out of the fail-closed path.
          text += " non_owner_table ";
        } else {
          if (/\b(?:update|insert\s+into|delete\s+from)\s*$/i.test(text)) {
            structuralUnknown = true;
          }
          text += " ? ";
        }
        const quasi = statement.quasi.quasis[index + 1];
        text += quasi?.value.cooked ?? quasi?.value.raw ?? "";
      }
      return { text, structuralUnknown };
    };

    const inspectSqlStatement = (raw, seen = new Set()) => {
      const statement = unwrapAstExpression(raw);
      if (!statement) return {};
      if (statement.type === "Literal" && typeof statement.value === "string") {
        return { target: sqlMutationTarget(statement.value) };
      }
      if (statement.type === "TaggedTemplateExpression" && isSqlTag(statement.tag)) {
        const built = templateStatement(statement);
        if (built.structuralUnknown) return { reason: "assembled-sql" };
        return { target: sqlMutationTarget(built.text) };
      }
      if (statement.type === "Identifier") {
        if (seen.has(statement.name)) return { reason: "assembled-sql" };
        const stored = sqlVariables.get(statement.name);
        return stored === undefined
          ? { reason: "assembled-sql" }
          : inspectSqlStatement(stored, new Set([...seen, statement.name]));
      }
      if (statement.type === "CallExpression" && memberPropertyName(statement.callee) === "raw") {
        const argument = statement.arguments?.[0];
        if (argument === undefined) return { reason: "assembled-sql" };
        return inspectSqlStatement(argument, seen);
      }
      if (statement.type === "CallExpression") {
        const callee = unwrapAstExpression(statement.callee);
        if (callee?.type !== "Identifier") return { reason: "assembled-sql" };
        const returns = sqlBuilders.get(callee.name);
        // A builder declared in this file: its returned templates are the statement, so
        // inspect each one. An empty list means the builder returns something this rule
        // cannot read, which stays fail-closed.
        if (returns === undefined || returns.length === 0) return { reason: "assembled-sql" };
        if (seen.has(callee.name)) return { reason: "assembled-sql" };
        const nextSeen = new Set([...seen, callee.name]);
        let resolved;
        for (const returned of returns) {
          const inspected = inspectSqlStatement(returned, nextSeen);
          if (inspected.reason !== undefined) return inspected;
          if (inspected.target !== undefined) resolved = inspected;
        }
        return resolved ?? {};
      }
      return { reason: "assembled-sql" };
    };

    const reportPosthocPublicationSites = (program) => {
      const sites = collectPosthocPublicationSites(program, context.sourceCode.scopeManager);
      const ceiling = posthocPublicationAllowance?.maxCalls ?? 0;
      for (const [index, site] of sites.entries()) {
        if (index < ceiling) continue;
        report(
          site.node,
          (site.kind === "forward"
            ? "Forwarding publishCommittedTaskMutationWithoutPreImage as a value counts as a " +
              "post-hoc publication site, and it exceeds this file's reviewed call ceiling. "
            : "Post-hoc task mutation publication exceeds this file's reviewed call ceiling. ") +
            "Move the owner write into TaskEntityMutationBoundary and pass its settlement " +
            "proof to publishCommittedTaskMutation, or lower the reviewed per-file ceiling " +
            "after migrating an existing call.",
        );
      }
      if (posthocPublicationAllowance !== undefined && sites.length < ceiling) {
        report(
          program,
          `This file's reviewed post-hoc publication ceiling is ${String(ceiling)} but only ` +
            `${String(sites.length)} publication sites remain. Lower maxCalls in ` +
            "TASK_ENTITY_POSTHOC_PUBLICATION_ALLOWLIST, or remove the entry when none remain.",
        );
      }
    };

    return {
      Program(program) {
        collectImports(program);
        reportPosthocPublicationSites(program);
        walk(program, (node) => {
          if (node.type !== "CallExpression") return;
          const callee = unwrapAstExpression(node.callee);
          if (callee?.type !== "MemberExpression") return;
          const operation = memberPropertyName(callee);

          if (
            (operation === "insert" || operation === "update" || operation === "delete") &&
            node.arguments?.length > 0
          ) {
            const target = resolveTable(node.arguments[0]);
            if (target?.reason !== undefined) {
              if (isDatabaseReceiver(callee.object)) reportUnclassifiable(node, target.reason);
              return;
            }
            if (target?.other || target?.table === null || target?.table === undefined) return;
            if (isAllowlisted()) return;
            const payload = mutationPayload(node, operation);
            if (operation === "update" && target.table === "projects" && payload !== undefined) {
              const fields = objectKeys(payload);
              if (fields.reason === undefined && !fields.keys.has("autoResumeOnQuota")) return;
            }
            if (
              payload !== undefined &&
              !mutationPayloadIsLiteral(payload) &&
              !isInlineBoundaryCallback(node, boundaryWrappers, target.table)
            ) {
              reportUnclassifiable(node, "generic-mutation-map", target.table);
              return;
            }
            if (
              operation === "update" &&
              isProviderDispatchMetadataUpdate(node, filename, target.table)
            )
              return;
            if (
              operation === "update" &&
              target.table === "task_effects" &&
              isEffectLeaseOnlyUpdate(node)
            ) {
              return;
            }
            reportOwner(node, operation, target.table);
            return;
          }

          if (operation !== "execute" && operation !== "query") return;
          if (!isDatabaseReceiver(callee.object)) return;
          const statement = unwrapAstExpression(node.arguments?.[0]);
          if (!statement) return;
          if (
            statement.type === "ArrowFunctionExpression" ||
            statement.type === "FunctionExpression"
          )
            return;
          const inspected = inspectSqlStatement(statement);
          if (inspected.reason !== undefined) {
            reportUnclassifiable(node, inspected.reason);
            return;
          }
          const target = inspected.target;
          if (target === undefined || isRawEffectLeaseClaim(target)) return;
          reportOwner(node, "raw SQL mutation", target.table);
        });
      },
    };
  },
};

/**
 * The one module allowed to write `pending_agent_inputs`.
 *
 * Everything queued there is eventually typed into an agent's session, and the
 * transcript row for that delivery is a separate write. Keeping the insert in
 * one place is what makes "row and event, one transaction, or neither" a fact
 * rather than a convention — see `engine/pending-input-insert.ts`.
 */
const PENDING_INPUT_HELPER = /[\\/]server[\\/]engine[\\/]pending-input-insert\.ts$/;

const noPendingInputInsertOutsideHelper = {
  meta: {
    docs: {
      description:
        "pending_agent_inputs may only be inserted through insertPendingAgentInput, " +
        "which writes the row and its SystemInput in the same transaction",
    },
  },
  create(context) {
    const filename = context.filename ?? context.sourceCode.getFilename?.() ?? "";
    if (PENDING_INPUT_HELPER.test(filename)) return {};

    /** Local names that this file proved are the schema's pending-input table. */
    const tableNames = new Set();
    const namespaces = new Set();

    return {
      Program(program) {
        for (const statement of program.body ?? []) {
          if (statement.type !== "ImportDeclaration" || statement.source?.value !== SCHEMA_MODULE) {
            continue;
          }
          for (const specifier of statement.specifiers ?? []) {
            if (specifier.type === "ImportNamespaceSpecifier") {
              namespaces.add(specifier.local.name);
              continue;
            }
            if (specifier.type !== "ImportSpecifier") continue;
            const imported = specifier.imported?.name ?? specifier.imported?.value;
            if (imported === "pendingAgentInputs") tableNames.add(specifier.local.name);
          }
        }
      },
      CallExpression(node) {
        const callee = unwrapAstExpression(node.callee);
        if (callee?.type !== "MemberExpression") return;
        if (memberPropertyName(callee) !== "insert") return;
        const target = unwrapAstExpression(node.arguments?.[0]);
        if (target === undefined) return;
        const named =
          (target.type === "Identifier" && tableNames.has(target.name)) ||
          (target.type === "MemberExpression" &&
            memberPropertyName(target) === "pendingAgentInputs" &&
            target.object?.type === "Identifier" &&
            namespaces.has(target.object.name));
        if (!named) return;
        context.report({
          node,
          message:
            "Insert pending_agent_inputs through insertPendingAgentInput " +
            "(server/engine/pending-input-insert.ts). It writes the row and its SystemInput " +
            "with one transaction, so a queued input can never reach an agent without a " +
            "transcript row.",
        });
      },
    };
  },
};

/**
 * The emitted `SystemInput` has to leave its transaction.
 *
 * `insertPendingAgentInput` writes the row and the event together, but the
 * event is not on the wire yet: a client reconnects with
 * `?after=<maxStoredEventId>`, so a row nothing publishes falls below that
 * cursor and no viewer ever receives it. A call that asks for `emit` and then
 * throws the result away is exactly that bug, so the result has to be bound.
 */
const EVENT_RETURNING_INSERTERS = new Set([
  "insertPendingAgentInput",
  "reserveTaskInputReceiptPendingInput",
]);

function transcriptArgumentEmits(argument) {
  const transcript = unwrapAstExpression(argument);
  if (transcript?.type === "ConditionalExpression") {
    return (
      transcriptArgumentEmits(transcript.consequent) ||
      transcriptArgumentEmits(transcript.alternate)
    );
  }
  // A transcript passed by reference is decided by its caller; the sites that
  // hand one down thread the event out through their own parameter.
  if (transcript?.type !== "ObjectExpression") return false;
  return (transcript.properties ?? []).some(
    (property) =>
      property.type === "Property" && (property.key?.name ?? property.key?.value) === "emit",
  );
}

const noDiscardedPendingInputEvent = {
  meta: {
    docs: {
      description: "an emitted SystemInput must be bound so the caller can publish it after commit",
    },
  },
  create(context) {
    return {
      ExpressionStatement(node) {
        let expression = unwrapAstExpression(node.expression);
        if (expression?.type === "AwaitExpression")
          expression = unwrapAstExpression(expression.argument);
        if (expression?.type !== "CallExpression") return;
        const callee = unwrapAstExpression(expression.callee);
        const name =
          callee?.type === "Identifier"
            ? callee.name
            : callee?.type === "MemberExpression"
              ? memberPropertyName(callee)
              : undefined;
        if (name === undefined || !EVENT_RETURNING_INSERTERS.has(name)) return;
        // `insertPendingAgentInput(tx, values, transcript)` names it third;
        // `reserveTaskInputReceiptPendingInput(tx, input)` carries it as a
        // property of the one input object.
        const candidates = (expression.arguments ?? []).flatMap((argument) => {
          const unwrapped = unwrapAstExpression(argument);
          if (unwrapped?.type !== "ObjectExpression") return [unwrapped];
          const transcriptProperty = (unwrapped.properties ?? []).find(
            (property) =>
              property.type === "Property" &&
              (property.key?.name ?? property.key?.value) === "transcript",
          );
          return transcriptProperty ? [unwrapped, transcriptProperty.value] : [unwrapped];
        });
        if (!candidates.some((candidate) => transcriptArgumentEmits(candidate))) return;
        context.report({
          node,
          message:
            "This call emits a SystemInput and discards it. Bind the result and publish " +
            "`.event` once the transaction commits, or the transcript row never reaches a " +
            "client (reconnects resume at the last event id they stored).",
        });
      },
    };
  },
};

/** Each send function and the checked factory that alone may stand in for it in a test. */
const CHECKED_RUNTIME_COMMAND_FACTORIES = new Map([
  ["sendRuntimeCommand", "checkedRuntimeCommandMock"],
  ["sendCommandWithAck", "checkedCommandWithAckMock"],
]);

const propertyName = (node) =>
  node?.type === "Identifier"
    ? node.name
    : node?.type === "Literal" && typeof node.value === "string"
      ? node.value
      : undefined;

const checkedRuntimeCommandMock = {
  meta: {
    docs: {
      description:
        "A test that replaces `sendRuntimeCommand` or `sendCommandWithAck` must use the " +
        "checked mocks from tests/helpers/runtime-command-mocks.ts, which run the real wire " +
        "serialization in front of every implementation the test installs",
    },
  },
  create(context) {
    const message = (name) =>
      `Replace \`${name}\` with \`${CHECKED_RUNTIME_COMMAND_FACTORIES.get(name)}(...)\` from ` +
      "tests/helpers/runtime-command-mocks.ts. A plain `vi.fn` or function skips the real " +
      "`serializeControlPlaneMessage`, so an envelope the runtime would never receive (a " +
      "malformed command id, a bad field) passes here and throws only in production.";
    const checkProperty = (node) => {
      const name = node.computed ? undefined : propertyName(node.key);
      const factory = CHECKED_RUNTIME_COMMAND_FACTORIES.get(name);
      if (!factory) return;
      const value = node.value;
      // `{ sendRuntimeCommand: checkedRuntimeCommandMock(...) }`
      if (
        value.type === "CallExpression" &&
        value.callee.type === "Identifier" &&
        value.callee.name === factory
      ) {
        return;
      }
      // `{ sendRuntimeCommand: holder.sendRuntimeCommand }`: a hoisted holder
      // or the real module's export. The holder's own property is checked here
      // too, and the real function checks the envelope itself.
      if (
        value.type === "MemberExpression" &&
        !value.computed &&
        propertyName(value.property) === name
      ) {
        return;
      }
      context.report({ node, message: message(name) });
    };
    return {
      // Object literals only: a destructuring pattern names the function
      // without replacing it.
      ObjectExpression(object) {
        for (const node of object.properties) {
          if (node.type === "Property") checkProperty(node);
        }
      },
      CallExpression(node) {
        const callee = node.callee;
        if (
          callee.type !== "MemberExpression" ||
          callee.computed ||
          propertyName(callee.property) !== "spyOn" ||
          callee.object.type !== "Identifier" ||
          callee.object.name !== "vi"
        ) {
          return;
        }
        const name = propertyName(node.arguments[1]);
        if (!CHECKED_RUNTIME_COMMAND_FACTORIES.has(name)) return;
        context.report({
          node,
          message:
            `Use \`checkedSpyOn(module, "${name}")\` from tests/helpers/runtime-command-mocks.ts. ` +
            "A bare `vi.spyOn` lets a later `mockResolvedValue`/`mockImplementation` skip the " +
            "real `serializeControlPlaneMessage`.",
        });
      },
    };
  },
};

/** Joins that put their table into the FOR clause's default lock set. */
const JOIN_METHODS = new Set(["innerJoin", "leftJoin", "rightJoin", "fullJoin", "join"]);
const SQL_ALIAS_STOPWORDS = new Set([
  "where",
  "join",
  "inner",
  "left",
  "right",
  "full",
  "cross",
  "natural",
  "on",
  "using",
  "for",
  "limit",
  "order",
  "group",
  "having",
  "set",
  "returning",
  "union",
  "window",
]);

/** A literal FOR mode, directly or in either branch of a conditional. */
function locksForMode(node, mode) {
  const value = unwrapAstExpression(node);
  if (value?.type === "Literal") return value.value === mode;
  if (value?.type === "ConditionalExpression")
    return locksForMode(value.consequent, mode) || locksForMode(value.alternate, mode);
  return false;
}

function objectProperty(node, name) {
  const value = unwrapAstExpression(node);
  if (value?.type !== "ObjectExpression") return undefined;
  for (const property of value.properties ?? []) {
    if (property.type !== "Property" || property.computed) continue;
    const key = property.key?.type === "Identifier" ? property.key.name : property.key?.value;
    if (key === name) return property;
  }
  return undefined;
}

/** SQL text with `${tasks}` interpolations spelled out and every other one as `?`. */
function sqlTemplateText(quasi, isTaskTable) {
  return quasi.quasis
    .map((q, index) => {
      const text = q.value.cooked ?? q.value.raw;
      const expression = quasi.expressions?.[index];
      if (!expression) return text;
      return `${text}${isTaskTable(expression) ? "tasks" : "?"}`;
    })
    .join("");
}

/** A raw statement that locks `tasks` in the given mode, by name or alias. */
function sqlLocksTaskRowInMode(text, mode) {
  const names = new Set();
  const tablePattern = /\b(?:from|join)\s+"?tasks"?(?:\s+(?:as\s+)?"?([a-z_][a-z0-9_]*)"?)?/gi;
  let match;
  while ((match = tablePattern.exec(text)) !== null) {
    names.add("tasks");
    const alias = match[1]?.toLowerCase();
    if (alias && !SQL_ALIAS_STOPWORDS.has(alias)) names.add(alias);
  }
  if (names.size === 0) return false;
  const sqlMode = mode === "key share" ? "key\\s+share" : "update";
  const lockPattern = new RegExp(
    `\\bfor\\s+${sqlMode}\\b(?:\\s+of\\s+("?[a-z_][a-z0-9_]*"?(?:\\s*,\\s*"?[a-z_][a-z0-9_]*"?)*))?`,
    "gi",
  );
  while ((match = lockPattern.exec(text)) !== null) {
    if (!match[1]) return true;
    const targets = match[1].split(",").map((name) => name.trim().replace(/"/g, "").toLowerCase());
    if (targets.some((name) => names.has(name))) return true;
  }
  return false;
}

const TASK_ROW_LOCK_MESSAGE =
  "This locks a `tasks` row FOR UPDATE. FOR UPDATE conflicts with the KEY SHARE that a " +
  "foreign-key check on a goal child or any task-referencing insert takes, so a parent-first " +
  "locker and a child writer deadlock. Lock with `TASK_ROW_LOCK` from " +
  "`@/server/db/row-locks` (FOR NO KEY UPDATE). Only task deletion, retention and seeding " +
  "keep FOR UPDATE, behind an `oxlint-disable-next-line unc/no-task-row-for-update -- <reason>`.";

const TASK_KEY_SHARE_MESSAGE =
  "KEY SHARE is not a durable task owner lock; use TASK_ROW_LOCK. PostgreSQL can drop " +
  "a KEY SHARE granted during a concurrent non-key update's TOAST/new-page window. " +
  "Lock the task FOR NO KEY UPDATE before its dependent rows.";

const noTaskRowForUpdate = {
  meta: {
    docs: {
      description:
        "Non-deletion `tasks` row locks use FOR NO KEY UPDATE (`TASK_ROW_LOCK`) so " +
        "foreign-key KEY SHARE checks remain compatible and task ownership survives concurrent updates",
    },
  },
  create(context) {
    const taskTables = new Set(["tasks"]);
    const isTaskTable = (node) => {
      const value = unwrapAstExpression(node);
      return value?.type === "Identifier" && taskTables.has(value.name);
    };
    const forbiddenMode = (node) =>
      locksForMode(node, "key share")
        ? "key share"
        : locksForMode(node, "update")
          ? "update"
          : null;
    const report = (node, mode) =>
      context.report({
        node,
        message: mode === "key share" ? TASK_KEY_SHARE_MESSAGE : TASK_ROW_LOCK_MESSAGE,
      });
    const checkText = (node, text) => {
      if (!/\bfor\s+(?:update|key\s+share)\b/i.test(text)) return;
      for (const mode of ["update", "key share"]) {
        if (sqlLocksTaskRowInMode(text, mode)) report(node, mode);
      }
    };
    const namesTaskTable = (node) => {
      const value = unwrapAstExpression(node);
      if (value?.type === "ArrayExpression") return value.elements.some(namesTaskTable);
      if (value?.type === "ConditionalExpression")
        return namesTaskTable(value.consequent) || namesTaskTable(value.alternate);
      return isTaskTable(value);
    };
    const optionsLockTasks = (node, defaultLocksTasks) => {
      const value = unwrapAstExpression(node);
      if (value?.type === "ConditionalExpression")
        return (
          optionsLockTasks(value.consequent, defaultLocksTasks) ||
          optionsLockTasks(value.alternate, defaultLocksTasks)
        );
      const of = objectProperty(value, "of");
      return of ? namesTaskTable(of.value) : defaultLocksTasks;
    };
    return {
      VariableDeclarator(node) {
        const init = unwrapAstExpression(node.init);
        if (
          node.id?.type === "Identifier" &&
          init?.type === "CallExpression" &&
          init.callee?.type === "Identifier" &&
          init.callee.name === "alias" &&
          isTaskTable(init.arguments?.[0])
        )
          taskTables.add(node.id.name);
      },
      CallExpression(node) {
        const callee = node.callee;
        if (callee?.type !== "MemberExpression" || memberPropertyName(callee) !== "for") return;
        const mode = forbiddenMode(node.arguments?.[0]);
        if (!mode) return;
        let defaultLocksTasks = false;
        for (
          let current = unwrapAstExpression(callee.object);
          current?.type === "CallExpression" && current.callee?.type === "MemberExpression";
          current = unwrapAstExpression(current.callee.object)
        ) {
          const method = memberPropertyName(current.callee);
          if (
            (method === "from" || JOIN_METHODS.has(method)) &&
            isTaskTable(current.arguments?.[0])
          ) {
            defaultLocksTasks = true;
            break;
          }
        }
        if (optionsLockTasks(node.arguments?.[1], defaultLocksTasks)) report(callee.property, mode);
      },
      TaggedTemplateExpression(node) {
        if (isSqlTag(node.tag)) checkText(node, sqlTemplateText(node.quasi, isTaskTable));
      },
      TemplateLiteral(node) {
        if (node.parent?.type === "TaggedTemplateExpression") return;
        checkText(node, sqlTemplateText(node, isTaskTable));
      },
      Literal(node) {
        if (typeof node.value === "string") checkText(node, node.value);
      },
      ObjectExpression(node) {
        const table = objectProperty(node, "table");
        if (!table || !isTaskTable(table.value) || !objectProperty(node, "claimTokenColumn"))
          return;
        const rowLock = objectProperty(node, "rowLock");
        const mode = rowLock && forbiddenMode(rowLock.value);
        if (mode) report(rowLock, mode);
      },
    };
  },
};

const PARENT_FIRST_MESSAGE =
  "This locks more than one `tasks` row without parent-first order. Orchestration parents " +
  "(root collabs, then goals) lock before their children independent of ID format (a UUID parent " +
  "sorts after its ULID children), and every multi-row locker must share one total order, or " +
  "two of them deadlock. Order the lock with `.orderBy(...parentFirstTaskOrder)` or call " +
  "`lockTaskBatch` from `@/server/task-state/task-batch-locks`; raw SQL leads its ORDER BY " +
  "with `CASE WHEN kind = 'collab' AND parent_task_id IS NULL AND goal_task_id IS NULL THEN 0 " +
  "WHEN kind = 'goal' THEN 1 ELSE 2 END, id`. A set " +
  "that can never hold a parent keeps id order behind an " +
  "`oxlint-disable-next-line unc/parent-first-task-locks -- <reason>`.";

/**
 * Raw SQL parent-first order: the ORDER BY of the locking SELECT itself is the
 * canonical CASE, then ascending id, optionally followed by a LIMIT.
 */
const SQL_COLUMN_PREFIX = String.raw`(?:"?[a-z_][a-z0-9_]*"?\.)?`;
const PARENT_FIRST_RAW_ORDER_TAIL = new RegExp(
  String.raw`\border\s+by\s+case\s+when\s+${SQL_COLUMN_PREFIX}"?kind"?\s*=\s*'collab'\s+` +
    String.raw`and\s+${SQL_COLUMN_PREFIX}"?parent_task_id"?\s+is\s+null\s+` +
    String.raw`and\s+${SQL_COLUMN_PREFIX}"?goal_task_id"?\s+is\s+null\s+then\s+0\s+` +
    String.raw`when\s+${SQL_COLUMN_PREFIX}"?kind"?\s*=\s*'goal'\s+then\s+1\s+else\s+2\s+end\s*,\s*` +
    String.raw`${SQL_COLUMN_PREFIX}(?:"id"|id)(?:\s+asc)?(?:\s+limit\s+[^\s()]+)?\s*$`,
  "i",
);
const SQL_ROW_LOCK = /\bfor\s+(?:no\s+key\s+update|update|share|key\s+share)\b/gi;

/**
 * SQL with comments blanked (length preserved) and a per-character flag that is
 * false inside single-quoted literals, so structure scans ignore both.
 */
function sqlCodeView(text) {
  const chars = [...text];
  const code = Array.from({ length: chars.length }, () => true);
  for (let i = 0; i < chars.length; i += 1) {
    if (chars[i] === "-" && chars[i + 1] === "-") {
      for (; i < chars.length && chars[i] !== "\n"; i += 1) chars[i] = " ";
    } else if (chars[i] === "/" && chars[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      const end = close < 0 ? chars.length : close + 2;
      for (; i < end; i += 1) if (chars[i] !== "\n") chars[i] = " ";
      i -= 1;
    } else if (chars[i] === "'") {
      for (i += 1; i < chars.length; i += 1) {
        if (chars[i] === "'" && chars[i + 1] === "'") {
          code[i] = code[i + 1] = false;
          i += 1;
        } else if (chars[i] === "'") break;
        else code[i] = false;
      }
    }
  }
  return { text: chars.join(""), code };
}

/** Start of the SELECT that owns the lock clause at `end`: the nearest same-depth SELECT. */
function owningSelectStart(view, end) {
  const { text, code } = view;
  let depth = 0;
  for (let i = end - 1; i >= 0; i -= 1) {
    if (!code[i]) continue;
    const char = text[i];
    if (char === ")") depth += 1;
    else if (char === "(") {
      if (depth === 0) return i + 1;
      depth -= 1;
    } else if (
      depth === 0 &&
      /s/i.test(char) &&
      /^select\b/i.test(text.slice(i, i + 7)) &&
      !/[a-z0-9_]/i.test(text[i - 1] ?? " ")
    )
      return i;
  }
  return 0;
}

/** Every lock clause whose own SELECT reads `tasks` carries the canonical parent-first tail. */
function rawTaskLocksParentFirst(raw) {
  const view = sqlCodeView(raw);
  const { text, code } = view;
  for (const match of text.matchAll(SQL_ROW_LOCK)) {
    if (!code[match.index]) continue;
    const start = owningSelectStart(view, match.index);
    const statement = text.slice(start, match.index);
    const clause = text.slice(match.index).match(/^[^;)]*/)?.[0] ?? match[0];
    if (!sqlLocksTaskRows(statement + clause)) continue;
    if (!PARENT_FIRST_RAW_ORDER_TAIL.test(statement)) return false;
  }
  return true;
}

function sqlLocksTaskRows(text) {
  const names = new Set();
  const tablePattern = /\b(?:from|join)\s+"?tasks"?(?:\s+(?:as\s+)?"?([a-z_][a-z0-9_]*)"?)?/gi;
  let match;
  while ((match = tablePattern.exec(text)) !== null) {
    names.add("tasks");
    const alias = match[1]?.toLowerCase();
    if (alias && !SQL_ALIAS_STOPWORDS.has(alias)) names.add(alias);
  }
  if (names.size === 0) return false;
  const lockPattern =
    /\bfor\s+(?:no\s+key\s+update|update|share|key\s+share)\b(?:\s+of\s+("?[a-z_][a-z0-9_]*"?(?:\s*,\s*"?[a-z_][a-z0-9_]*"?)*))?/gi;
  while ((match = lockPattern.exec(text)) !== null) {
    if (!match[1]) return true;
    const targets = match[1].split(",").map((name) => name.trim().replace(/"/g, "").toLowerCase());
    if (targets.some((name) => names.has(name))) return true;
  }
  return false;
}

/** `tasks` columns that pick one row: the id, or the per-project number. */
const UNIQUE_TASK_KEYS = new Set(["id", "number"]);

const parentFirstTaskLocks = {
  meta: {
    docs: {
      description:
        "Statements locking several `tasks` rows order them parent-first (`parentFirstTaskOrder`) " +
        "so parent-child writers and batch lockers share one lock order",
    },
  },
  create(context) {
    const taskTables = new Set(["tasks"]);
    const isTaskTable = (node) => {
      const value = unwrapAstExpression(node);
      return value?.type === "Identifier" && taskTables.has(value.name);
    };
    const isTaskColumn = (node) => {
      const value = unwrapAstExpression(node);
      return value?.type === "MemberExpression" && isTaskTable(value.object);
    };
    const report = (node) => context.report({ node, message: PARENT_FIRST_MESSAGE });
    const callName = (node) =>
      node?.type === "CallExpression" && node.callee?.type === "Identifier"
        ? node.callee.name
        : undefined;
    /** The receiver chain of a `.for(...)` call, outermost first, when it locks `tasks`. */
    const taskLockChain = (node) => {
      const callee = node.callee;
      if (callee?.type !== "MemberExpression" || memberPropertyName(callee) !== "for") return null;
      const options = unwrapAstExpression(node.arguments?.[1]);
      const of = objectProperty(options, "of");
      if (of) {
        const list = unwrapAstExpression(of.value);
        const named =
          list?.type === "ArrayExpression"
            ? list.elements.some((element) => isTaskTable(element))
            : isTaskTable(list);
        if (!named) return null;
      }
      const chain = [];
      let locksTasks = false;
      for (
        let current = unwrapAstExpression(callee.object);
        current?.type === "CallExpression" && current.callee?.type === "MemberExpression";
        current = unwrapAstExpression(current.callee.object)
      ) {
        const method = memberPropertyName(current.callee);
        chain.push({ method, call: current });
        if ((method === "from" || JOIN_METHODS.has(method)) && isTaskTable(current.arguments?.[0]))
          locksTasks = true;
      }
      return locksTasks ? chain : null;
    };
    const wherePredicates = (chain) => chain.filter((link) => link.method === "where");
    const findCall = (links, test) => {
      let found;
      for (const link of links)
        for (const argument of link.call.arguments ?? [])
          walk(argument, (child) => {
            if (found) return false;
            if (isFunctionNode(child)) return false;
            if (test(child)) found = child;
            return undefined;
          });
      return found;
    };
    const columnKey = (node) => {
      const value = unwrapAstExpression(node);
      if (value?.type !== "MemberExpression") return undefined;
      const table = unwrapAstExpression(value.object);
      if (table?.type !== "Identifier") return undefined;
      return {
        table: taskTables.has(table.name) ? "tasks" : table.name,
        column: memberPropertyName(value),
      };
    };
    /** `eq(a, b)` calls reachable only through `and(...)`, never under `or` or `not`. */
    const conjunctiveEqs = (node, out = []) => {
      const value = unwrapAstExpression(node);
      if (callName(value) === "eq") out.push(value);
      else if (callName(value) === "and")
        for (const argument of value.arguments ?? []) conjunctiveEqs(argument, out);
      return out;
    };
    /**
     * Whether the chain pins `tasks` to one row: a conjunctive `where` equality on
     * a primary key (`id`, or `tasks.number`) or on any column, propagated through
     * join conditions that equate a joined table's `id` with a pinned column.
     */
    const singleTaskRow = (chain) => {
      const tables = new Set();
      const columns = new Set();
      const pin = (key) => {
        columns.add(`${key.table}.${key.column}`);
        if (key.column === "id" || (key.table === "tasks" && UNIQUE_TASK_KEYS.has(key.column)))
          tables.add(key.table);
      };
      for (const link of wherePredicates(chain))
        for (const call of conjunctiveEqs(link.call.arguments?.[0])) {
          const key = columnKey(call.arguments?.[0]);
          if (key) pin(key);
        }
      const joins = chain
        .filter((link) => JOIN_METHODS.has(link.method))
        .flatMap((link) => conjunctiveEqs(link.call.arguments?.[1]))
        .map((call) => [columnKey(call.arguments?.[0]), columnKey(call.arguments?.[1])])
        .filter(([left, right]) => left && right);
      const pinned = (key) => tables.has(key.table) || columns.has(`${key.table}.${key.column}`);
      for (let changed = true; changed;) {
        changed = false;
        for (const [left, right] of joins)
          for (const [target, source] of [
            [left, right],
            [right, left],
          ])
            if (target.column === "id" && !tables.has(target.table) && pinned(source)) {
              tables.add(target.table);
              changed = true;
            }
      }
      return tables.has("tasks");
    };
    const parentFirstOrdered = (chain) =>
      chain.some(
        (link) =>
          link.method === "orderBy" &&
          (link.call.arguments ?? []).some(
            (argument) =>
              argument.type === "SpreadElement" &&
              unwrapAstExpression(argument.argument)?.type === "Identifier" &&
              unwrapAstExpression(argument.argument).name === "parentFirstTaskOrder",
          ),
      );
    const loopBindings = (loop) => {
      const names = new Set();
      const left =
        loop.left?.type === "VariableDeclaration" ? loop.left.declarations[0]?.id : loop.left;
      if (left)
        walk(left, (child) => {
          if (child.type === "Identifier") names.add(child.name);
        });
      return names;
    };
    const checkText = (node, text) => {
      if (!/\bfor\s+(?:no\s+key\s+update|update|share|key\s+share)\b/i.test(text)) return;
      if (!sqlLocksTaskRows(text)) return;
      if (!/\bin\s*\(|=\s*any\s*\(/i.test(text)) return;
      if (rawTaskLocksParentFirst(text)) return;
      report(node);
    };
    return {
      VariableDeclarator(node) {
        const init = unwrapAstExpression(node.init);
        if (
          node.id?.type === "Identifier" &&
          init?.type === "CallExpression" &&
          init.callee?.type === "Identifier" &&
          init.callee.name === "alias" &&
          isTaskTable(init.arguments?.[0])
        )
          taskTables.add(node.id.name);
      },
      CallExpression(node) {
        const chain = taskLockChain(node);
        if (!chain) return;
        const singleRow = chain.some(
          (link) =>
            link.method === "limit" &&
            unwrapAstExpression(link.call.arguments?.[0])?.type === "Literal" &&
            unwrapAstExpression(link.call.arguments[0]).value === 1,
        );
        if (singleRow) return;
        if (singleTaskRow(chain)) return;
        if (!parentFirstOrdered(chain)) report(node.callee.property);
      },
      ForOfStatement(node) {
        const bindings = loopBindings(node);
        if (bindings.size === 0) return;
        walk(node.body, (child) => {
          if (isFunctionNode(child)) return false;
          if (child.type !== "CallExpression") return undefined;
          const chain = taskLockChain(child);
          if (!chain) return undefined;
          const perId = findCall(wherePredicates(chain), (candidate) => {
            if (
              callName(candidate) !== "eq" ||
              !isTaskColumn(candidate.arguments?.[0]) ||
              !UNIQUE_TASK_KEYS.has(memberPropertyName(unwrapAstExpression(candidate.arguments[0])))
            )
              return false;
            let usesBinding = false;
            walk(candidate.arguments?.[1] ?? {}, (part) => {
              if (part.type === "Identifier" && bindings.has(part.name)) usesBinding = true;
            });
            return usesBinding;
          });
          if (perId) report(child.callee.property);
          return undefined;
        });
      },
      TaggedTemplateExpression(node) {
        if (isSqlTag(node.tag)) checkText(node, sqlTemplateText(node.quasi, isTaskTable));
      },
      TemplateLiteral(node) {
        if (node.parent?.type === "TaggedTemplateExpression") return;
        checkText(node, sqlTemplateText(node, isTaskTable));
      },
      Literal(node) {
        if (typeof node.value === "string") checkText(node, node.value);
      },
    };
  },
};

// Each entry identifies an audited, cause-free application refusal.
const DOMAIN_REFUSAL_ERRORS = new Map([
  // Account authority compares the deletion marker after a successful account read.
  ["@/server/db/account-deletion-authority", new Set(["AccountDeletionStartedError"])],
  // Normal-work authority checks the deletion marker from a successful project read.
  ["@/server/db/normal-work-authority", new Set(["ProjectDeletionStartedError"])],
  // Coverage fences compare a successful read against the caller's witness.
  ["@/server/git/coverage-changed-error", new Set(["CoverageChangedError"])],
  // Ingress compares the observed installation binding after successful reads.
  ["@/server/git/github-app/installation-binding", new Set(["InstallationBindingChangedError"])],
  // Admission compares the key, owner, and generation from successful SQL.
  ["@/server/external-failure/types", new Set(["ExternalAdmissionSupersededError"])],
  // Routing refusals carry an eligibility decision.
  ["@/server/integrations/routing/settlement-errors", new Set(["RoutingRefusal"])],
  // Staged sender authorization rejects an ineligible actor decision.
  ["@/server/integrations/routing/source-channel", new Set(["StagedSenderIneligible"])],
  // Staged preview rejects a classified applicability or eligibility decision.
  ["@/server/integrations/routing/decision", new Set(["IneligibleStagedPreview"])],
  // Spawn failure recovery detects changed start ownership on a successful CAS/read.
  ["@/server/runtime/signals/spawn-failure", new Set(["SpawnFailedStartOwnerChangedError"])],
  // Handoff authority checks eligibility, links and tombstones without wrapping SQL failures.
  ["@/server/engine/handoff-authority", new Set(["HandoffRefusal"])],
  // Owner mutation conflicts are cause-free CAS mismatches or row refusals.
  [
    "@/server/task-state/owner-mutation-conflict-error",
    new Set(["TaskOwnerMutationConflictError"]),
  ],
  // Task-state revisions are compared by a cause-free domain check.
  ["@/server/task-state/errors", new Set(["StaleTaskStateRevisionError"])],
  // Effect arming checks successful SQL results and validates origin keys in memory.
  ["@/server/task-state/effects/arm", new Set(["EffectOriginConflictError"])],
  // Review exit checks the owner or missing RETURNING after successful SQL.
  ["@/server/engine/review", new Set(["ReviewExitStaleError"])],
  [
    "@/server/engine/code-target-launch",
    new Set([
      // Frozen repo comparisons or a cause-free ExecutionRepoUnavailableError yield this refusal.
      "CodeTargetRepositoryMismatchError",
    ]),
  ],
  // Document application reports typed conflict data from local stale-base checks.
  [
    "@/server/engine/results/document-application",
    new Set(["ResultDocumentProposalConflictError"]),
  ],
]);
// The owner mutation API directly re-exports this audited class; no barrel
// or other export from the module inherits its exemption.
const DOMAIN_REFUSAL_REEXPORTS = new Map([
  [
    "@/server/task-state/owner-mutations",
    new Map([
      ["TaskOwnerMutationConflictError", "@/server/task-state/owner-mutation-conflict-error"],
    ]),
  ],
]);
const BEST_EFFORT_SAVEPOINT_MODULE = "@/server/db/best-effort-savepoint";
// Pinned writer ports of known exports. Argument and parameter positions are zero-based.
const TX_CALLBACK_PROVIDERS = new Map([
  [
    "@/server/runtime/signals/ordered-state-apply",
    new Map([
      // The capacity seam supplies a Tx as mutate's context.tx.
      ["applyLiveAgentStateTransition", [{ argument: 4, property: "tx" }]],
      // The fenced writer supplies its handle to readAgent and to build's context.tx.
      ["applyFencedAgentProjection", [{ argument: 4 }, { argument: 5, property: "tx" }]],
    ]),
  ],
  [
    "@/server/runtime/signal-owner-rows",
    new Map([
      // fn receives the child transaction tracked by the receipt's owner rows.
      ["withRuntimeSignalOwnerSavepoint", [{ argument: 2 }]],
    ]),
  ],
  [
    "@/server/runtime/admission-db",
    new Map([
      // Admission attempts invoke run with their AppDbOrTx writer.
      ["withAdmissionTransaction", [{ argument: 2 }]],
    ]),
  ],
  [
    "@/server/runtime/completion-owner",
    new Map([
      // run receives the AppDbOrTx handle holding the completion owner locks.
      ["withCompletionOwner", [{ argument: 4 }]],
    ]),
  ],
  [
    "@/server/runtime/task-pause",
    new Map([
      // mutate receives the Tx holding the paused task's effect owner.
      ["runTaskPauseEffectTransaction", [{ argument: 2 }]],
    ]),
  ],
  [
    "@/server/task-state/card-publication",
    new Map([
      // mutate receives the Tx owning the task card's mutation and publication.
      ["commitTaskCardMutation", [{ argument: 2 }]],
      // The conditional mutation runs on the exact owner Tx.
      ["commitOptionalTaskCardMutation", [{ argument: 2 }]],
    ]),
  ],
  [
    "@/server/task-state/effects/settlement",
    new Map([
      // Each effect settlement passes its owner Tx first, followed by the effect row.
      ["settleEffectOwnerMutations", [{ argument: 2 }]],
      // The single effect adapter forwards mutate to the batch owner Tx.
      ["settleEffectOwnerMutation", [{ argument: 2 }]],
      // Effect execution passes the Tx holding its task owner locks to mutate.
      ["runEffectOwnerTransaction", [{ argument: 2 }]],
    ]),
  ],
  [
    "@/server/task-state/card-cursor-intents",
    new Map([
      // The collector runs each final check with the root transaction's Tx.
      ["registerRootFinalCheck", [{ argument: 1 }]],
    ]),
  ],
  [
    "@/server/notifications/notifications",
    new Map([
      // run receives the Tx whose successful commit flushes the accumulated publications.
      ["withNotificationPublicationTransaction", [{ argument: 1 }]],
      // Each retried terminal lease attempt supplies its own Tx to run.
      ["withTerminalLeaseNotificationTransaction", [{ argument: 1 }]],
    ]),
  ],
  [
    "@/server/engine/project-quota-policy",
    new Map([
      // mutate receives a Tx in both quota-policy branches.
      ["mutateProjectQuotaPolicy", [{ argument: 3 }]],
    ]),
  ],
  [
    BEST_EFFORT_SAVEPOINT_MODULE,
    new Map([
      // fn receives the isolated child Tx.
      ["bestEffortInSavepoint", [{ argument: 2 }]],
    ]),
  ],
]);

const SERVER_SOURCE = fileURLToPath(new URL("../src/server/", import.meta.url));
const HANDLE_TYPE_NAMES = new Set(["Tx", "AppDbOrTx"]);

function serverModule(filename) {
  const absolute = resolve(filename);
  return absolute.startsWith(SERVER_SOURCE)
    ? `@/server/${absolute.slice(SERVER_SOURCE.length).replace(/\.[cm]?[jt]s$/, "")}`
    : undefined;
}

function importedServerModule(source, filename) {
  if (typeof source !== "string") return undefined;
  // Driver, ORM and other package imports are never domain refusal authorities.
  if (source.startsWith("@/server/")) return source;
  if (source.startsWith(".")) return serverModule(resolve(dirname(filename), source));
  return undefined;
}

const importName = (specifier) => specifier.imported?.name ?? specifier.imported?.value;

function collectTxProviderBindings(program, bindingOf, symbolOrigin) {
  const handles = new Set();
  const contexts = new Map();
  const mark = (raw) => {
    const target = defaultedBinding(raw);
    const binding = target?.type === "Identifier" ? bindingOf(target) : undefined;
    if (binding) handles.add(binding);
  };
  walk(program, (node) => {
    if (node.type !== "CallExpression") return;
    const [source, name] = symbolOrigin(node.callee) ?? [];
    for (const { argument, parameter = 0, property } of TX_CALLBACK_PROVIDERS.get(source)?.get(
      name,
    ) ?? []) {
      const callback = unwrapAstExpression(node.arguments[argument]);
      if (!callback || !isFunctionNode(callback)) continue;
      const pattern = defaultedBinding(callback.params[parameter]);
      if (property === undefined) {
        mark(pattern);
        continue;
      }
      if (pattern?.type === "Identifier") {
        const binding = bindingOf(pattern);
        if (binding) {
          if (!contexts.has(binding)) contexts.set(binding, new Set());
          contexts.get(binding).add(property);
        }
        continue;
      }
      if (pattern?.type !== "ObjectPattern") continue;
      for (const field of pattern.properties) {
        if (objectPatternKey(field) === property) mark(field.value);
      }
    }
  });
  return { handles, contexts };
}

/** Find the last straight-line replacement of this context or writer property. */
function priorContextAssignment(binding, property, use) {
  let latest;
  let lastPossibleWrite = -1;
  for (const ref of binding.references) {
    const receiver = outerExpression(ref.identifier);
    const member = receiver.parent;
    const field = member?.object === receiver && memberPropertyName(member) === property;
    const target = field ? outerExpression(member) : receiver;
    const assignment = target.parent;
    if (
      assignment?.type !== "AssignmentExpression" ||
      assignment.left !== target ||
      assignment.range[1] > use.range[0]
    )
      continue;
    lastPossibleWrite = Math.max(lastPossibleWrite, assignment.range[0]);
    if (assignment.operator !== "=") continue;
    const statement = outerExpression(assignment).parent;
    const block = statement?.parent;
    if (statement?.type !== "ExpressionStatement" || block?.type !== "BlockStatement") continue;
    if (latest && latest.assignment.range[0] > assignment.range[0]) continue;
    // A preceding sibling executes before this use. A conditional branch or
    // deferred callback with unknown execution order keeps its writer provenance.
    for (let ancestor = use; ancestor && !isFunctionNode(ancestor); ancestor = ancestor.parent) {
      if (ancestor.parent === block) {
        if (statement.range[1] <= ancestor.range[0]) latest = { assignment, field };
        break;
      }
    }
  }
  return latest?.assignment.range[0] === lastPossibleWrite ? latest : undefined;
}

function transactionHandleResolver(bindingOf, transactionCallbacks, { handles, contexts }) {
  const active = new Set();

  const isHandleType = (raw) => {
    const type = raw?.type === "TSTypeAnnotation" ? raw.typeAnnotation : raw;
    if (!type) return false;
    if (type.type === "TSUnionType" || type.type === "TSIntersectionType") {
      return type.types.some(isHandleType);
    }
    if (type.type === "TSIndexedAccessType" || type.type === "TSTypeReference") {
      // A local alias may extract the callback parameter of AppDb["transaction"].
      let transactionParam = false;
      walk(type, (node) => {
        if (isTransactionIndexedAccess(node)) transactionParam = true;
      });
      if (transactionParam) return true;
    }
    if (type.typeName?.type !== "Identifier") return false;
    const binding = bindingOf(type.typeName);
    if (!binding?.defs.length) return HANDLE_TYPE_NAMES.has(type.typeName.name);
    return binding.defs.some(({ node }) => {
      if (node.type === "ImportSpecifier") return HANDLE_TYPE_NAMES.has(importName(node));
      if (node.type !== "TSTypeAliasDeclaration") return false;
      return (
        HANDLE_TYPE_NAMES.has(node.id.name) ||
        follow(binding, () => isHandleType(node.typeAnnotation))
      );
    });
  };

  function follow(binding, inspect) {
    if (active.has(binding)) return false;
    active.add(binding);
    const hit = inspect();
    active.delete(binding);
    return hit;
  }

  const matchLocalType = (raw, match) => {
    const type = raw?.type === "TSTypeAnnotation" ? raw.typeAnnotation : raw;
    if (!type) return false;
    if (match(type)) return true;
    if (type.type === "TSUnionType" || type.type === "TSIntersectionType") {
      return type.types.some((member) => matchLocalType(member, match));
    }
    if (type.type !== "TSTypeReference" || type.typeName.type !== "Identifier") return false;
    const alias = bindingOf(type.typeName);
    return (
      alias &&
      follow(alias, () =>
        alias.defs.some(
          ({ node }) =>
            node.type === "TSTypeAliasDeclaration" && matchLocalType(node.typeAnnotation, match),
        ),
      )
    );
  };

  // Contextual types are available for direct calls to a locally declared
  // function and for callbacks assigned to an explicitly typed variable.
  const contextualCallbackType = (fn) => {
    const parent = fn.parent;
    if (parent?.type === "VariableDeclarator" && parent.init === fn) {
      return parent.id.typeAnnotation;
    }
    if (parent?.type !== "CallExpression") return undefined;
    const index = parent.arguments.indexOf(fn);
    const callee = unwrapAstExpression(parent.callee);
    if (index === -1 || callee.type !== "Identifier") return undefined;
    const binding = bindingOf(callee);
    if (
      binding?.defs.length !== 1 ||
      binding.references.some((ref) => ref.isWrite() && !ref.init)
    ) {
      return undefined;
    }
    const { node } = binding.defs[0];
    if (node.type === "TSDeclareFunction" || node.type === "FunctionDeclaration") {
      return node.params[index]?.typeAnnotation;
    }
    if (node.type === "VariableDeclarator") {
      const init = unwrapAstExpression(node.init);
      if (init && isFunctionNode(init)) return init.params[index]?.typeAnnotation;
    }
    return undefined;
  };

  const destructuredHandle = (name) => {
    const target =
      name.parent?.type === "AssignmentPattern" && name.parent.left === name ? name.parent : name;
    const property = target.parent;
    const key = objectPatternKey(property);
    if (key === undefined || property.value !== target) return false;
    const pattern = property.parent;
    const matchProperty = (annotation) =>
      matchLocalType(
        annotation,
        (type) =>
          type.type === "TSTypeLiteral" &&
          type.members.some(
            (member) =>
              member.type === "TSPropertySignature" &&
              (!member.computed || member.key.type === "Literal") &&
              propertyName(member.key) === key &&
              isHandleType(member.typeAnnotation),
          ),
      );
    if (pattern.typeAnnotation) return matchProperty(pattern.typeAnnotation);
    const param = pattern.parent?.type === "AssignmentPattern" ? pattern.parent : pattern;
    const fn = param.parent;
    if (!fn || !isFunctionNode(fn)) return false;
    const index = fn.params.indexOf(param);
    if (index === -1) return false;
    return matchLocalType(
      contextualCallbackType(fn),
      (type) => type.type === "TSFunctionType" && matchProperty(type.params[index]?.typeAnnotation),
    );
  };

  const isHandle = (value) => {
    if (!value) return false;
    if (value.type === "TSAsExpression" || value.type === "TSTypeAssertion") {
      return isHandleType(value.typeAnnotation) || isHandle(value.expression);
    }
    if (
      value.type === "TSNonNullExpression" ||
      value.type === "ChainExpression" ||
      value.type === "TSSatisfiesExpression"
    ) {
      return isHandle(value.expression);
    }
    if (value.type === "ConditionalExpression") {
      return isHandle(value.consequent) || isHandle(value.alternate);
    }
    if (value.type === "LogicalExpression" && ["??", "||", "&&"].includes(value.operator)) {
      return (value.operator !== "&&" && isHandle(value.left)) || isHandle(value.right);
    }
    if (value.type === "MemberExpression") {
      const receiver = unwrapAstExpression(value.object);
      const context = receiver?.type === "Identifier" && bindingOf(receiver);
      const property = memberPropertyName(value);
      if (!contexts.get(context)?.has(property)) return false;
      const replacement = priorContextAssignment(context, property, value);
      if (!replacement) return true;
      const next = unwrapAstExpression(replacement.assignment.right);
      if (replacement.field) return isHandle(replacement.assignment.right);
      if (next?.type === "Identifier" && bindingOf(next) === context) return true;
      return (
        next?.type === "ObjectExpression" &&
        next.properties.some(
          (field) =>
            field.type === "Property" &&
            propertyName(field.key) === property &&
            (!field.computed || field.key.type === "Literal") &&
            isHandle(field.value),
        )
      );
    }
    const binding = value.type === "Identifier" && bindingOf(value);
    if (!binding) return false;
    if (handles.has(binding)) return true;
    if (active.has(binding)) return false;
    const hit = follow(
      binding,
      () =>
        binding.defs.some(({ node, name }) => {
          if (isHandleType(name.typeAnnotation) || destructuredHandle(name)) return true;
          if (node.type === "VariableDeclarator" && node.id === name && isHandle(node.init))
            return true;
          return (
            isFunctionNode(node) &&
            defaultedBinding(node.params[0]) === name &&
            transactionCallbacks.has(node)
          );
        }) ||
        binding.references.some((ref) => ref.isWrite() && !ref.init && isHandle(ref.writeExpr)),
    );
    // A failed path can mean it hit an in-progress binding in an alias cycle.
    if (hit) handles.add(binding);
    return hit;
  };
  return isHandle;
}

const NEXT_STATEMENT = 1;
const SWALLOWS = 2;

/**
 * Follow the paths on which the exception is NOT an audited refusal. Every
 * such path must throw or reject; a return, break, continue or fallthrough
 * means a SQL failure could still escape the handler as success.
 */
function handlerMaySwallow(body, error, bindingOf, isDomainRefusal, isAsync) {
  const original = error?.type === "Identifier" ? bindingOf(error) : undefined;
  const stableError = original && !original.references.some((ref) => ref.isWrite());

  const condition = (raw) => {
    const test = unwrapAstExpression(raw);
    if (test.type === "Literal" && typeof test.value === "boolean") return test.value;
    if (test.type === "UnaryExpression" && test.operator === "!") {
      const inner = condition(test.argument);
      return inner === undefined ? undefined : !inner;
    }
    if (test.type === "LogicalExpression") {
      const left = condition(test.left);
      const right = condition(test.right);
      if (test.operator === "&&") {
        if (left === false || right === false) return false;
        if (left === true && right === true) return true;
      }
      if (test.operator === "||") {
        if (left === true || right === true) return true;
        if (left === false && right === false) return false;
      }
    }
    if (
      stableError &&
      test.type === "BinaryExpression" &&
      test.operator === "instanceof" &&
      bindingOf(unwrapAstExpression(test.left)) === original &&
      isDomainRefusal(test.right)
    )
      return false;
    return undefined;
  };

  const branch = (test, yes, no) => {
    const value = condition(test);
    return (value !== false ? yes() : 0) | (value !== true ? no() : 0);
  };

  const returned = (raw) => {
    const value = unwrapAstExpression(raw);
    if (value?.type === "AwaitExpression") return returned(value.argument);
    if (value?.type === "ConditionalExpression") {
      return branch(
        value.test,
        () => returned(value.consequent),
        () => returned(value.alternate),
      );
    }
    if (value?.type !== "CallExpression" || value.optional) return SWALLOWS;
    const callee = unwrapAstExpression(value.callee);
    if (memberPropertyName(callee) !== "reject" || callee.optional) return SWALLOWS;
    const receiver = unwrapAstExpression(callee.object);
    return receiver?.name === "Promise" && !bindingOf(receiver)?.defs.length ? 0 : SWALLOWS;
  };

  const statement = (node) => {
    switch (node.type) {
      case "BlockStatement": {
        let flow = NEXT_STATEMENT;
        for (const child of node.body) {
          if (!(flow & NEXT_STATEMENT)) break;
          flow = (flow & SWALLOWS) | statement(child);
        }
        return flow;
      }
      case "IfStatement":
        return branch(
          node.test,
          () => statement(node.consequent),
          () => (node.alternate ? statement(node.alternate) : NEXT_STATEMENT),
        );
      case "ThrowStatement":
        return 0;
      case "ReturnStatement":
        return returned(node.argument);
      case "ExpressionStatement": {
        const expr = unwrapAstExpression(node.expression);
        return isAsync && expr.type === "AwaitExpression" && !returned(expr) ? 0 : NEXT_STATEMENT;
      }
      case "BreakStatement":
      case "ContinueStatement":
        return SWALLOWS;
      default:
        // Do not infer termination from loops/switch/try. An early exit in
        // one can bypass a later throw, so do not certify such a handler.
        return containsNode(node, (inside) =>
          ["ReturnStatement", "BreakStatement", "ContinueStatement"].includes(inside.type),
        )
          ? NEXT_STATEMENT | SWALLOWS
          : NEXT_STATEMENT;
    }
  };
  return body.type === "BlockStatement" ? statement(body) !== 0 : returned(body) !== 0;
}

/** Skip deferred bodies; their own catches are still checked by the visitor. */
function containsNode(node, test) {
  if (!node || isFunctionNode(node)) return false;
  return test(node) || children(node).some((child) => containsNode(child, test));
}

const noSwallowedTxCatch = {
  meta: {
    docs: {
      description:
        "Do not swallow a potentially transaction-aborting error on a transaction handle.",
    },
  },
  create(context) {
    if (!context.sourceCode.text.includes("catch")) return {};
    return {
      Program(program) {
        const filename = context.filename ?? context.sourceCode.getFilename();
        const bindingOf = identifierBindings(context.sourceCode.scopeManager);
        const transactionCallbacks = collectTransactionCallbacks(program);

        const symbolOrigin = (raw, seen = new Set()) => {
          const value = unwrapAstExpression(raw);
          const binding = value?.type === "Identifier" && bindingOf(value);
          if (!binding || seen.has(binding) || binding.defs.length !== 1) return undefined;
          if (binding.references.some((ref) => ref.isWrite() && !ref.init)) return undefined;
          seen.add(binding);
          const { node } = binding.defs[0];
          if (node.type === "ImportSpecifier") {
            if (node.importKind === "type" || node.parent?.importKind === "type") return undefined;
            return [importedServerModule(node.parent?.source?.value, filename), importName(node)];
          }
          if (node.type === "VariableDeclarator") return symbolOrigin(node.init, seen);
          const declaration = node.parent?.type === "ExportNamedDeclaration" ? node.parent : node;
          if (
            declaration.parent?.type === "Program" &&
            (node.type === "ClassDeclaration" || node.type === "FunctionDeclaration")
          )
            return [serverModule(filename), node.id?.name];
          return undefined;
        };

        const isDomainRefusal = (expr) => {
          const [source, name] = symbolOrigin(expr) ?? [];
          const declaringSource = DOMAIN_REFUSAL_REEXPORTS.get(source)?.get(name) ?? source;
          return DOMAIN_REFUSAL_ERRORS.get(declaringSource)?.has(name) ?? false;
        };
        const isSavepointHelper = (expr) => {
          const [source, name] = symbolOrigin(expr) ?? [];
          return source === BEST_EFFORT_SAVEPOINT_MODULE && name === "bestEffortInSavepoint";
        };
        const isHandle = transactionHandleResolver(
          bindingOf,
          transactionCallbacks,
          collectTxProviderBindings(program, bindingOf, symbolOrigin),
        );

        const isHandleArgument = (raw) => {
          const node = unwrapAstExpression(raw);
          return (
            isHandle(raw) ||
            (node?.type === "ObjectExpression" &&
              node.properties.some((field) =>
                isHandleArgument(field.type === "SpreadElement" ? field.argument : field.value),
              ))
          );
        };
        const isHandleReceiver = (raw) => {
          const node = unwrapAstExpression(raw);
          return (
            isHandle(raw) || (node?.type === "MemberExpression" && isHandleReceiver(node.object))
          );
        };
        const touchesTx = (node) =>
          containsNode(node, (call) => {
            if (call.type !== "CallExpression") return false;
            const callee = unwrapAstExpression(call.callee);
            if (memberPropertyName(callee) === "transaction" || isSavepointHelper(callee))
              return false;
            return (
              (callee.type === "MemberExpression" && isHandleReceiver(callee.object)) ||
              call.arguments.some(isHandleArgument)
            );
          });

        const check = (protectedBody, handler, reportAt) => {
          const error = handler.type === "CatchClause" ? handler.param : handler.params[0];
          if (
            !touchesTx(protectedBody) ||
            !handlerMaySwallow(handler.body, error, bindingOf, isDomainRefusal, handler.async)
          )
            return;
          context.report({
            node: reportAt,
            message:
              "A caught SQL error can leave this transaction aborted. Rethrow it, " +
              "run the optional work after commit, or isolate it in bestEffortInSavepoint.",
          });
        };

        walk(program, (node) => {
          if (node.type === "TryStatement" && node.handler) {
            check(node.block, node.handler, node.handler);
          }
          if (node.type !== "CallExpression") return;
          const callee = unwrapAstExpression(node.callee);
          if (memberPropertyName(callee) !== "catch") return;
          const handler = unwrapAstExpression(node.arguments[0]);
          if (handler && isFunctionNode(handler)) check(callee.object, handler, callee.property);
        });
      },
    };
  },
};

const LAZY_COMPONENT_MODULE = fileURLToPath(
  new URL("../src/components/lazy-component", import.meta.url),
);

function isLazyComponentBinding(binding, filename) {
  if (binding?.defs.length !== 1) return false;
  const { node } = binding.defs[0];
  if (node.type !== "ImportSpecifier" || importName(node) !== "lazyComponent") return false;
  if (node.importKind === "type" || node.parent.importKind === "type") return false;
  const source = node.parent.source.value;
  return (
    source === "@/components/lazy-component" ||
    (source.startsWith(".") &&
      resolve(dirname(filename), source).replace(/\.tsx$/, "") === LAZY_COMPONENT_MODULE)
  );
}

function isThenExportSelection(member) {
  if (member?.type !== "MemberExpression" || member.computed || member.optional) return false;
  const call = member.parent;
  if (
    member.property.name !== "then" ||
    call?.type !== "CallExpression" ||
    call.callee !== member ||
    call.optional ||
    call.arguments.length !== 1
  ) {
    return false;
  }
  const [select] = call.arguments;
  if (select.type !== "ArrowFunctionExpression" || select.async || select.params.length !== 1) {
    return false;
  }
  const [module] = select.params;
  const { body } = select;
  return (
    module.type === "Identifier" &&
    body.type === "MemberExpression" &&
    !body.computed &&
    !body.optional &&
    body.object.type === "Identifier" &&
    body.object.name === module.name &&
    body.property.type === "Identifier"
  );
}

function clientLoaderMatcher(context, program) {
  if (program.body[0]?.directive !== "use client") return () => false;
  let bindingOf;
  return (node) => {
    if (node.source.type !== "Literal" || typeof node.source.value !== "string") return false;
    let result = node;
    if (node.parent?.object === node && isThenExportSelection(node.parent)) {
      result = node.parent.parent;
    }
    const loader = result.parent;
    if (loader?.type !== "ArrowFunctionExpression" || loader.body !== result) return false;
    const call = loader.parent;
    if (
      call?.type !== "CallExpression" ||
      call.optional ||
      call.arguments[0] !== loader ||
      call.callee.type !== "Identifier"
    ) {
      return false;
    }
    bindingOf ??= identifierBindings(context.sourceCode.scopeManager);
    return isLazyComponentBinding(bindingOf(call.callee), context.filename);
  };
}

const noRuntimeDynamicImport = {
  meta: {
    docs: { description: "Use static imports outside client lazyComponent loaders" },
  },
  create(context) {
    let isClientLoader;
    return {
      Program(program) {
        isClientLoader = clientLoaderMatcher(context, program);
      },
      ImportExpression(node) {
        if (isClientLoader(node)) return;
        context.report({
          node,
          message:
            "Use a static import. Break module evaluation cycles by moving shared values into a leaf module. " +
            "If the import must stay lazy, put `// oxlint-disable-next-line unc/no-runtime-dynamic-import -- <reason>` above it.",
        });
      },
    };
  },
};

const DIRECTIVE = /^\s*(?:oxlint|eslint)-(disable-next-line|disable-line|disable|enable)(?=\s|$)/u;
const IMPORT_RULE_NAME = "no-runtime-dynamic-import";

const dynamicImportExemption = {
  meta: {
    docs: { description: "Require a reason and line scope for dynamic import exemptions" },
  },
  create(context) {
    const importsByLine = new Map();
    let isClientLoader;
    const report = (comment) =>
      context.report({
        loc: comment.loc,
        message:
          "Exempt an import with `// oxlint-disable-next-line unc/no-runtime-dynamic-import -- <reason>` " +
          "or the equivalent same-line directive. Use a one-line comment with the rule name and a non-empty reason, one import per exemption.",
      });

    return {
      Program(program) {
        isClientLoader = clientLoaderMatcher(context, program);
      },
      ImportExpression(node) {
        if (isClientLoader(node)) return;
        const line = node.loc.start.line;
        importsByLine.set(line, (importsByLine.get(line) ?? 0) + 1);
      },
      "Program:exit"() {
        for (const comment of context.sourceCode.getAllComments()) {
          const directive = DIRECTIVE.exec(comment.value);
          if (!directive) continue;
          const [label, kind] = directive;
          const nextLine = kind === "disable-next-line";
          const { start, end } = comment.loc;
          const multiline = start.line !== end.line;
          const coveredLine = nextLine ? end.line + 1 : start.line;
          const coveredImports = importsByLine.get(coveredLine) ?? 0;
          const body = comment.value.slice(label.length);
          // Oxlint can suppress a diagnostic even if the separator has no surrounding spaces.
          const separator = body.indexOf("--");
          const names = (separator < 0 ? body : body.slice(0, separator))
            .split(/[\s,]+/u)
            .filter(Boolean);
          if (names.includes(`unc/${IMPORT_RULE_NAME}`) || names.includes(IMPORT_RULE_NAME)) {
            const hasReason =
              separator > 0 &&
              body.slice(separator - 1).startsWith(" -- ") &&
              body.slice(separator + 3).trim().length > 0;
            if (
              multiline ||
              (!nextLine && kind !== "disable-line") ||
              !hasReason ||
              coveredImports > 1
            ) {
              report(comment);
            }
          } else if (nextLine && names.length === 0) {
            // For a multiline block, oxlint also suppresses imports after the closing */.
            if (coveredImports > 0 || (multiline && importsByLine.has(end.line))) report(comment);
          }
        }
      },
    };
  },
};

/** Binds the visitor keys `children()` walks before the rule's own `create`. */
const withVisitorKeys = (rule) => ({
  ...rule,
  create(context) {
    visitorKeys ??= context.sourceCode.visitorKeys ?? null;
    return rule.create(context);
  },
});

const rules = {
  "no-internal-refs-in-comments": noInternalRefsInComments,
  "no-runtime-dynamic-import": noRuntimeDynamicImport,
  "dynamic-import-exemption": dynamicImportExemption,
  "no-unrestored-test-ddl": noUnrestoredTestDdl,
  "no-single-connection-query-concurrency": noSingleConnectionQueryConcurrency,
  "no-swallowed-tx-catch": noSwallowedTxCatch,
  "no-untruncated-sql-now": noUntruncatedSqlNow,
  "no-owner-write-outside-task-boundary": noOwnerWriteOutsideTaskBoundary,
  "no-pending-input-insert-outside-helper": noPendingInputInsertOutsideHelper,
  "no-discarded-pending-input-event": noDiscardedPendingInputEvent,
  "checked-runtime-command-mock": checkedRuntimeCommandMock,
  "no-task-row-for-update": noTaskRowForUpdate,
  "parent-first-task-locks": parentFirstTaskLocks,
};

export default {
  meta: { name: "unc" },
  rules: Object.fromEntries(
    Object.entries(rules).map(([name, rule]) => [name, withVisitorKeys(rule)]),
  ),
};
