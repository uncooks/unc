import { randomUUID } from "node:crypto";
import { context, createContextKey, trace, type Attributes, type Span } from "@opentelemetry/api";
import type { PoolClient } from "pg";

const attributionKey = createContextKey("unc.sql-attribution");
const installedKey = Symbol.for("unc.sql-attribution.installed");
const rootsKey = Symbol.for("unc.sql-attribution.roots");
const settings = globalThis as typeof globalThis & { [rootsKey]?: boolean };
const identifier = '(?:"(?:[^"\\x00]|"")*"|[a-zA-Z_][a-zA-Z_0-9$]*)';
const savepointControl = new RegExp(
  `^(savepoint|release(?:\\s+savepoint)?|rollback(?:\\s+work|\\s+transaction)?\\s+to(?:\\s+savepoint)?)\\s+(${identifier})$`,
  "i",
);

// eslint-disable-next-line @typescript-eslint/no-restricted-types -- pg accepts string, query config and custom query objects.
function sqlText(input: unknown): string {
  if (typeof input === "string") return input;
  if (input && typeof input === "object" && "text" in input && typeof input.text === "string")
    return input.text;
  return "";
}

const identifierChar = /[a-zA-Z0-9_$]/;
const dollarTag = /\$(?:[a-zA-Z_][a-zA-Z_0-9]*)?\$/y;

/** Index just past the literal or comment starting at `start`, or `start` when none starts there. */
function skipToken(text: string, start: number): number {
  const char = text[start];
  const next = text[start + 1];
  const previous = start > 0 ? (text[start - 1] ?? "") : "";
  if (char === "-" && next === "-") {
    const end = text.slice(start).search(/[\r\n]/);
    return end < 0 ? text.length : start + end;
  }
  if (char === "/" && next === "*") {
    let depth = 0;
    let index = start;
    while (index < text.length) {
      if (text.startsWith("/*", index)) {
        depth++;
        index += 2;
      } else if (text.startsWith("*/", index)) {
        index += 2;
        if (--depth === 0) return index;
      } else index++;
    }
    return text.length;
  }
  if (char === "'" || char === '"') {
    // E'…' strings honour backslash escapes; standard strings and identifiers only doubled quotes.
    const escaped =
      char === "'" &&
      /^[eE]$/.test(previous) &&
      !identifierChar.test(start > 1 ? (text[start - 2] ?? "") : "");
    let index = start + 1;
    while (index < text.length) {
      const current = text[index];
      if (escaped && current === "\\") index += 2;
      else if (current === char && text[index + 1] === char) index += 2;
      else if (current === char) return index + 1;
      else index++;
    }
    return text.length;
  }
  if (char === "$" && !identifierChar.test(previous)) {
    dollarTag.lastIndex = start;
    const tag = dollarTag.exec(text)?.[0];
    if (tag) {
      const end = text.indexOf(tag, start + tag.length);
      return end < 0 ? text.length : end + tag.length;
    }
  }
  return start;
}

/**
 * Comments become one space; string, identifier and dollar-quoted literals stay opaque.
 * Only a top-level `;` before trailing whitespace separates statements.
 *
 * Text without `;`, `--` or `/*` has no comment to replace and no separator,
 * so the full scan would return it trimmed; skip the per-character walk.
 */
export function scanSql(text: string): { sql: string; multi: boolean } {
  if (!text.includes(";") && !text.includes("--") && !text.includes("/*"))
    return { sql: text.trim(), multi: false };
  let code = "";
  const separators: number[] = [];
  let index = 0;
  while (index < text.length) {
    const end = skipToken(text, index);
    if (end > index) {
      const comment = text.startsWith("--", index) || text.startsWith("/*", index);
      code += comment ? " " : text.slice(index, end);
      index = end;
      continue;
    }
    if (text[index] === ";") separators.push(code.length);
    code += text[index];
    index++;
  }
  const trimmed = code.trimEnd();
  if (separators.at(-1) === trimmed.length - 1) {
    separators.pop();
    return { sql: trimmed.slice(0, -1).trim(), multi: separators.length > 0 };
  }
  return { sql: trimmed.trim(), multi: separators.length > 0 };
}

