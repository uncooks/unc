import { expect } from "vitest";

export async function relationCatalog(
  client: import("pg").ClientBase,
): Promise<DuePlanRules["relations"]> {
  const { rows } = await client.query<{ relation: string; cols: [string, string][] }>(`
    SELECT (CASE WHEN n.oid = pg_my_temp_schema() THEN 'pg_temp' ELSE n.nspname END) || '.' || t.relname AS relation,
      json_agg(json_build_array(a.attname, format_type(a.atttypid, NULL)) ORDER BY a.attnum) AS cols
    FROM pg_class t JOIN pg_namespace n ON n.oid = t.relnamespace
    JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum > 0 AND NOT a.attisdropped
    WHERE t.relkind IN ('r','p','m') AND n.nspname NOT IN ('pg_catalog','information_schema')
    GROUP BY n.oid, n.nspname, t.relname, t.oid`);
  return new Map(rows.map(({ relation, cols }) => [relation, new Map(cols)]));
}

export interface PlanNode {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  "Index Cond"?: string;
  "Recheck Cond"?: string;
  "TID Cond"?: string;
  Filter?: string;
  Schema?: string;
  "CTE Name"?: string;
  "Subplan Name"?: string;
  "Parent Relationship"?: string;
  "Function Name"?: string;
  "Function Call"?: string;
  Alias?: string;
  Output?: string[];
  "Actual Rows": number;
  "Actual Loops": number;
  "Rows Removed by Filter"?: number;
  "Rows Removed by Index Recheck"?: number;
  "Heap Fetches"?: number;
  "Shared Hit Blocks": number;
  "Shared Read Blocks": number;
  "Local Hit Blocks"?: number;
  "Local Read Blocks"?: number;
  Plans?: PlanNode[];
}
export interface ExplainRow {
  [key: string]: { Plan: PlanNode }[];
  "QUERY PLAN": { Plan: PlanNode }[];
}
export function nodes(node: PlanNode): PlanNode[] {
  return [node, ...(node.Plans ?? []).flatMap(nodes)];
}

interface PlanVisit {
  node: PlanNode;
  parent?: PlanNode;
  /** Bitmap leaves borrow the heap scan's relation/alias. */
  relation?: PlanNode;
  /** Scans that supply values to a genuine dependent SubPlan or nested loop. */
  outerDrivers: readonly PlanNode[];
}

function driverScans(node: PlanNode): PlanNode[] {
  if (node["Relation Name"] && node["Node Type"].endsWith("Scan")) return [node];
  if (
    ["CTE Scan", "WorkTable Scan", "Subquery Scan", "Append", "Merge Append"].includes(
      node["Node Type"],
    )
  )
    return [node];
  return planInputs(node).flatMap(driverScans);
}

function* walk(
  node: PlanNode,
  parent?: PlanNode,
  bitmapHeap?: PlanNode,
  outerDrivers: readonly PlanNode[] = [],
): Generator<PlanVisit> {
  const relation = node["Relation Name"] ? node : bitmapHeap;
  yield { node, parent, relation, outerDrivers };
  for (const child of node.Plans ?? []) {
    const relationship = child["Parent Relationship"];
    const localDrivers =
      relationship === "SubPlan"
        ? driverScans(node)
        : node["Node Type"] === "Nested Loop" && relationship === "Inner"
          ? (node.Plans ?? [])
              .filter((plan) => plan["Parent Relationship"] === "Outer")
              .flatMap(driverScans)
          : [];
    yield* walk(
      child,
      node,
      node["Node Type"] === "Bitmap Heap Scan"
        ? node
        : node["Node Type"] === "BitmapAnd" || node["Node Type"] === "BitmapOr"
          ? bitmapHeap
          : undefined,
      localDrivers.length ? [...outerDrivers, ...localDrivers] : outerDrivers,
    );
  }
}

export interface ScalarVictimProbe {
  relation: string;
  alias?: string;
  column: string;
  index: string;
  bind: number;
  /** Present only for an executed custom plan (PostgreSQL deparses its bind to a literal). */
  value?: string;
}

export interface DuePlanRules {
  /** physical_table.column, schema.table.column, or schema.table@alias.column. */
  selectiveOn?: readonly string[];
  scalarVictimProbe?: ScalarVictimProbe;
  exactEligibilityIndex?: string;
  exactCursorSeek?: { column: string; bind: number };
  orderedWorklistIndex?: string;
  /** pg_catalog: each table's physical columns and types. */
  relations: ReadonlyMap<string, ReadonlyMap<string, string>>;
}

