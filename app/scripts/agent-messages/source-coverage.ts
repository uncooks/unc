import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "@typescript/typescript6";
import type { Group } from "./types";

/** Deliberately bounded inventory of text delivery boundaries, not all prose producers. */
export const DELIVERY_SINKS: Readonly<Record<string, readonly string[]>> = {
  "server/runtime/commands.ts": ["sendInputCommand", "ptyInputCommand", "spawnAgentCommand"],
  "server/engine/delivery.ts": ["deliverOrQueueToAgent", "reserveRevivedTargetInputInTransaction"],
  "server/engine/pending-input-insert.ts": ["insertPendingAgentInput"],
  "server/engine/messages/assignments.ts": ["buildTaskAssignment"],
  "server/engine/lifecycle.ts": ["buildCoordinatorInitialPrompt", "buildInitialPrompt"],
  "server/mcp/register-tools.ts": ["plainText"],
  "server/mcp/runtime-materialization.ts": ["RuntimeMaterializationBuilder"],
};
export interface ProductionSource {
  file: string;
  text: string;
}
export function readProductionSources(
  root = path.join(import.meta.dirname, "../../src"),
): ProductionSource[] {
  const sources: ProductionSource[] = [];
  function walk(directory: string) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (/\.tsx?$/.test(entry.name))
        sources.push({
          file: path.relative(root, file).replaceAll(path.sep, "/"),
          text: readFileSync(file, "utf8"),
        });
    }
  }
  walk(root);
  return sources;
}
function moduleFile(
  importer: string,
  specifier: string,
  known: ReadonlySet<string>,
): string | null {
  const base = specifier.startsWith("@/")
    ? specifier.slice(2)
    : specifier.startsWith(".")
      ? path.posix.normalize(path.posix.join(path.posix.dirname(importer), specifier))
      : null;
  if (base === null) return null;
  return (
    [
      base,
      `${base}.ts`,
      `${base}.tsx`,
      `${base}/index.ts`,
      base.replace(/\.m?js$/, ".ts"),
      base.replace(/\.jsx$/, ".tsx"),
    ].find((file) => known.has(file)) ?? null
  );
}

/** Resolve registered sinks through static imports and re-exports, including aliases/namespaces. */
export function discoverSinkConsumers(sources: readonly ProductionSource[]): Map<string, string[]> {
  const known = new Set([...sources.map((source) => source.file), ...Object.keys(DELIVERY_SINKS)]);
  const exports = new Map(
    Object.entries(DELIVERY_SINKS).map(([file, names]) => [file, new Set(names)]),
  );
  const parsed = sources.map((source) => ({
    ...source,
    ast: ts.createSourceFile(
      source.file,
      source.text,
      ts.ScriptTarget.Latest,
      true,
      source.file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    ),
  }));
  let changed = true;
  while (changed) {
    changed = false;
    for (const source of parsed) {
      const local = new Set<string>();
      for (const node of source.ast.statements) {
        if (
          !ts.isImportDeclaration(node) ||
          !ts.isStringLiteral(node.moduleSpecifier) ||
          node.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword
        )
          continue;
        const target = moduleFile(source.file, node.moduleSpecifier.text, known),
          names = target ? exports.get(target) : undefined;
        const bindings = node.importClause?.namedBindings;
        if (!names || !bindings) continue;
        if (ts.isNamespaceImport(bindings)) local.add(bindings.name.text);
        else
          for (const element of bindings.elements)
            if (!element.isTypeOnly && names.has((element.propertyName ?? element.name).text))
              local.add(element.name.text);
      }
      for (const node of source.ast.statements) {
        if (!ts.isExportDeclaration(node) || node.isTypeOnly) continue;
        const target =
          node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)
            ? moduleFile(source.file, node.moduleSpecifier.text, known)
            : null;
        const names = target ? exports.get(target) : node.moduleSpecifier ? undefined : local;
        if (!names?.size) continue;
        const own = exports.get(source.file) ?? new Set<string>();
        const additions = !node.exportClause
          ? [...names]
          : ts.isNamedExports(node.exportClause)
            ? node.exportClause.elements
                .filter(
                  (element) =>
                    !element.isTypeOnly && names.has((element.propertyName ?? element.name).text),
                )
                .map((element) => element.name.text)
            : [node.exportClause.name.text];
        for (const name of additions)
          if (!own.has(name)) {
            own.add(name);
            changed = true;
          }
        exports.set(source.file, own);
      }
    }
  }
  const consumers = new Map<string, string[]>();
  for (const source of parsed) {
    const used = new Set<string>();
    for (const node of source.ast.statements) {
      if (
        !ts.isImportDeclaration(node) ||
        !ts.isStringLiteral(node.moduleSpecifier) ||
        node.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword
      )
        continue;
      const target = moduleFile(source.file, node.moduleSpecifier.text, known),
        names = target ? exports.get(target) : undefined;
      if (!names || !target) continue;
      const bindings = node.importClause?.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings))
        for (const name of names) used.add(`${target}#${name}`);
      else if (bindings && ts.isNamedImports(bindings))
        for (const element of bindings.elements) {
          const name = (element.propertyName ?? element.name).text;
          if (!element.isTypeOnly && names.has(name)) used.add(`${target}#${name}`);
        }
    }
    function visit(node: ts.Node) {
      if (
        ts.isCallExpression(node) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === "require"))
      ) {
        const specifier = node.arguments[0];
        if (specifier && ts.isStringLiteral(specifier)) {
          const target = moduleFile(source.file, specifier.text, known);
          if (target) for (const name of exports.get(target) ?? []) used.add(`${target}#${name}`);
        }
      }
      let value: ts.Expression | undefined = ts.isPropertyAssignment(node)
        ? node.initializer
        : undefined;
      while (
        value &&
        (ts.isAsExpression(value) ||
          ts.isSatisfiesExpression(value) ||
          ts.isParenthesizedExpression(value))
      )
        value = value.expression;
      if (ts.isPropertyAssignment(node) && value && ts.isStringLiteral(value)) {
        const key =
          ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) ? node.name.text : "";
        if (
          (key === "kind" && value.text === "runtime_input") ||
          (key === "type" && ["SendInput", "PtyInput", "SpawnAgent"].includes(value.text))
        )
          used.add(`runtime-command#${value.text}`);
      }
      ts.forEachChild(node, visit);
    }
    visit(source.ast);
    if (used.size) consumers.set(source.file, [...used].sort());
  }
  return consumers;
}