function canonicalName(name: string): string {
  return name.startsWith('"') ? name.slice(1, -1).replaceAll('""', '"') : name.toLowerCase();
}

type Boundary = "commit" | "rollback";
type Command =
  | Boundary
  | "begin"
  | "statement"
  | "unattributable"
  | "savepoint"
  | "release"
  | "rollback_to";

interface RootRecord {
  id: string;
  failed: boolean;
  endFailed: boolean;
  abandoned: boolean;
  attributable: boolean;
  command?: Boundary;
  span?: Span;
  outstanding: number;
  closeRequested: boolean;
  finished: boolean;
}

interface IssuedQuery {
  attributes: Attributes;
  sequence: number;
  command: Command;
  root: RootRecord | undefined;
  opensRoot: boolean;
  sql: string;
}

interface HookAttribution {
  attributes: Attributes;
  attributeSequence: () => number;
  syntheticSql: string | undefined;
}

export function enableParentlessTransactionRoots(): void {
  settings[rootsKey] = true;
}

export function disableParentlessTransactionRoots(): void {
  settings[rootsKey] = false;
}

function closeRoot(root: RootRecord): void {
  root.closeRequested = true;
  if (root.outstanding === 0) finishRoot(root);
}

function finishRoot(root: RootRecord): void {
  if (root.finished) return;
  root.finished = true;
  if (!root.span) return;
  root.span.setAttributes({
    "unc.db.transaction.command": root.command,
    "unc.db.transaction.failed": root.failed,
    "unc.db.transaction.end_failed": root.endFailed,
    ...(root.abandoned ? { "unc.db.transaction.abandoned": true } : {}),
    ...(!root.attributable ? { "unc.db.transaction.attributable": false } : {}),
  });
  root.span.end();
}

class ConnectionAttribution {
  private readonly id = randomUUID();
  private sequence = 0;
  private lastAttributedSequence = 0;
  private root: RootRecord | undefined;
  private pendingFailedCommit: RootRecord | undefined;
  private ended = false;
  private known = true;
  private savepoints: { name: string; id: string }[] = [];

  attributeSequence(sequence: number): number {
    const skipped = sequence - this.lastAttributedSequence - 1;
    this.lastAttributedSequence = sequence;
    return skipped;
  }

