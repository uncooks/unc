/**
 * Function keys for the test map's coverage section, shared by the coverage
 * provider (which records the keys tests called) and `pnpm test:affected`
 * (which looks up the keys a diff touches). Both sides key a function the same
 * way, from the source alone:
 *
 * A key is the dotted path of the named slots around a function that contain a
 * function: function, class, method, property, variable and assignment names,
 * e.g. `appRouter.tasks.list` for a tRPC procedure's handler. Anonymous
 * functions belong to the slot around them, so `(anonymous_3)`-style names,
 * which shift with every edit above them, never appear. A slot that holds no
 * function (a table, a constant) is no slot at all, so a change to a local
 * constant inside a function is a change to that function.
 */
import { parseAst } from "vitest/node";

const FUNCTION_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);

function keyName(key, computed) {
  if (computed) return "[computed]";
  if (key.type === "Identifier") return key.name;
  if (key.type === "PrivateIdentifier") return `#${key.name}`;
  if (key.type === "Literal") return String(key.value);
  return "[computed]";
}

/** The name a node gives the slot it opens, or undefined if it opens none. */
function slotName(node) {
  switch (node.type) {
    case "FunctionDeclaration":
    case "FunctionExpression":
    case "ClassDeclaration":
    case "ClassExpression":
      return node.id?.name;
    case "VariableDeclarator":
      return node.id.type === "Identifier" ? node.id.name : undefined;
    case "MethodDefinition":
    case "PropertyDefinition":
    case "TSAbstractMethodDefinition":
    case "Property":
      return keyName(node.key, node.computed);
    case "AssignmentExpression":
      if (node.left.type === "Identifier") return node.left.name;
      if (node.left.type === "MemberExpression") {
        return keyName(node.left.property, node.left.computed);
      }
      return undefined;
    case "ExportDefaultDeclaration":
      return node.declaration.id ? undefined : "default";
    default:
      return undefined;
  }
}

function langOf(path) {
  if (path.endsWith(".tsx")) return "tsx";
  if (/\.[cm]?ts$/.test(path)) return "ts";
  if (path.endsWith(".jsx")) return "jsx";
  return "js";
}

/**
 * Every slot of a source file that contains a function, as { key, start, end }
 * in source offsets, sorted by start and then longest first.
 */
export function functionScopes(source, path) {
  const ast = parseAst(source, { lang: langOf(path) });
  const scopes = [];
  const walk = (node, names) => {
    const name = slotName(node);
    let inner = name === undefined ? names : [...names, name];
    // `this.x = ...` in a constructor is the class member x. The TypeScript
    // transform turns a class field (`x = () => ...`) into exactly that, so
    // the source and the code that ran must agree on `Class.x`.
    if (
      node.type === "AssignmentExpression" &&
      node.left.type === "MemberExpression" &&
      node.left.object.type === "ThisExpression" &&
      names.at(-1) === "constructor"
    ) {
      inner = [...names.slice(0, -1), name];
    }
    let hasFunction = FUNCTION_TYPES.has(node.type);
    for (const [field, child] of Object.entries(node)) {
      if (field === "type" || child === null || typeof child !== "object") continue;
      for (const c of Array.isArray(child) ? child : [child]) {
        if (c && typeof c.type === "string") hasFunction = walk(c, inner) || hasFunction;
      }
    }
    if (name !== undefined && hasFunction) {
      scopes.push({ key: inner.join("."), start: node.start, end: node.end });
    }
    return hasFunction;
  };
  walk(ast, []);
  return scopes.sort((a, b) => a.start - b.start || b.end - a.end);
}

/**
 * A field whose Identifier names something other than a binding read: a
 * declaration's own name, a non-computed property or member name.
 */
function isNameSlot(parent, field) {
  if (field === "id") return true;
  if (field === "key") return !parent.computed;
  return field === "property" && parent.type === "MemberExpression" && !parent.computed;
}

/**
 * The module-level declarations of a file (constants, enums, classes) and
 * where the file reads each one, for changes outside any function: a schema,
 * table or enum reaches tests only through the functions that read it.
 * `chains` holds the scope chain at every read inside a function; `feeds`
 * names the other declarations that read it outside any function, whose own
 * readers it reaches too. Reads are matched by name within this file only, so
 * a shadowing local counts as a read and another module's import does not.
 */
