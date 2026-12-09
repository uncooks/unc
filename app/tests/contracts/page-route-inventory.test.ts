import { describe, expect, it } from "vitest";
import ts from "@typescript/typescript6";
import path from "node:path";
import { readdir, readFile } from "node:fs/promises";

describe("page-route-inventory", () => {
  // The `typescript` 7 package has no compiler API. `@typescript/typescript6` is
  // the TS 6 compiler API, published to run side by side with TS 7.

  interface RouteProof {
    spec: string;
    title: string;
    navigation: string;
    contextQuery?: string;
  }

  const ROUTE_PROOFS = {
    // The signed-in landing. NOT `/`: the origin root is served by nginx (the
    // promo site) ahead of this app, so the dashboard lives one segment down.
    "/home": {
      spec: "page-routes.spec.ts",
      title: "page route contract: home, project, and task pages navigate",
      navigation: 'page.goto("/home")',
    },
    "/:accountSlug/:projectSlug": {
      spec: "page-routes.spec.ts",
      title: "page route contract: home, project, and task pages navigate",
      navigation: "page.goto(`/${seed.organizationHandle}/${projectSlug}`)",
    },
    "/:accountSlug/:projectSlug/:taskNumber": {
      spec: "page-routes.spec.ts",
      title: "page route contract: home, project, and task pages navigate",
      navigation:
        "page.goto(`/${seed.organizationHandle}/${projectSlug}/${String(taskRow.number)}`)",
    },
    // No `/documents` index route: the left sidebar's Docs pane is the project's
    // document index, so `documents` is only ever a path parent here.
    //
    // `new` is a static segment and therefore matched ahead of `:documentWire`;
    // nothing can collide with it because a document wire is always `doc_<n>`.
    "/:accountSlug/:projectSlug/documents/new": {
      spec: "documents-library.spec.ts",
      title: "new document page creates a Library document and lands on it",
      navigation: "page.goto(`/${seed.organizationHandle}/${projectSlug}/documents/new`)",
    },
    "/:accountSlug/:projectSlug/documents/:documentWire": {
      spec: "capstone-surfaces.spec.ts",
      title: "canonical document page links back to its owning task",
      navigation:
        "page.goto(`/${seed.organizationHandle}/${projectSlug}/documents/doc_${String(collab.document.seq)}`)",
    },
    "/:accountSlug/:projectSlug/documents/:documentWire/revisions/:revisionId": {
      spec: "documents-library.spec.ts",
      title: "exact document revision route preserves the snapshot as one body",
      navigation:
        "page.goto(`/${seed.organizationHandle}/${projectSlug}/documents/doc_${String(document.seq)}/revisions/${revisionId}?actingTaskId=${encodeURIComponent(task.id)}`)",
      contextQuery: "actingTaskId",
    },
    "/login": {
      spec: "auth.spec.ts",
      title: "shows error for wrong password",
      navigation: 'page.goto("/login")',
    },
    "/email-change": {
      spec: "account-settings.spec.ts",
      title: "changes the login email from Profile once the new address is confirmed",
      navigation: 'page.goto("/email-change?error=EMAIL_TAKEN")',
    },
    "/login/complete": {
      spec: "auth.spec.ts",
      title: "login completion refuses a missing session",
      navigation: 'page.goto("/login/complete")',
    },
    "/forgot-password": {
      spec: "auth.spec.ts",
      title: "forgot password emails a reset link that sets a new password",
      navigation: 'page.goto("/forgot-password")',
    },
    // The emailed link carries the token, so the spec navigates to it verbatim.
    "/reset-password": {
      spec: "auth.spec.ts",
      title: "forgot password emails a reset link that sets a new password",
      navigation: "page.goto(link)",
    },
    "/onboarding": {
      spec: "onboarding-first-run.spec.ts",
      title:
        "first-run onboarding resumes runtime and forge redirects, offers each repository source and completes once",
      navigation: 'page.goto("/onboarding")',
    },
    "/claim/:token": {
      spec: "capstone-surfaces.spec.ts",
      title: "claim pages: invalid, terminal, disabled, signed, and redemption branches",
      navigation: "page.goto(`/claim/${claims.invalid.token}`)",
    },
    "/invitations/:token": {
      spec: "capstone-surfaces.spec.ts",
      title: "invitation pages: invalid and terminal branches are non-consuming",
      navigation: "page.goto(`/invitations/${invitations.invalid.token}`)",
    },
    // Internal fixture-only gallery. Its server gate permits E2E_DB=pglite even
    // when Playwright serves a production build; this proof exercises that
    // deliberate test-only opening and the shared frozen presentation output.
    "/embed/slack/result/:token": {
      spec: "slack-review-embed.spec.ts",
      title:
        "A document line expands to its body, and Request changes sends the note to the coordinator",
      navigation: "page.goto(`${origin()}${path}`)",
    },
    // Every other /embed path: the bare embed 404, never the root redirect.
    "/embed/[[...rest]]": {
      spec: "slack-review-embed.spec.ts",
      title:
        "Paths under /embed that are not a review link return a bare 404 with the embed headers",
      navigation: "page.goto(`${origin()}/embed/other`)",
    },
    "/fixtures/drawer-popups": {
      spec: "page-routes.spec.ts",
      title: "gated fixture-only popups over a drawer take pointer and keyboard input",
      navigation: 'page.goto("/fixtures/drawer-popups")',
    },
    "/fixtures/task-state": {
      spec: "page-routes.spec.ts",
      title: "gated fixture-only task-state gallery renders frozen presentation primitives",
      navigation: 'page.goto("/fixtures/task-state")',
    },
    "/internal/wireframe-capture/:token": {
      spec: "wireframe-render-parity.spec.ts",
      title: "saved viewer and private capture render exact revisions pixel-for-pixel",
      navigation: "page.goto(`${origin}${oldCapture.path}`)",
    },
  } as const satisfies Record<string, RouteProof>;

  const DEFAULT_PAGE_EXTENSIONS = ["tsx", "ts", "jsx", "js"] as const;

  function configuredPageExtensions(configSource: string): string[] {
    const source = ts.createSourceFile(
      "next.config.ts",
      configSource,
      ts.ScriptTarget.Latest,
      true,
    );
    const bindings = new Map<string, ts.Expression>();
    let exported: ts.Expression | undefined;
    for (const statement of source.statements) {
      if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          if (ts.isIdentifier(declaration.name) && declaration.initializer)
            bindings.set(declaration.name.text, declaration.initializer);
        }
      }
      if (ts.isExportAssignment(statement)) exported = statement.expression;
    }
    const dereference = (expression: ts.Expression): ts.Expression => {
      if (!ts.isIdentifier(expression)) return expression;
      const value = bindings.get(expression.text);
      if (!value) throw new Error(`Unsupported dynamic Next config identifier: ${expression.text}`);
      return dereference(value);
    };
    const arrayValue = (expression: ts.Expression): string[] => {
      const value = dereference(expression);
      if (!ts.isArrayLiteralExpression(value))
        throw new Error("pageExtensions must resolve to a static array");
      return value.elements.flatMap((element) => {
        if (ts.isStringLiteral(element)) return [element.text];
        if (ts.isSpreadElement(element)) return arrayValue(element.expression);
        throw new Error("pageExtensions contains a non-static value");
      });
    };
    const propertyValue = (expression: ts.Expression): ts.Expression | undefined => {
      const value = dereference(expression);
      if (!ts.isObjectLiteralExpression(value))
        throw new Error("Next config must resolve to a static object");
      let found: ts.Expression | undefined;
      for (const property of value.properties) {
        if (ts.isSpreadAssignment(property)) {
          const spread = propertyValue(property.expression);
          if (spread) found = spread;
        } else if (
          ts.isPropertyAssignment(property) &&
          property.name.getText(source) === "pageExtensions"
        ) {
          found = property.initializer;
        } else if (
          ts.isShorthandPropertyAssignment(property) &&
          property.name.text === "pageExtensions"
        ) {
          found = bindings.get("pageExtensions");
          if (!found) throw new Error("Unresolved pageExtensions shorthand");
        }
      }
      return found;
    };
    if (!exported) throw new Error("Next config has no default export");
    const configured = propertyValue(exported);
    return configured ? arrayValue(configured) : [...DEFAULT_PAGE_EXTENSIONS];
  }

  function isPageFile(name: string, extensions: readonly string[]): boolean {
    return extensions.some((extension) => name === `page.${extension}`);
  }

  async function pageFiles(dir: string, extensions: readonly string[]): Promise<string[]> {
    const entries = await readdir(dir, { withFileTypes: true });
    const nested = await Promise.all(
      entries.map(async (entry) => {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) return pageFiles(full, extensions);
        return entry.isFile() && isPageFile(entry.name, extensions) ? [full] : [];
      }),
    );
    return nested.flat();
  }

  function pageRoute(file: string, appDir: string): string {
    const segments = path
      .relative(appDir, path.dirname(file))
      .split(path.sep)
      .filter((segment) => segment !== "." && !/^\(.+\)$/.test(segment))
      .map((segment) => segment.replace(/^\[([^\]]+)\]$/, ":$1"));
    return `/${segments.join("/")}`;
  }

  /**
   * A call's source text, with formatting taken out of it.
   *
   * These contracts identify a call by what it reads as, and `getText` returns it
   * exactly as written — so an `oxfmt` pass that wraps `page.goto(\n  `…`,\n)`
   * across three lines stops matching the one-line form the proof names, and the
   * contract fails over whitespace while the test it guards is untouched. Runs of
   * whitespace collapse away and a trailing comma before `)` goes with them.
   */
  function normalizeCall(text: string): string {
    return text.replaceAll(/\s+/g, "").replaceAll(",)", ")");
  }

  function testContract(
    sourceText: string,
    filename: string,
    title: string,
    navigation: string,
  ): { found: boolean; awaitedNavigation: boolean; assertion: boolean } {
    const source = ts.createSourceFile(filename, sourceText, ts.ScriptTarget.Latest, true);
    const result = { found: false, awaitedNavigation: false, assertion: false };
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && node.expression.getText(source) === "test") {
        const [name, callback] = node.arguments;
        if (
          name &&
          ts.isStringLiteral(name) &&
          name.text === title &&
          callback &&
          (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))
        ) {
          result.found = true;
          const inspect = (child: ts.Node): void => {
            if (ts.isCallExpression(child)) {
              if (
                normalizeCall(child.getText(source)) === normalizeCall(navigation) &&
                ts.isAwaitExpression(child.parent)
              ) {
                result.awaitedNavigation = true;
                navigationEnd = child.end;
              }
              const expression = child.expression.getText(source);
              if (
                navigationEnd !== undefined &&
                child.pos > navigationEnd &&
                /^expect\(.+\)\.(?:to|not\.)/.test(expression)
              )
                result.assertion = true;
            }
            ts.forEachChild(child, inspect);
          };
          let navigationEnd: number | undefined;
          inspect(callback.body);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return result;
  }

  describe("browser page-route contract", () => {
    it("keeps the filesystem page inventory an exact set", async () => {
      const appDir = path.resolve(process.cwd(), "src/app");
      const config = await readFile(path.resolve(process.cwd(), "next.config.ts"), "utf8");
      const routes = (await pageFiles(appDir, configuredPageExtensions(config)))
        .map((file) => pageRoute(file, appDir))
        .sort();

      // Existing issue: orgPath(accountSlug) emits /:accountSlug, but there is no
      // corresponding filesystem page. This inventory records reality and does
      // not silently bless or repair that bare-account routing drift.
      expect(routes).toEqual(Object.keys(ROUTE_PROOFS).sort());
    });

    it.each(Object.entries(ROUTE_PROOFS))(
      "%s maps to a real titled Playwright test with navigation and assertion",
      async (_route, proof) => {
        const filename = path.resolve(process.cwd(), "e2e", proof.spec);
        const sourceText = await readFile(filename, "utf8");
        const contract = testContract(sourceText, filename, proof.title, proof.navigation);
        expect(
          contract.found,
          `${proof.spec} must retain test title ${JSON.stringify(proof.title)}`,
        ).toBe(true);
        expect(contract.awaitedNavigation, `${proof.title} must await ${proof.navigation}`).toBe(
          true,
        );
        expect(
          contract.assertion,
          `${proof.title} must execute a real expect(...).to* assertion`,
        ).toBe(true);
        if ("contextQuery" in proof) {
          expect(proof.navigation).toContain(`?${proof.contextQuery}=`);
        }
      },
    );

    it("rejects comment/string-only navigation and assertion text", () => {
      const fixture = `test("fixture", async () => { /* await page.goto("/"); expect(page).toHaveURL(/./) */ const dead = "expect(page).toHaveURL"; });`;
      expect(testContract(fixture, "fixture.spec.ts", "fixture", 'page.goto("/")')).toEqual({
        found: true,
        awaitedNavigation: false,
        assertion: false,
      });
    });

    it("rejects a task navigation with no subsequent assertion", () => {
      const fixture = `test("fixture", async () => { expect(true).toBe(true); await page.goto(\`/org/project/\${String(taskRow.number)}\`); });`;
      expect(
        testContract(
          fixture,
          "fixture.spec.ts",
          "fixture",
          "page.goto(`/org/project/${String(taskRow.number)}`)",
        ),
      ).toEqual({
        found: true,
        awaitedNavigation: true,
        assertion: false,
      });
    });

    it("includes configured and default TypeScript/JavaScript page filenames", () => {
      const defaults = configuredPageExtensions("export default {};");
      expect(isPageFile("page.ts", defaults)).toBe(true);
      expect(isPageFile("page.js", defaults)).toBe(true);
      expect(configuredPageExtensions('export default { pageExtensions: ["mdx"] };')).toEqual([
        "mdx",
      ]);
      expect(
        configuredPageExtensions(
          'const extensions = ["ts", "js"]; const config = { pageExtensions: extensions }; export default config;',
        ),
      ).toEqual(["ts", "js"]);
      expect(
        configuredPageExtensions(
          'const pageExtensions = ["tsx"]; export default { pageExtensions };',
        ),
      ).toEqual(["tsx"]);
      expect(
        configuredPageExtensions(
          'const base = ["ts"]; const shared = { pageExtensions: [...base, "js"] }; export default { ...shared };',
        ),
      ).toEqual(["ts", "js"]);
      expect(() =>
        configuredPageExtensions(
          "const pageExtensions = makeExtensions(); export default { pageExtensions };",
        ),
      ).toThrow(/static array/);
      expect(isPageFile("page.ts", ["mdx"])).toBe(false);
    });

    it.each(["page.ts", "page.js"])(
      "makes an unproved %s route fail exact coverage",
      (filename) => {
        const appDir = path.join(path.sep, "fixture", "src", "app");
        const discovered = [
          ...Object.keys(ROUTE_PROOFS),
          pageRoute(path.join(appDir, "unproved", filename), appDir),
        ].sort();
        expect(discovered).not.toEqual(Object.keys(ROUTE_PROOFS).sort());
        expect(discovered).toContain("/unproved");
      },
    );
  });
});