const SINGLETONS = new Set([
  "public.storage_maintenance",
  "public.telemetry_heartbeat",
  "public.unc_cloud_sync",
]);
const INDEX_NODES = new Set(["Index Scan", "Index Only Scan", "Bitmap Index Scan"]);

function stripLiterals(sql: string): string {
  return sql.replace(/'(?:[^']|'')*'/g, "''");
}

function identifierPattern(value: string): string {
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return `(?<![\\w$])(?:"${escaped}"|${escaped})(?![\\w$])`;
}

function usesColumn(condition: string, column: string, alias: string | undefined): boolean {
  // Consume a qualified reference as one token, including quoted EXPLAIN aliases.
  // A column of a different relation in the RHS is not a driver for this scan.
  const references = /(?:(?:"[^"]+"|[a-z_][\w$]*)\s*\.\s*){0,2}(?:"[^"]+"|[a-z_][\w$]*)/gi;
  const identifiers = /"([^"]+)"|([a-z_][\w$]*)/gi;
  return Array.from(stripLiterals(condition).matchAll(references)).some(([reference]) => {
    const names = Array.from(reference.matchAll(identifiers), (match) => match[1] ?? match[2]);
    return names.at(-1) === column && (names.length === 1 || names.at(-2) === alias);
  });
}

function planInputs(node: PlanNode): PlanNode[] {
  return (node.Plans ?? []).filter(
    (child) =>
      child["Parent Relationship"] !== "InitPlan" && child["Parent Relationship"] !== "SubPlan",
  );
}

function onlyPlanInput(node: PlanNode): PlanNode | undefined {
  const children = planInputs(node);
  return children.length === 1 ? children[0] : undefined;
}

function isLimitedRoot(node: PlanNode, boundedCte: (cte: PlanNode) => boolean): boolean {
  const kind = node["Node Type"];
  if (kind === "Limit") return true;
  if (kind === "CTE Scan") return boundedCte(node);
  const children = planInputs(node);
  if (kind === "Append" || kind === "Merge Append")
    return children.length > 0 && children.every((child) => isLimitedRoot(child, boundedCte));
  if (["Sort", "Incremental Sort", "Unique", "Result", "Subquery Scan"].includes(kind))
    return (
      children.length === 1 && children[0] !== undefined && isLimitedRoot(children[0], boundedCte)
    );
  return false;
}

function physicalRelation(node: PlanNode): string | undefined {
  const table = node["Relation Name"];
  return table ? `${node.Schema ?? "public"}.${table}` : undefined;
}

function arrayPlanReference(expression: string): string | undefined {
  return /^ANY\s*\(\s*(?:\(((?:InitPlan|SubPlan) \d+)\)\.col1|ARRAY\s*\(\s*((?:InitPlan|SubPlan) \d+)\s*\))\s*\)$/i
    .exec(unwrap(expression))
    ?.slice(1)
    .find(Boolean);
}

function tupleLocator(node: PlanNode): string | undefined {
  const rhs = /^(?:(?:"[^"]+"|[\w$]+)\.)?(?:ctid|"ctid")\s*=\s*(.*)$/i.exec(
    unwrap(node["TID Cond"] ?? ""),
  )?.[1];
  return rhs ? unwrap(rhs) : undefined;
}

function tidPlanReference(node: PlanNode): string | undefined {
  const locator = tupleLocator(node);
  return locator ? arrayPlanReference(locator) : undefined;
}

function cteDefinitionLookup(
  visits: readonly PlanVisit[],
): (cte: PlanNode) => PlanNode | undefined {
  const parents = new Map(visits.map(({ node, parent }) => [node, parent]));
  return (cte: PlanNode) => {
    const name = cte["CTE Name"];
    if (!name) return undefined;
    for (let scope: PlanNode | undefined = cte; scope; scope = parents.get(scope)) {
      const definitions = (scope.Plans ?? []).filter(
        (part) =>
          part["Parent Relationship"] === "InitPlan" && part["Subplan Name"] === `CTE ${name}`,
      );
      // A namesake in a sibling query is not a witness.
      if (definitions.length > 0) return definitions.length === 1 ? definitions[0] : undefined;
    }
    return undefined;
  };
}