export function moduleBindings(source, path, scopes) {
  const ast = parseAst(source, { lang: langOf(path) });
  const bindings = [];
  for (const statement of ast.body) {
    const exported = statement.type === "ExportNamedDeclaration";
    const decl = exported ? statement.declaration : statement;
    if (!decl) continue;
    if (decl.type === "VariableDeclaration") {
      // The first declarator's range starts at the statement, so a change to
      // `export const` itself belongs to it.
      decl.declarations.forEach((d, i) => {
        if (d.id.type !== "Identifier") return;
        const start = i === 0 ? statement.start : d.start;
        bindings.push({ name: d.id.name, exported, start, end: d.end });
      });
    } else if ((decl.type === "TSEnumDeclaration" || decl.type === "ClassDeclaration") && decl.id) {
      bindings.push({ name: decl.id.name, exported, start: statement.start, end: statement.end });
    }
  }
  const byName = new Map(bindings.map((b) => [b.name, { ...b, chains: [], feeds: new Set() }]));
  const walk = (node, parent, field) => {
    const binding = node.type === "Identifier" ? byName.get(node.name) : undefined;
    if (binding && !(parent && isNameSlot(parent, field))) {
      const chain = scopeChain(scopes, node.start);
      if (chain.length) binding.chains.push(chain);
      else {
        const owner = bindings.find((b) => b.start <= node.start && node.start < b.end);
        if (owner && owner.name !== node.name) binding.feeds.add(owner.name);
      }
    }
    for (const [key, child] of Object.entries(node)) {
      if (key === "type" || child === null || typeof child !== "object") continue;
      for (const c of Array.isArray(child) ? child : [child]) {
        if (c && typeof c.type === "string") walk(c, node, key);
      }
    }
  };
  walk(ast, null, null);
  return [...byName.values()];
}

/**
 * The declaration around a module-level offset, the scope chains of every
 * function that reads it, directly or through declarations it feeds, and the
 * exported names among it and those declarations; null when the offset is in
 * no declaration (an import, a top-level call).
 */
export function bindingReaders(bindings, offset) {
  const binding = bindings.find((b) => b.start <= offset && offset < b.end);
  if (!binding) return null;
  const byName = new Map(bindings.map((b) => [b.name, b]));
  const seen = new Set([binding.name]);
  const queue = [binding];
  const chains = [];
  const exportedNames = [];
  while (queue.length) {
    const b = queue.shift();
    chains.push(...b.chains);
    if (b.exported) exportedNames.push(b.name);
    for (const name of b.feeds) {
      if (!seen.has(name)) {
        seen.add(name);
        queue.push(byName.get(name));
      }
    }
  }
  return { name: binding.name, exportedNames, chains };
}

// Nodes whose every line is content: a multi-line string, template or JSX text.
const TEXT_TYPES = new Set(["Literal", "LoopElement", "JSXText"]);

/**
 * The 1-based lines of a file that hold code. The parser drops comments, so a
 * line holds code when a node starts or ends on it or a text node spans it; a
 * non-blank line that does neither is a comment.
 */
export function codeLines(source, path) {
  const ast = parseAst(source, { lang: langOf(path) });
  const starts = lineOffsets(source);
  const lineOf = (offset) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  const lines = new Set();
  const walk = (node) => {
    if (node.end > node.start) {
      const first = lineOf(node.start);
      const last = lineOf(node.end - 1);
      if (TEXT_TYPES.has(node.type)) for (let l = first; l <= last; l++) lines.add(l);
      else {
        lines.add(first);
        lines.add(last);
      }
    }
    for (const [field, child] of Object.entries(node)) {
      if (field === "type" || child === null || typeof child !== "object") continue;
      for (const c of Array.isArray(child) ? child : [child]) {
        if (c && typeof c.type === "string") walk(c);
      }
    }
  };
  for (const statement of ast.body) walk(statement);
  return lines;
}

/** Every module specifier a file imports or re-exports, static or a literal dynamic import. */
export function importSpecifiers(source, path) {
  const ast = parseAst(source, { lang: langOf(path) });
  const specifiers = new Set();
  const walk = (node) => {
    if (
      (node.type === "ImportDeclaration" ||
        node.type === "ExportNamedDeclaration" ||
        node.type === "ExportAllDeclaration" ||
        node.type === "ImportExpression") &&
      node.source?.type === "Literal" &&
      typeof node.source.value === "string"
    ) {
      specifiers.add(node.source.value);
    }
    for (const [field, child] of Object.entries(node)) {
      if (field === "type" || child === null || typeof child !== "object") continue;
      for (const c of Array.isArray(child) ? child : [child]) {
        if (c && typeof c.type === "string") walk(c);
      }
    }
  };
  walk(ast);
  return specifiers;
}

/** Keys of the slots around an offset, innermost first. */
export function scopeChain(scopes, offset) {
  const chain = [];
  for (const s of scopes) {
    if (s.start > offset) break;
    if (offset < s.end) chain.unshift(s.key);
  }
  return chain;
}

/** Offset of the start of each line; index 0 is line 1. */
export function lineOffsets(source) {
  const starts = [0];
  for (let i = 0; i < source.length; i++) if (source[i] === "\n") starts.push(i + 1);
  return starts;
}