describe("non-page-surface-inventory", () => {
  // The `typescript` 7 package has no compiler API. `@typescript/typescript6` is
  // the TS 6 compiler API, published to run side by side with TS 7.

  interface SurfaceProof {
    owner: { file: string; component: string };
    spec: string;
    title: string;
    navigation: string;
    activation: string;
    /** Exact capability assertions required after opening this surface. */
    assertions?: readonly string[];
  }

  // This is deliberately a literal inventory, independent of the proof map. Adding
  // a drawer/modal must update both sides, so an unreviewed surface cannot acquire
  // coverage merely by adding a map entry.
  const NON_PAGE_SURFACE_INVENTORY = [
    "document-drawer",
    "account-settings",
    "organization-settings",
    "project-settings",
  ] as const;

  const SURFACE_PROOFS = {
    "document-drawer": {
      owner: { file: "src/components/unc-ref-drawer.tsx", component: "UncRefDrawer" },
      spec: "capstone-surfaces.spec.ts",
      title: "owning completed task can edit and persist its document",
      navigation:
        "page.goto(`/${seed.organizationHandle}/${projectSlug}/${String(collab.completedTask.number)}`)",
      activation:
        "openDocumentDrawerFromBrief(page, `unc://${projectSlug}/document/${String(collab.document.seq)}`)",
      assertions: ["expect(body).toBeVisible()"],
    },
    "account-settings": {
      owner: {
        file: "src/components/settings/account-settings-modal.tsx",
        component: "AccountSettingsModal",
      },
      spec: "account-settings.spec.ts",
      title: "create a runtime Dedicated to the viewer, open its details, then remove it",
      navigation: 'page.goto("/home")',
      activation: 'openAccountSettings(page, "runtimes")',
    },
    "organization-settings": {
      owner: {
        file: "src/components/settings/org-settings-modal.tsx",
        component: "OrgSettingsModal",
      },
      spec: "org-settings.spec.ts",
      title: "create a Shared runtime, edit its settings and toolchains, then remove it",
      navigation: 'page.goto("/home")',
      activation: 'page.getByTestId("settings-modal-tab-runtimes").click()',
    },
    "project-settings": {
      owner: {
        file: "src/components/settings/project-settings-modal.tsx",
        component: "ProjectSettingsModal",
      },
      spec: "project-settings.spec.ts",
      title:
        "project wizard creates a repository-less project with a description, then attaches a repository",
      navigation: 'page.goto("/login")',
      activation: "openProjectSettings(page, projectId)",
    },
  } as const satisfies Record<string, SurfaceProof>;

  interface ContractResult {
    found: boolean;
    awaitedNavigation: boolean;
    awaitedActivation: boolean;
    laterAssertion: boolean;
    requiredAssertions: string[];
  }

  function verifyInventory(inventory: readonly string[], proofNames: readonly string[]): void {
    expect([...inventory].sort()).toEqual([...proofNames].sort());
  }

  function isRealAssertion(call: ts.CallExpression, source: ts.SourceFile): boolean {
    const expression = call.expression.getText(source);
    return /^expect\(.+\)\.(?:not\.)?(?:to|resolves\.|rejects\.)/.test(expression);
  }

  /**
   * A call's source text, with formatting taken out of it.
   *
   * These contracts identify a call by what it reads as, and `getText` returns it
   * exactly as written — so an `oxfmt` pass that wraps `page.goto(\n  `…`,\n)`
   * across three lines stops matching the one-line form the proof names, and the
   * contract fails over whitespace while the test it guards is untouched. Runs of
   * whitespace collapse away and a trailing comma before `)` goes with them.
   */
  function normalizeCall(text: string): string {
    return text.replaceAll(/\s+/g, "").replaceAll(",)", ")");
  }

  function testContract(
    sourceText: string,
    filename: string,
    title: string,
    navigation: string,
    activation: string,
    requiredAssertions: readonly string[] = [],
  ): ContractResult {
    const source = ts.createSourceFile(filename, sourceText, ts.ScriptTarget.Latest, true);
    const result: ContractResult = {
      found: false,
      awaitedNavigation: false,
      awaitedActivation: false,
      laterAssertion: false,
      requiredAssertions: [],
    };
    const visit = (node: ts.Node): void => {
      // Deliberately accept only runnable test(...), never test.fixme/skip/todo.
      if (ts.isCallExpression(node) && node.expression.getText(source) === "test") {
        const [name, callback] = node.arguments;
        if (
          name &&
          ts.isStringLiteral(name) &&
          name.text === title &&
          callback &&
          (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))
        ) {
          result.found = true;
          let navigationEnd: number | undefined;
          let activationEnd: number | undefined;
          const inspect = (child: ts.Node): void => {
            if (ts.isCallExpression(child)) {
              const callText = normalizeCall(child.getText(source));
              if (callText === normalizeCall(navigation) && ts.isAwaitExpression(child.parent)) {
                result.awaitedNavigation = true;
                navigationEnd = child.end;
              }
              if (
                navigationEnd !== undefined &&
                child.pos > navigationEnd &&
                callText === normalizeCall(activation) &&
                ts.isAwaitExpression(child.parent)
              ) {
                result.awaitedActivation = true;
                activationEnd = child.end;
              }
              if (
                activationEnd !== undefined &&
                child.pos > activationEnd &&
                isRealAssertion(child, source)
              ) {
                result.laterAssertion = true;
              }
              if (
                activationEnd !== undefined &&
                child.pos > activationEnd &&
                requiredAssertions.some((a) => normalizeCall(a) === callText)
              ) {
                result.requiredAssertions.push(callText);
              }
            }
            ts.forEachChild(child, inspect);
          };
          inspect(callback.body);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return result;
  }

  function hasExportedComponent(sourceText: string, filename: string, component: string): boolean {
    const source = ts.createSourceFile(filename, sourceText, ts.ScriptTarget.Latest, true);
    return source.statements.some((statement) => {
      const exported =
        ts.canHaveModifiers(statement) &&
        (ts
          .getModifiers(statement)
          ?.some((modifier: ts.Modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ??
          false);
      return (
        exported &&
        ((ts.isFunctionDeclaration(statement) && statement.name?.text === component) ||
          (ts.isClassDeclaration(statement) && statement.name?.text === component) ||
          (ts.isVariableStatement(statement) &&
            statement.declarationList.declarations.some(
              (declaration) =>
                ts.isIdentifier(declaration.name) && declaration.name.text === component,
            )))
      );
    });
  }

  async function validateProof(proof: SurfaceProof): Promise<ContractResult> {
    const ownerFile = path.resolve(process.cwd(), proof.owner.file);
    const ownerSource = await readFile(ownerFile, "utf8");
    if (!hasExportedComponent(ownerSource, ownerFile, proof.owner.component)) {
      throw new Error(
        `${proof.owner.file} does not export owner component ${proof.owner.component}`,
      );
    }
    const specFile = path.resolve(process.cwd(), "e2e", proof.spec);
    const specSource = await readFile(specFile, "utf8");
    return testContract(
      specSource,
      specFile,
      proof.title,
      proof.navigation,
      proof.activation,
      proof.assertions,
    );
  }

  describe("browser non-page surface contract", () => {
    it("keeps the non-page surface inventory an exact literal set", () => {
      verifyInventory(NON_PAGE_SURFACE_INVENTORY, Object.keys(SURFACE_PROOFS));
    });

    it.each(Object.entries(SURFACE_PROOFS))(
      "%s names a real owner and runnable ordered browser proof",
      async (_surface, proof) => {
        const contract = await validateProof(proof);
        expect(
          contract.found,
          `${proof.spec} must retain runnable test ${JSON.stringify(proof.title)}`,
        ).toBe(true);
        expect(contract.awaitedNavigation, `${proof.title} must await ${proof.navigation}`).toBe(
          true,
        );
        expect(
          contract.awaitedActivation,
          `${proof.title} must later await ${proof.activation}`,
        ).toBe(true);
        expect(
          contract.laterAssertion,
          `${proof.title} must assert after navigation and activation`,
        ).toBe(true);
        const required = "assertions" in proof ? proof.assertions : [];
        expect(new Set(contract.requiredAssertions)).toEqual(new Set(required.map(normalizeCall)));
      },
    );

    it("rejects missing and extra surfaces as inventory drift", () => {
      expect(() => {
        verifyInventory(["document-drawer"], Object.keys(SURFACE_PROOFS));
      }).toThrow();
      expect(() => {
        verifyInventory(
          [...NON_PAGE_SURFACE_INVENTORY, "unreviewed-drawer"],
          Object.keys(SURFACE_PROOFS),
        );
      }).toThrow();
    });

    it("rejects nonexistent owner components and spec files", async () => {
      const proof = SURFACE_PROOFS["account-settings"];
      await expect(
        validateProof({ ...proof, owner: { ...proof.owner, component: "MissingOwner" } }),
      ).rejects.toThrow(/does not export owner component/);
      await expect(validateProof({ ...proof, spec: "missing.spec.ts" })).rejects.toThrow();
    });

    it("rejects comment/string-only activation and assertion text", () => {
      const fixture = `test("fixture", async () => { await page.goto("/"); /* await openDrawer(); expect(drawer).toBeVisible() */ const dead = "await openDrawer(); expect(drawer)"; });`;
      expect(
        testContract(fixture, "fixture.spec.ts", "fixture", 'page.goto("/")', "openDrawer()"),
      ).toEqual({
        found: true,
        awaitedNavigation: true,
        awaitedActivation: false,
        laterAssertion: false,
        requiredAssertions: [],
      });
    });

    it("rejects assertions before activation or navigation", () => {
      const assertionBeforeActivation = `test("fixture", async () => { await page.goto("/"); expect(drawer).toBeVisible(); await openDrawer(); });`;
      expect(
        testContract(
          assertionBeforeActivation,
          "fixture.spec.ts",
          "fixture",
          'page.goto("/")',
          "openDrawer()",
        ),
      ).toEqual({
        found: true,
        awaitedNavigation: true,
        awaitedActivation: true,
        laterAssertion: false,
        requiredAssertions: [],
      });

      const activationBeforeNavigation = `test("fixture", async () => { await openDrawer(); expect(drawer).toBeVisible(); await page.goto("/"); });`;
      expect(
        testContract(
          activationBeforeNavigation,
          "fixture.spec.ts",
          "fixture",
          'page.goto("/")',
          "openDrawer()",
        ),
      ).toEqual({
        found: true,
        awaitedNavigation: true,
        awaitedActivation: false,
        laterAssertion: false,
        requiredAssertions: [],
      });
    });
  });
});