  next(text: string, backendPid: number | undefined): IssuedQuery {
    // Drizzle controls are single statements. Comments are ignored and literals are opaque,
    // so control-looking text inside a SQL body never parses as a control or separator.
    const { sql, multi } = scanSql(text);
    const begin =
      !multi &&
      /^(?:begin|start\s+transaction)(?:\s+(?:work|transaction))?(?:\s+(?:isolation\s+level|read|deferrable|not\s+deferrable)\b[^;]*)?$/i.test(
        sql,
      );
    const end =
      !multi &&
      /^(?:commit|end|rollback|abort)(?:\s+(?:work|transaction))?(?:\s+and\s+no\s+chain)?$/i.test(
        sql,
      );
    const savepoint = !multi ? savepointControl.exec(sql) : null;
    let command: Command = "statement";
    let target: { name: string; id: string } | undefined;
    let depth = this.savepoints.length;
    let opensRoot = false;
    let root = this.root;
    const pending = this.pendingFailedCommit;
    this.pendingFailedCommit = undefined;
    if (multi || /^(?:commit|end|rollback|abort)\b.*\band\s+chain\b/i.test(sql)) {
      // Multi-statement SQL and chained transactions cannot be reconstructed by this parser.
      this.known = false;
      this.root = undefined;
      this.savepoints = [];
      command = "unattributable";
      if (root) {
        root.attributable = false;
        closeRoot(root);
        root = undefined;
      }
    } else if (begin) {
      command = "begin";
      if (!root && this.known && !this.ended) {
        root = this.root = {
          id: randomUUID(),
          failed: false,
          endFailed: false,
          abandoned: false,
          attributable: true,
          outstanding: 0,
          closeRequested: false,
          finished: false,
        };
        opensRoot = true;
      }
    } else if (end) {
      depth = 0;
      command = /^(?:rollback|abort)\b/i.test(sql) ? "rollback" : "commit";
      if (!root && command === "rollback") root = pending;
      if (root) root.command = command;
    } else if (savepoint) {
      const operation = savepoint[1]?.toLowerCase() ?? "";
      const name = canonicalName(savepoint[2] ?? "");
      command =
        operation === "savepoint"
          ? "savepoint"
          : operation.startsWith("release")
            ? "release"
            : "rollback_to";
      if (this.root && this.known) {
        if (command === "savepoint") {
          target = { name, id: randomUUID() };
          this.savepoints.push(target);
          depth = this.savepoints.length;
        } else {
          const index = this.savepoints.findLastIndex((point) => point.name === name);
          target = this.savepoints[index];
          if (target) {
            depth = index + 1;
            this.savepoints.length = command === "release" ? index : index + 1;
          }
        }
      }
    }
    if (pending && pending !== root) closeRoot(pending);
    if (!target && command === "statement") target = this.savepoints.at(-1);
    const sequence = ++this.sequence;
    const attributes: Attributes = {
      "unc.db.connection.id": this.id,
      "unc.db.connection.sequence": sequence,
      "unc.db.transaction.attributable": this.known,
      "unc.db.transaction.command": command,
    };
    if (typeof backendPid === "number") attributes["unc.db.backend.pid"] = backendPid;
    if (this.known && root) {
      attributes["unc.db.transaction.id"] = root.id;
      attributes["unc.db.savepoint.depth"] = depth;
      if (target) attributes["unc.db.savepoint.id"] = target.id;
      if (end) {
        attributes["unc.db.transaction.failed"] = root.failed;
        if (root.endFailed) attributes["unc.db.transaction.end_failed"] = true;
      }
    }
    if (end) {
      this.root = undefined;
      this.savepoints = [];
      this.known = true;
    }
    return { attributes, sequence, command, root, opensRoot, sql };
  }

  settle(root: RootRecord, command: Command, failed: boolean): void {
    if (failed) root.failed = true;
    if (command === "commit" || command === "rollback") {
      if (failed) root.endFailed = true;
      if (command === "commit" && failed) {
        if (!this.ended) {
          if (this.pendingFailedCommit) closeRoot(this.pendingFailedCommit);
          this.pendingFailedCommit = root;
          return;
        }
        root.abandoned = true;
      }
      closeRoot(root);
    } else if (command === "begin" && failed && this.root === root) {
      this.root = undefined;
      this.savepoints = [];
      closeRoot(root);
    }
  }

  onEnd(): void {
    this.ended = true;
    for (const root of [this.root, this.pendingFailedCommit]) {
      if (!root) continue;
      root.abandoned = true;
      closeRoot(root);
    }
    this.root = undefined;
    this.pendingFailedCommit = undefined;
  }
}

function hasCallbackOrSubmit(config: object): boolean {
  // pg supports callback-bearing configs and custom query objects alongside promise overloads.
  return (
    ("callback" in config && typeof config.callback === "function") ||
    ("submit" in config && typeof config.submit === "function")
  );
}

// eslint-disable-next-line @typescript-eslint/no-restricted-types -- Keep the driver's resolved value opaque.
function isThenable(result: object | undefined): result is PromiseLike<unknown> {
  return !!result && "then" in result && typeof result.then === "function";
}

const transactionMode =
  "(?:isolation\\s+level\\s+(?:serializable|repeatable\\s+read|read\\s+(?:un)?committed)|read\\s+(?:only|write)|(?:not\\s+)?deferrable)";
const safeBegin = new RegExp(
  `^(?:begin(?:\\s+(?:work|transaction))?|start\\s+transaction)(?:\\s+${transactionMode}(?:(?:\\s*,\\s*|\\s+)${transactionMode})*)?$`,
  "i",
);

