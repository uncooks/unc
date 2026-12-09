import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "@typescript/typescript6";
import { describe, expect, it } from "vitest";

const sourceRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../src");
const openingExports = new Set(["openSealedSecret"]);
const allowlist = new Set(["server/kbs/backfill.ts"]);

function files(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const name = join(directory, entry.name);
    return entry.isDirectory() ? files(name) : /\.[cm]?[jt]sx?$/.test(name) ? [name] : [];
  });
}

/** Parse aliases and module access so whitespace and local renames cannot hide an opening import. */
function openingReferences(source: string): string[] {
  const file = ts.createSourceFile(
    "source.tsx",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const violations: string[] = [];
  function visit(node: ts.Node): void {
    if (ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) {
      const imported = (node.propertyName ?? node.name).text;
      if (openingExports.has(imported)) violations.push(`named:${imported}`);
    }
    if (
      ts.isExportDeclaration(node) &&
      !node.exportClause &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      /(?:hpke-node|sealed-secret)$/.test(node.moduleSpecifier.text)
    ) {
      violations.push(`export-all:${node.moduleSpecifier.text}`);
    }
    if (ts.isPropertyAccessExpression(node) && openingExports.has(node.name.text))
      violations.push(`property:${node.name.text}`);
    if (
      ts.isElementAccessExpression(node) &&
      ts.isStringLiteralLike(node.argumentExpression) &&
      openingExports.has(node.argumentExpression.text)
    )
      violations.push(`element:${node.argumentExpression.text}`);
    if (
      ts.isBindingElement(node) &&
      node.propertyName &&
      (ts.isIdentifier(node.propertyName) || ts.isStringLiteralLike(node.propertyName)) &&
      openingExports.has(node.propertyName.text)
    )
      violations.push(`binding:${node.propertyName.text}`);
    if (
      ts.isBindingElement(node) &&
      !node.propertyName &&
      ts.isIdentifier(node.name) &&
      openingExports.has(node.name.text)
    )
      violations.push(`binding:${node.name.text}`);
    ts.forEachChild(node, visit);
  }
  visit(file);
  return violations;
}

describe("customer secret opening boundary", () => {
  it("confines opening imports and namespace access to the exact backfill module", () => {
    const violations: string[] = [];
    for (const file of files(sourceRoot)) {
      const name = relative(sourceRoot, file).replaceAll("\\", "/");
      if (allowlist.has(name)) continue;
      for (const violation of openingReferences(readFileSync(file, "utf8")))
        violations.push(`${name}:${violation}`);
    }
    expect(violations).toEqual([]);
    expect([...allowlist]).toEqual(["server/kbs/backfill.ts"]);
  });

  it("contains no application key-release seam", () => {
    expect(
      files(sourceRoot)
        .filter((file) => readFileSync(file, "utf8").includes("app-seam"))
        .map((file) => relative(sourceRoot, file)),
    ).toEqual([]);
  });

  it("removes plaintext credential helpers", () => {
    const violations: string[] = [];
    const removed = new Set([
      "openGitToken",
      "resolveMcpServerHeaders",
      "forwardMcpProviderRequest",
      "GitCredentialService",
    ]);
    for (const file of files(sourceRoot)) {
      const parsed = ts.createSourceFile(
        file,
        readFileSync(file, "utf8"),
        ts.ScriptTarget.Latest,
        true,
      );
      function visit(node: ts.Node): void {
        if (ts.isIdentifier(node) && removed.has(node.text))
          violations.push(`${relative(sourceRoot, file)}:${node.text}`);
        ts.forEachChild(node, visit);
      }
      visit(parsed);
    }
    expect(violations).toEqual([]);
  });

  it("removes customer-credential HTTP handlers and adapters", () => {
    for (const name of [
      "server/git/github.ts",
      "server/git/gitlab.ts",
      "server/mcp/proxy-handler.ts",
      "app/api/mcp-proxy/[serverId]/route.ts",
    ])
      expect(existsSync(join(sourceRoot, name)), name).toBe(false);
  });

  it.each([
    'import { openSealedSecret as decrypt } from "@/server/kbs/hpke-node";',
    'export { openSealedSecret as decrypt } from "./hpke-node";',
    'export * from "./hpke-node";',
    'import * as hpke from "./hpke-node"; hpke.openSealedSecret(key, value);',
    'const hpke = await import("./hpke-node"); hpke["openSealedSecret"](key, value);',
    "const { openSealedSecret: decrypt } = hpke;",
    "const { openSealedSecret } = hpke;",
  ])("detects opening reference: %s", (source) => {
    expect(openingReferences(source).length).toBeGreaterThan(0);
  });

  it("allows public key generation, sealing and account-key wrapping exports", () => {
    expect(
      openingReferences(
        'import { generateAccountKeyPair, sealBytes, unwrapPrivateKey } from "./hpke-node";',
      ),
    ).toEqual([]);
    expect(
      openingReferences('import * as hpke from "./hpke-node"; hpke.sealBytes(key, value);'),
    ).toEqual([]);
    expect(openingReferences('// import { openSealedSecret } from "./hpke-node";')).toEqual([]);
  });
});