function boundedSources(
  visits: readonly PlanVisit[],
  localDefinition: (cte: PlanNode) => PlanNode | undefined,
): Map<PlanNode, PlanNode> {
  const boundedCteSource = (
    cte: PlanNode,
    ancestors: ReadonlySet<PlanNode> = new Set(),
  ): PlanNode | undefined => {
    const source = localDefinition(cte);
    if (!source || ancestors.has(source)) return undefined;
    const path = new Set([...ancestors, source]);
    return isLimitedRoot(source, (child) => boundedCteSource(child, path) !== undefined)
      ? source
      : undefined;
  };
  const sources = new Map<PlanNode, PlanNode>();
  for (const { node } of visits) {
    const source =
      node["Node Type"] === "CTE Scan"
        ? boundedCteSource(node)
        : node["Node Type"] === "Subquery Scan" &&
            isLimitedRoot(node, (cte) => boundedCteSource(cte) !== undefined)
          ? planInputs(node)[0]
          : undefined;
    if (source) sources.set(node, source);
  }
  return sources;
}

function boundedArraySources(
  visits: readonly PlanVisit[],
  sources: ReadonlyMap<PlanNode, PlanNode>,
): Map<string, PlanNode> {
  const arrays = new Map<string, PlanNode>();
  for (const { node } of visits) {
    const name = node["Subplan Name"]?.match(/^(InitPlan|SubPlan) (\d+)(?:$| \(returns )/);
    const source =
      sources.get(node) ?? (isLimitedRoot(node, (cte) => sources.has(cte)) ? node : undefined);
    if (name && source) arrays.set(`${name[1]} ${name[2]}`, source);
  }
  return arrays;
}

function unwrap(input: string): string {
  let value = input.trim();
  while (value.startsWith("(") && value.endsWith(")")) {
    let depth = 0;
    const boundary = Array.from(value).findIndex((char) => {
      if (char === "(") depth++;
      if (char === ")") depth--;
      return depth === 0;
    });
    if (boundary !== value.length - 1) break;
    value = value.slice(1, -1).trim();
  }
  return value;
}

function isOnlyOuterExpression(value: string, aliases: ReadonlySet<string>): boolean {
  if (/\b(?:ANY|ALL|IN|OR)\b/i.test(value)) return false;
  const qualifier = /(?:"([^"]+)"|([a-z_][\w$]*))\s*\.\s*(?:"[^"]+"|[a-z_][\w$]*)/gi;
  const references = [...value.matchAll(qualifier)].map((match) => match[1] ?? match[2]);
  if (references.length === 0 || references.some((name) => !name || !aliases.has(name)))
    return false;
  // After removing outer columns, function names and simple casts, no column
  // identifier or independent parameter may remain in the value expression.
  const remainder = value
    .replace(qualifier, "")
    .replace(/::[a-z_][\w$]*(?:\[\])?/gi, "")
    .replace(/\b[a-z_][\w$]*(?=\s*\()/gi, "");
  return !/[a-z_$"]/i.test(remainder);
}

/** An ordered projection can rename an independently guarded access path. */
function projectedInputs(node: PlanNode): PlanNode[] {
  const path: PlanNode[] = [];
  if (node["Node Type"] !== "Subquery Scan") return path;
  let child = onlyPlanInput(node);
  while (child && ["Sort", "Incremental Sort", "Result"].includes(child["Node Type"])) {
    path.push(child);
    child = onlyPlanInput(child);
  }
  if (child && (INDEX_NODES.has(child["Node Type"]) || child["Node Type"] === "Bitmap Heap Scan"))
    return [...path, child];
  return [];
}

function isDrivingScan(
  node: PlanNode,
  problems: ReadonlyMap<PlanNode, string>,
  sources: ReadonlyMap<PlanNode, PlanNode>,
  arrays: ReadonlyMap<string, PlanNode>,
  isFiniteProjection: (node: PlanNode) => boolean,
  visited = new Set<PlanNode>(),
): boolean {
  if (problems.has(node) || visited.has(node)) return false;
  const ancestors = new Set([...visited, node]);
  const guardedInputs = (parts: PlanNode[]) =>
    parts.length > 0 &&
    parts.every((driver) =>
      isDrivingScan(driver, problems, sources, arrays, isFiniteProjection, ancestors),
    );
  if (["Append", "Merge Append"].includes(node["Node Type"])) {
    const members = planInputs(node);
    return members.length > 0 && members.every((member) => guardedInputs(driverScans(member)));
  }
  const tidSource = node["Node Type"] === "Tid Scan" ? tidPlanReference(node) : undefined;
  const source = tidSource
    ? arrays.get(tidSource)
    : (sources.get(node) ?? (isLimitedRoot(node, (cte) => sources.has(cte)) ? node : undefined));
  if (source)
    return (
      isFiniteProjection(source) ||
      guardedInputs(source === node ? planInputs(source).flatMap(driverScans) : driverScans(source))
    );
  const projected = projectedInputs(node).at(-1);
  if (projected)
    return isDrivingScan(projected, problems, sources, arrays, isFiniteProjection, ancestors);
  if (node["Node Type"] === "Tid Scan") return tidSource === undefined;
  if (INDEX_NODES.has(node["Node Type"])) return true;
  if (node["Node Type"] !== "Bitmap Heap Scan") return false;
  const leaves = (node.Plans ?? [])
    .filter((part) => part["Node Type"].startsWith("Bitmap"))
    .flatMap(nodes)
    .filter((part) => part["Node Type"] === "Bitmap Index Scan");
  return leaves.length > 0 && leaves.every((leaf) => leaf["Index Cond"] && !problems.has(leaf));
}

const DIRECT_SCALAR_TYPES = new Set([
  "bigint",
  "character",
  "character varying",
  "integer",
  "smallint",
  "text",
  "timestamp with time zone",
  "timestamp without time zone",
  "uuid",
]);

interface FieldReference {
  alias: string;
  column: string;
}

function fieldReference(value: string): FieldReference | undefined {
  const match = /^(?:"([^"]+)"|([\w$]+))\.(?:"([^"]+)"|([\w$]+))$/.exec(value);
  const alias = match?.[1] ?? match?.[2];
  const column = match?.[3] ?? match?.[4];
  return alias && column ? { alias, column } : undefined;
}

function isFiniteLimitedProjection(
  node: PlanNode,
  isScalar: (step: PlanNode, field: FieldReference) => boolean,
): boolean {
  if (node["Node Type"] !== "Limit") return false;
  const finite = (step: PlanNode): boolean => {
    const parts = step.Plans ?? [];
    const kind = step["Node Type"];
    if (parts.length === 0 && kind === "Result") {
      const output = step.Output ?? [];
      return output.length > 0 && output.every((field) => fieldReference(unwrap(field)));
    }
    if (
      parts.length === 0 &&
      kind === "Function Scan" &&
      step.Schema === "pg_catalog" &&
      step["Function Name"] === "unnest"
    ) {
      const list = step["Function Call"]?.match(/^unnest\(ARRAY\[([^\[\]]+)\]\)$/)?.[1];
      const inputs = list?.split(",") ?? [];
      // A fixed, small list of scalar parent IDs. No recursion/worktable
      // cardinality is inferred, and arbitrary arrays/functions are rejected.
      return (
        inputs.length > 0 &&
        inputs.length <= 3 &&
        inputs.every((field) => {
          const reference = fieldReference(field.trim());
          return reference !== undefined && isScalar(step, reference);
        })
      );
    }
    return (
      ["Limit", "Aggregate", "Sort", "Unique", "Subquery Scan"].includes(kind) &&
      parts.length === 1 &&
      parts[0] !== undefined &&
      finite(parts[0])
    );
  };
  return finite(node);
}

function directScalarReference(
  step: PlanNode,
  field: FieldReference,
  visits: ReadonlyMap<PlanNode, PlanVisit>,
  localDefinition: (cte: PlanNode) => PlanNode | undefined,
  relations: DuePlanRules["relations"],
): boolean {
  const source = visits.get(step)?.outerDrivers.find((driver) => driver.Alias === field.alias);
  if (!source) return false;
  const scalarColumn = (scan: PlanNode | undefined, name: string) => {
    const table = scan && physicalRelation(scan);
    return table !== undefined && DIRECT_SCALAR_TYPES.has(relations.get(table)?.get(name) ?? "");
  };
  if (source["Node Type"] !== "WorkTable Scan") return scalarColumn(source, field.column);
  const recursive = localDefinition(source);
  if (recursive?.["Node Type"] !== "Recursive Union") return false;
  const position = (source.Output ?? []).findIndex((output) => {
    const reference = fieldReference(output);
    return reference?.alias === field.alias && reference.column === field.column;
  });
  const arms = planInputs(recursive);
  // Check where the scalar column comes from in both arms. This does not
  // certify the number of rows in the WorkTable as a discovery driver.
  return (
    position >= 0 &&
    arms.length === 2 &&
    arms.every((arm) => {
      const value = fieldReference(arm.Output?.[position] ?? "");
      return (
        value?.column === field.column &&
        scalarColumn(
          driverScans(arm).find((driver) => driver.Alias === value.alias),
          value.column,
        )
      );
    })
  );
}

function isTypedNonLocator(
  expression: string,
  alias: string | undefined,
  metadata: ReadonlyMap<string, string>,
): boolean {
  // A retry range may expose GREATEST/COALESCE sort keys as extra outputs.
  // Those SQL constructs retain the type of their compatible scalar operands.
  let term = unwrap(expression).replace(/(?:"[^"]+"|[\w$]+)\.(?:"[^"]+"|[\w$]+)/g, (value) => {
    const field = fieldReference(value);
    return field &&
      field.alias === alias &&
      DIRECT_SCALAR_TYPES.has(metadata.get(field.column) ?? "")
      ? "@"
      : value;
  });
  for (;;) {
    const simplified = term.replace(/\b(?:greatest|coalesce)\(\s*@\s*(?:,\s*@\s*)+\)/gi, "@");
    if (simplified === term) return simplified === "@";
    term = simplified;
  }
}

function hasProjectedLocator(
  node: PlanNode,
  reference: { alias: string; column: string },
  table: string,
  metadata: ReadonlyMap<string, string>,
): boolean {
  const path = projectedInputs(node);
  const input = path.at(-1);
  const output = node.Output ?? [];
  if (
    !input ||
    physicalRelation(input) !== table ||
    !node.Alias ||
    !output.some((part) => {
      const field = fieldReference(part);
      return field?.alias === node.Alias && field?.column === reference.column;
    })
  )
    return false;
  // VERBOSE reorders projected columns and can include junk sort keys. Check
  // every level: the only output that can have type tid is a direct ctid.
  return path.every((step) => {
    let tupleIds = 0;
    for (const part of step.Output ?? []) {
      const field = fieldReference(part);
      if (field?.alias === input.Alias && field?.column === "ctid") tupleIds++;
      else if (!isTypedNonLocator(part, input.Alias, metadata)) return false;
    }
    return tupleIds === 1;
  });
}

function appendMembers(node: PlanNode): PlanNode[] {
  return ["Append", "Merge Append"].includes(node["Node Type"])
    ? planInputs(node).flatMap(appendMembers)
    : [node];
}

function selectiveColumns(rules: DuePlanRules, relation: PlanNode): string[] {
  const table = relation["Relation Name"];
  const qualified = physicalRelation(relation);
  const metadata = qualified ? rules.relations.get(qualified) : undefined;
  return (rules.selectiveOn ?? []).flatMap((field) => {
    const separator = field.lastIndexOf(".");
    if (separator < 0) return metadata?.has(field) ? [field] : [];
    const [target, alias] = field.slice(0, separator).split("@");
    return (target === table || target === qualified) &&
      (alias === undefined || alias === relation.Alias)
      ? [field.slice(separator + 1)]
      : [];
  });
}

function pointTidBelowLimit(node: PlanNode): PlanNode | undefined {
  const limit = node["Node Type"] === "Subquery Scan" ? onlyPlanInput(node) : node;
  if (limit?.["Node Type"] !== "Limit") return undefined;
  const input = onlyPlanInput(limit);
  const point = input?.["Node Type"] === "LockRows" ? onlyPlanInput(input) : input;
  // EXPLAIN does not expose the LIMIT count here. An equality to one scalar
  // TID addresses at most one row; require the explicit per-probe Limit too.
  return point?.["Node Type"] === "Tid Scan" && fieldReference(tupleLocator(point) ?? "")
    ? point
    : undefined;
}

function lazyCteTupleProbe(
  visit: PlanVisit,
  locator: FieldReference,
  byNode: ReadonlyMap<PlanNode, PlanVisit>,
  localDefinition: (cte: PlanNode) => PlanNode | undefined,
  guarded: (node: PlanNode) => boolean,
  rules: DuePlanRules,
): boolean {
  const table = physicalRelation(visit.node);
  const metadata = table ? rules.relations.get(table) : undefined;
  if (!table || !metadata) return false;
  const parent = (node: PlanNode) => byNode.get(node)?.parent;
  const limitAbove = (node: PlanNode) => {
    const limit = parent(node);
    return limit?.["Node Type"] === "Limit" && onlyPlanInput(limit) === node ? limit : undefined;
  };
  const cte = visit.outerDrivers.find(
    (driver) => driver["Node Type"] === "CTE Scan" && driver.Alias === locator.alias,
  );
  if (!cte) return false;
  const boundedPointFor = (scan: PlanNode) => {
    const outer = limitAbove(scan) ?? scan;
    const join = parent(outer);
    if (
      outer["Parent Relationship"] !== "Outer" ||
      join?.["Node Type"] !== "Nested Loop" ||
      (outer === scan && !limitAbove(join))
    )
      return undefined;
    const inner = planInputs(join).find((part) => part["Parent Relationship"] === "Inner");
    return inner ? pointTidBelowLimit(inner) : undefined;
  };
  if (boundedPointFor(cte) !== visit.node) return false;
  const source = localDefinition(cte);
  if (source?.["Node Type"] !== "Nested Loop") return false;

  // The materialized stream is not itself limited. It must be pulled only by
  // bounded consumers: the locking point probe and the direct settlement scan.
  for (const other of byNode.keys()) {
    if (other === cte || other["Node Type"] !== "CTE Scan" || localDefinition(other) !== source)
      continue;
    if (limitAbove(other)) continue;
    const point = boundedPointFor(other);
    const reference = point && fieldReference(tupleLocator(point) ?? "");
    if (
      !point ||
      physicalRelation(point) !== table ||
      reference?.alias !== other.Alias ||
      reference?.column !== locator.column
    )
      return false;
  }

  const cteOutput = cte.Output ?? [];
  const column = fieldReference(cteOutput[0] ?? "");
  const projected = fieldReference(unwrap(source.Output?.[0] ?? ""));
  // Require the complete CTE projection and its leading, unchanged tuple
  // field. Don't infer lineage from a matching alias or a pruned target list.
  if (
    cteOutput.length !== source.Output?.length ||
    column?.alias !== locator.alias ||
    column.column !== locator.column ||
    projected?.column !== locator.column
  )
    return false;

  const inputs = planInputs(source);
  const outer = inputs.find((part) => part["Parent Relationship"] === "Outer");
  const policy = inputs.find((part) => part["Parent Relationship"] === "Inner");
  if (!outer || !policy || !isLimitedRoot(policy, () => false)) return false;
  const ranges = outer["Node Type"] === "Sort" ? onlyPlanInput(outer) : outer;
  if (!ranges || !["Append", "Merge Append"].includes(ranges["Node Type"]) || !guarded(ranges))
    return false;
  const arms = appendMembers(ranges);
  return (
    arms.some((arm) => arm.Alias === projected.alias) &&
    arms.every((arm) => {
      if (!hasProjectedLocator(arm, projected, table, metadata)) return false;
      const scan = projectedInputs(arm).at(-1);
      if (!scan) return false;
      const indexes =
        scan["Node Type"] === "Bitmap Heap Scan"
          ? planInputs(scan)
              .filter((part) => part["Node Type"].startsWith("Bitmap"))
              .flatMap(nodes)
              .filter((node) => node["Node Type"] === "Bitmap Index Scan")
          : [scan];
      const columns = selectiveColumns(rules, scan);
      return (
        indexes.length > 0 &&
        indexes.every((node) => {
          const condition = node["Index Cond"];
          return condition && columns.some((key) => usesColumn(condition, key, scan.Alias));
        })
      );
    })
  );
}

function isDependentProbe(
  visit: PlanVisit,
  columns: ReadonlyMap<string, string>,
  aliases: ReadonlySet<string>,
  arrayIsGuarded: (value: string) => boolean,
): boolean {
  const { node, relation } = visit;
  const alias = relation?.Alias ?? relation?.["Relation Name"];
  if (!alias) return false;
  const local = new Set([alias]);
  const localExpression = (part: string) => {
    const value = unwrap(part);
    return columns.has(value.replace(/^"(.*)"$/, "$1")) || isOnlyOuterExpression(value, local);
  };
  const terms = unwrap(stripLiterals(node["Index Cond"] ?? ""))
    .split(/\s+AND\s+/i)
    .map(unwrap);
  return terms.every((term) => {
    const [lhs, rhs, ...rest] = term.split(/\s+=\s+/);
    if (!lhs || !rhs || rest.length > 0) return false;
    return (
      (localExpression(lhs) && (isOnlyOuterExpression(rhs, aliases) || arrayIsGuarded(rhs))) ||
      (localExpression(rhs) && isOnlyOuterExpression(lhs, aliases))
    );
  });
}

function isDeclaredScalarProbe(
  node: PlanNode,
  relation: PlanNode,
  qualified: string,
  probe: ScalarVictimProbe | undefined,
): boolean {
  if (
    !probe ||
    qualified !== probe.relation ||
    node["Index Name"] !== probe.index ||
    (probe.alias !== undefined && relation.Alias !== probe.alias)
  )
    return false;
  const condition = unwrap(node["Index Cond"] ?? "");
  const alias = relation.Alias ?? relation["Relation Name"];
  const field = `${alias ? `(?:${identifierPattern(alias)}\\s*\\.\\s*)?` : ""}${identifierPattern(probe.column)}`;
  const match = new RegExp(`^${field}\\s*=\\s*(.+)$`, "i").exec(condition);
  const rhs = match?.[1] ? unwrap(match[1]) : undefined;
  if (rhs === `$${String(probe.bind)}`) return true;
  if (probe.value === undefined || rhs === undefined) return false;
  // Only the captured UUID of this exact single-victim statement is accepted,
  // not an arbitrary constant, an array, or an ID-range cursor.
  return (
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(probe.value) &&
    rhs.toLowerCase() === `'${probe.value.toLowerCase()}'::uuid`
  );
}

/** Structural check only; default-planner execution budgets are a separate witness. */
export function duePlanViolations(root: PlanNode, rules: DuePlanRules): string[] {
  const visits = Array.from(walk(root));
  const localDefinition = cteDefinitionLookup(visits);
  const byNode = new Map(visits.map((visit) => [visit.node, visit]));
  const candidates = boundedSources(visits, localDefinition);
  const arrays = boundedArraySources(visits, candidates);
  const problems = new Map<PlanNode, string>();
  const possibleLookups = new Map<PlanVisit, ReadonlyMap<string, string>>();
  const possibleTupleLocators = new Map<PlanVisit, FieldReference>();
  for (const visit of visits) {
    const { node, parent, relation } = visit;
    const table = relation?.["Relation Name"];
    const qualified = relation ? physicalRelation(relation) : undefined;
    if (qualified && SINGLETONS.has(qualified)) continue;
    const kind = node["Node Type"];
    const name = node["Index Name"] ?? qualified ?? kind;
    if (qualified && kind === "Seq Scan") {
      problems.set(node, `${qualified}: Seq Scan`);
      continue;
    }
    if (kind === "Tid Scan" || kind === "Tid Range Scan") {
      const reference = kind === "Tid Scan" ? tidPlanReference(node) : undefined;
      if (!reference || !arrays.has(reference)) {
        problems.set(
          node,
          `${name}: ${kind} without a limited candidate array or proven scalar locator` +
            (node["TID Cond"] ? ` [TID Cond ${stripLiterals(node["TID Cond"])}]` : ""),
        );
        const locator = kind === "Tid Scan" ? fieldReference(tupleLocator(node) ?? "") : undefined;
        if (locator) possibleTupleLocators.set(visit, locator);
      }
      continue;
    }
    if (!INDEX_NODES.has(kind)) continue;
    const condition = node["Index Cond"];
    // A cursor seek on an exact eligibility index visits a subset of the
    // same worklist as a filter-free scan starting at its first entry.
    if (
      condition &&
      rules.exactCursorSeek &&
      unwrap(condition) ===
        `${relation?.Alias}.${rules.exactCursorSeek.column} > $${rules.exactCursorSeek.bind}` &&
      node["Index Name"] &&
      node["Index Name"] === rules.exactEligibilityIndex &&
      !node.Filter &&
      parent?.["Node Type"] === "Limit"
    )
      continue;
    if (!condition) {
      const allow =
        node["Index Name"] &&
        [rules.exactEligibilityIndex, rules.orderedWorklistIndex].includes(node["Index Name"]);
      if (!allow || node.Filter || parent?.["Node Type"] !== "Limit")
        problems.set(
          node,
          `${name}: ${kind} without Index Cond or filter-free limited exception` +
            ` [${relation?.Alias ?? qualified ?? kind}${node.Filter ? `; Filter ${stripLiterals(node.Filter).slice(0, 300)}` : ""}]`,
        );
      continue;
    }
    if (!qualified || !relation) continue;
    const metadata = rules.relations.get(qualified);
    if (isDeclaredScalarProbe(node, relation, qualified, rules.scalarVictimProbe)) continue;
    const selectiveOn = selectiveColumns(rules, relation);
    if (
      selectiveOn.length === 0 ||
      selectiveOn.some((key) => usesColumn(condition, key, relation.Alias ?? table))
    )
      continue;
    const context = `${relation.Alias ?? table}; Index Cond ${stripLiterals(condition)}`;
    problems.set(
      node,
      `${name}: Index Cond lacks a work-driving column (${selectiveOn.join(", ")}) [${context}]`,
    );
    if (metadata) possibleLookups.set(visit, metadata);
  }
  // A dependent lookup may drive another dependent lookup. Resolve the chain
  // only when it reaches an independently guarded outer scan.
  let resolved: boolean;
  const guarded = (node: PlanNode) =>
    isDrivingScan(node, problems, candidates, arrays, (source) =>
      isFiniteLimitedProjection(source, (step, field) =>
        directScalarReference(step, field, byNode, localDefinition, rules.relations),
      ),
    );
  do {
    resolved = false;
    for (const [visit, locator] of possibleTupleLocators) {
      const table = physicalRelation(visit.node);
      const metadata = table ? rules.relations.get(table) : undefined;
      if (
        !table ||
        !metadata ||
        !(
          visit.outerDrivers.some((driver) => {
            if (!guarded(driver)) return false;
            const members = appendMembers(driver);
            return (
              members.some((member) => member.Alias === locator.alias) &&
              members.every((member) => hasProjectedLocator(member, locator, table, metadata))
            );
          }) || lazyCteTupleProbe(visit, locator, byNode, localDefinition, guarded, rules)
        )
      )
        continue;
      problems.delete(visit.node);
      possibleTupleLocators.delete(visit);
      resolved = true;
    }
    for (const [visit, columns] of possibleLookups) {
      const aliases = new Set(
        visit.outerDrivers
          .filter(guarded)
          .flatMap(appendMembers)
          .flatMap((driver) =>
            driver.Alias && driver.Alias !== visit.relation?.Alias ? [driver.Alias] : [],
          ),
      );
      const fromBoundedArray = (value: string) => {
        const name = arrayPlanReference(value);
        const source = name ? arrays.get(name) : undefined;
        return source !== undefined && guarded(source);
      };
      if (!isDependentProbe(visit, columns, aliases, fromBoundedArray)) continue;
      problems.delete(visit.node);
      possibleLookups.delete(visit);
      resolved = true;
    }
  } while (resolved);
  return [...problems.values()];
}
export function planRoot(rows: readonly ExplainRow[]): PlanNode {
  const root = rows[0]?.["QUERY PLAN"][0]?.Plan;
  if (!root) throw new Error("EXPLAIN returned no plan");
  return root;
}

export function expectBoundedScans(
  root: PlanNode,
  relations: readonly string[],
  rowLimit: number,
): void {
  const scans = nodes(root).filter(
    (node) => relations.includes(node["Relation Name"] ?? "") && node["Node Type"].includes("Scan"),
  );
  expect(scans.length).toBeGreaterThan(0);
  for (const scan of scans) {
    expect(scan["Node Type"]).not.toBe("Seq Scan");
    const visited =
      (scan["Actual Rows"] +
        (scan["Rows Removed by Filter"] ?? 0) +
        (scan["Rows Removed by Index Recheck"] ?? 0)) *
      scan["Actual Loops"];
    expect(visited, JSON.stringify(scan)).toBeLessThanOrEqual(rowLimit);
    // Buffer counts are cumulative across loops. Hits plus reads cover warm and cold caches.
    expect(
      scan["Shared Hit Blocks"] + scan["Shared Read Blocks"],
      JSON.stringify(scan),
    ).toBeLessThanOrEqual(32 + rowLimit * 8);
    expect(scan["Heap Fetches"] ?? 0).toBeLessThanOrEqual(rowLimit * 2);
  }
}