/** Pass-through consumers, test fixtures, and non-catalogue MCP response families. */
export const EXCLUDED_SINK_SOURCES: Readonly<Record<string, string>> = {
  "server/engine/input-transport.ts":
    "The dynamic import of delivery only clears a pending input dispatch claim. Transport settles already-rendered input and authors no messages.",
  "server/engine/bridge-input.ts":
    "Queue adapter for caller-composed ask_child question/answer payloads; no prose construction.",
  "server/engine/collab-child-tools.ts":
    "Forwards caller-authored request_changes assignments unchanged; operation receipts/refusals are outside the inline-response inventory.",
  "server/mcp/tools/documents.ts":
    "Document read/diff payloads and operation receipts, not an agent instruction delivery source.",
  "server/mcp/tools/manager.ts":
    "Manager query/action MCP responses, outside the message catalogue's inline-response inventory.",
  "server/mcp/tools/memory.ts":
    "Memory data and CRUD receipts/refusals, outside agent-message prose inventory.",
  "server/mcp/tools/loops.ts":
    "Manager loop listings and publication receipts, outside agent-message prose inventory.",
  "server/mcp/tools/todos.ts":
    "Todo operation receipts and listings; todo delivery/read substitution has separate catalogue coverage.",
  "server/mcp/tools/uncover.ts": "Inline external query results and operation receipts/refusals.",
  "server/runtime/commands.ts":
    "Protocol envelope constructors only; callers supply input and initial-prompt text.",
  "server/task-state/effects/routing.ts":
    "Runtime-input effect forwarding; frozen text is composed by registered producers.",
  "server/task-state/plan-approval-owners.ts":
    "Queue adapter for caller-supplied approval notice payloads; no prose construction.",
  "server/trpc/routers/e2e.ts":
    "E2E-only fixture plumbing stages caller-supplied text and exercises production delivery without composing agent prose.",
  "server/ui/connection.ts": "Raw human terminal input, not server-authored message text.",
};
/** Additional composition sources whose samples live in formatter or delivery-boundary entries. */
export const COVERED_SINK_SOURCES: Readonly<Record<string, string>> = {
  "server/engine/task-pause.ts":
    "Resume queues the RESUME_CONTINUE_NUDGE sentinel, or GOALIE_RESUME_CONTINUE_NUDGE for a goal coordinator, both sampled by the nudge catalogue.",
  "server/engine/dream-input.ts":
    "Queues the memory-review prompt already sampled in memory groups.",
  "server/engine/idle-agent-park.ts":
    "Resume and system-notice inputs use the sentinel/nudge fixtures.",
  "server/engine/lost-runtime-commands.ts":
    "Recovery forwards the resume-continue sentinel fixture.",
  "server/engine/memory/repair-coordinator.ts":
    "Initial prompt and memory conflict notices are sampled in spawn/memory sections.",
  "server/engine/results/provider-document-application.ts":
    "Uses formatFollowupHeader from assignment/session framing.",
  "server/engine/validation-rounds.ts":
    "Assignment/settlement formatters are sampled in validation groups.",
  "server/integrations/routing/mailbox.ts":
    "Forwards template-rendered text and attachment decoration sampled in inbound/boundary groups.",
  "server/engine/scheduled-dispatch.ts":
    "Initial assignment/continuation fixtures cover scheduled runtime-input effects.",
};
export function catalogueSourceFiles(groups: readonly Group[]): Set<string> {
  return new Set(
    groups
      .flatMap((group) =>
        group.entries.flatMap((entry) => [
          entry.module.includes("/") ? entry.module : `server/engine/messages/${entry.module}`,
          ...entry.senders,
        ]),
      )
      .concat(Object.keys(COVERED_SINK_SOURCES)),
  );
}
export function assertSinkCoverage(
  sources: readonly ProductionSource[],
  covered: ReadonlySet<string>,
  excluded: Readonly<Record<string, string>> = EXCLUDED_SINK_SOURCES,
  claimed: Readonly<Record<string, string>> = COVERED_SINK_SOURCES,
): void {
  const consumers = discoverSinkConsumers(sources);
  const missing = [...consumers.keys()].filter((file) => !covered.has(file) && !excluded[file]);
  if (missing.length)
    throw new Error(`uncatalogued delivery sink consumers:\n  ${missing.sort().join("\n  ")}`);
  for (const [file, reason] of Object.entries(excluded))
    if (!reason.trim()) throw new Error(`Missing sink exclusion reason: ${file}`);
  // An exclusion or coverage claim for a file that no longer consumes a sink
  // would silently cover the next producer added there.
  const stale = [...Object.keys(excluded), ...Object.keys(claimed)].filter(
    (file) => !consumers.has(file),
  );
  if (stale.length)
    throw new Error(`stale delivery sink exclusions or claims:\n  ${stale.sort().join("\n  ")}`);
}