/** Install on physical connect, before either pool.query or checked-out queries can run. */
export function instrumentSqlClient(
  client: Pick<PoolClient, "query"> & { once?: (event: "end", listener: () => void) => void },
): void {
  if (Reflect.get(client, installedKey)) return;
  const state = new ConnectionAttribution();
  client.once?.("end", () => {
    state.onEnd();
  });
  client.query = new Proxy(client.query, {
    // eslint-disable-next-line @typescript-eslint/no-restricted-types -- pg query overload forwarding retains all argument and return shapes.
    apply(target, receiver: PoolClient, args: unknown[]) {
      const pid = Reflect.get(client, "processID") as number | undefined;
      const config = args[0];
      const rawSql = sqlText(config);
      const { attributes, sequence, command, root, opensRoot, sql } = state.next(rawSql, pid);
      const promiseQuery =
        !!root &&
        typeof args.at(-1) !== "function" &&
        !(config && typeof config === "object" && hasCallbackOrSubmit(config));
      const active = context.active();
      const parentless = promiseQuery && trace.getSpan(active) === undefined;
      // pg instrumentation derives span names and metric labels from raw SQL before the hook.
      // scanSql preserves the spelling and internal spacing of comment-free controls.
      const syntheticBoundary =
        parentless &&
        (opensRoot || command === "commit" || command === "rollback") &&
        rawSql.trim().replace(/;$/, "").trimEnd() === sql;
      if (syntheticBoundary && opensRoot && settings[rootsKey]) {
        root.span = trace.getTracer("unc.sql-attribution").startSpan("db.transaction", {
          attributes: {
            "unc.db.connection.id": attributes["unc.db.connection.id"],
            "unc.db.transaction.id": root.id,
            "unc.db.backend.pid": pid,
          },
        });
      }
      const syntheticSpan = syntheticBoundary ? root.span : undefined;
      const marker: HookAttribution = {
        attributes,
        attributeSequence: () => state.attributeSequence(sequence),
        // The attribution parser accepts broad BEGIN prefixes. Export options only when
        // they are entirely transaction-mode keywords, not arbitrary trailing text.
        syntheticSql: syntheticSpan
          ? command === "begin" && !safeBegin.test(sql)
            ? "begin"
            : sql
          : undefined,
      };
      const queryContext = (syntheticSpan ? trace.setSpan(active, syntheticSpan) : active).setValue(
        attributionKey,
        marker,
      );
      let result: object | undefined;
      try {
        result = context.with(
          queryContext,
          () => Reflect.apply(target, receiver, args) as object | undefined,
        );
      } catch (error) {
        if (root) state.settle(root, command, true);
        throw error;
      }
      if (!root) return result;
      if (!promiseQuery || !isThenable(result)) {
        state.settle(root, command, false);
        return result;
      }
      root.outstanding++;
      const settle = (failed: boolean) => {
        state.settle(root, command, failed);
        root.outstanding--;
        if (root.closeRequested && root.outstanding === 0) finishRoot(root);
      };
      return result.then(
        (value) => {
          settle(false);
          return value;
        },
        // eslint-disable-next-line @typescript-eslint/no-restricted-types -- Forward arbitrary rejection reasons unchanged.
        (error: unknown) => {
          settle(true);
          throw error;
        },
      );
    },
  });
  Reflect.set(client, installedKey, true);
}

/** Called synchronously by instrumentation-pg when it starts the existing query span. */
export function sqlAttributionRequestHook(span: Span): void {
  if (!span.isRecording()) return;
  const marker = context.active().getValue(attributionKey) as HookAttribution | undefined;
  if (!marker) return;
  span.setAttributes(marker.attributes);
  span.setAttribute("unc.db.connection.skipped", marker.attributeSequence());
  if (marker.syntheticSql !== undefined) {
    span.setAttribute("db.statement", marker.syntheticSql);
    span.setAttribute("db.query.text", marker.syntheticSql);
  }
}
