import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Exercises `unc/checked-runtime-command-mock` end to end by running oxlint
 * over fixtures. A test that replaces `sendRuntimeCommand` or
 * `sendCommandWithAck` with anything but the checked mocks skips the real wire
 * serialization, so a malformed command id passes the test and throws only at
 * the real socket boundary.
 *
 * Importing the helper module is not enough, so a positive fixture imports it
 * and still installs a plain `vi.fn`. Fixtures live in a temp dir outside the
 * repo so `.oxlintrc.json` ignore patterns and other rules cannot touch them.
 */

const APP_ROOT = path.resolve(__dirname, "../../");
const OXLINT = path.join(APP_ROOT, "node_modules/.bin/oxlint");

const PREAMBLE = `
declare const vi: {
  mock: (path: string, factory: () => Promise<object> | object) => void;
  fn: (impl?: object) => object;
  spyOn: (target: object, name: string) => object;
};
declare function acceptRuntimeCommand(): Promise<object>;
declare function checkedRuntimeCommandMock(impl?: object): object;
declare function checkedCommandWithAckMock(impl?: object): object;
declare function checkedSpyOn(target: object, name: string): object;
declare const commands: { sendRuntimeCommand: () => void };
declare const holder: { sendRuntimeCommand: object };
`;

/**
 * Each fixture is `name -> source`. The line the rule must report carries the
 * `// REPORTS` marker, so the expectations move with the code.
 */
const MARKER = "// REPORTS";
const FIXTURES: Record<string, string> = {
  // The helper is imported, but the factory still installs an unchecked vi.fn.
  "positive-vi-fn-with-helper.ts": `${PREAMBLE}
vi.mock("@/server/runtime/commands", async () => {
  const { acceptRuntimeCommand } = await import("../helpers/runtime-command-mocks");
  return {
    sendRuntimeCommand: vi.fn(acceptRuntimeCommand), ${MARKER}
  };
});
`,
  "positive-plain-function.ts": `${PREAMBLE}
vi.mock("@/server/runtime/connection", () => ({
  sendCommandWithAck: async () => ({ accepted: true }), ${MARKER}
}));
`,
  "positive-shorthand.ts": `${PREAMBLE}
const sendRuntimeCommand = vi.fn();
export const mod = { sendRuntimeCommand }; ${MARKER}
`,
  // The wrong factory for the function it stands in for.
  "positive-crossed-factory.ts": `${PREAMBLE}
vi.mock("@/server/runtime/connection", () => ({
  sendCommandWithAck: checkedRuntimeCommandMock(), ${MARKER}
}));
`,
  "positive-spy-on.ts": `${PREAMBLE}
export const spy = vi.spyOn(commands, "sendRuntimeCommand"); ${MARKER}
`,
  "negative-checked-factories.ts": `${PREAMBLE}
vi.mock("@/server/runtime/commands", () => ({
  sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand),
}));
vi.mock("@/server/runtime/connection", () => ({
  sendCommandWithAck: checkedCommandWithAckMock(),
}));
`,
  // A hoisted holder's property is checked where the holder is built.
  "negative-holder-reference.ts": `${PREAMBLE}
vi.mock("@/server/runtime/commands", () => ({
  sendRuntimeCommand: holder.sendRuntimeCommand,
}));
`,
  "negative-checked-spy.ts": `${PREAMBLE}
export const spy = checkedSpyOn(commands, "sendRuntimeCommand");
`,
  // Destructuring names the function without replacing it.
  "negative-destructure.ts": `${PREAMBLE}
export async function load() {
  const { sendRuntimeCommand } = await import("@/server/runtime/commands");
  return sendRuntimeCommand;
}
`,
  "negative-other-spy.ts": `${PREAMBLE}
export const spy = vi.spyOn(commands, "isRuntimeConnected");
`,
};

interface OxlintDiagnostic {
  code: string;
  filename: string;
  labels?: { span: { line: number } }[];
}
interface OxlintJsonReport {
  diagnostics: OxlintDiagnostic[];
  number_of_files: number;
}

/** `--format json`: the human renderer changes shape with the terminal. */
function runOxlint(rules: string[], fixtures: Record<string, string>): OxlintJsonReport {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unc-lint-fixtures-"));
  try {
    for (const [name, source] of Object.entries(fixtures)) {
      fs.writeFileSync(path.join(dir, name), source);
    }
    fs.writeFileSync(
      path.join(dir, ".oxlintrc.json"),
      JSON.stringify({
        plugins: [],
        categories: { correctness: "off" },
        jsPlugins: [{ name: "unc", specifier: path.join(APP_ROOT, "lint/unc-plugin.mjs") }],
        rules: Object.fromEntries(rules.map((rule) => [`unc/${rule}`, "error"])),
      }),
    );
    const args = ["--config", path.join(dir, ".oxlintrc.json"), "--format", "json", dir];
    let output: string;
    try {
      output = execFileSync(OXLINT, args, { cwd: dir, encoding: "utf8" });
    } catch (err) {
      // oxlint exits non-zero when it reports. Only stdout carries the JSON.
      const failure = err as { stdout?: string };
      output = failure.stdout ?? "";
    }
    try {
      return JSON.parse(output) as OxlintJsonReport;
    } catch {
      throw new Error(`oxlint did not return JSON:\n${output}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function reportedSites(report: OxlintJsonReport, rule: string): string[] {
  return report.diagnostics
    .filter((diagnostic) => diagnostic.code.includes(rule))
    .map((diagnostic) => {
      const line = diagnostic.labels?.[0]?.span.line;
      return `${path.basename(diagnostic.filename)}:${String(line ?? "?")}`;
    })
    .sort((a, b) => a.localeCompare(b));
}

function markedSites(fixtures: Record<string, string>, marker = MARKER, offset = 0): string[] {
  return Object.entries(fixtures)
    .flatMap(([name, source]) =>
      source
        .split("\n")
        .flatMap((line, index) =>
          line.includes(marker) ? [`${name}:${String(index + 1 + offset)}`] : [],
        ),
    )
    .sort((a, b) => a.localeCompare(b));
}

describe("unc/checked-runtime-command-mock", () => {
  const rule = "checked-runtime-command-mock";
  const report = runOxlint([rule], FIXTURES);
  const reported = reportedSites(report, rule);
  const expected = markedSites(FIXTURES);

  it("lints every fixture", () => {
    expect(report.number_of_files).toBe(Object.keys(FIXTURES).length);
  });

  it("reports every unchecked replacement of a send function", () => {
    expect(reported).toEqual(expected);
    expect(expected.length).toBe(5);
  });

  it("leaves the checked mocks, holders, destructuring and other spies alone", () => {
    expect(reported.filter((hit) => hit.startsWith("negative-"))).toEqual([]);
  });
});

describe("unc/no-runtime-dynamic-import", () => {
  const rule = "no-runtime-dynamic-import";
  const exemptionRule = "dynamic-import-exemption";
  const exemptionAbove = "// EXPECT EXEMPTION DIAGNOSTIC BELOW";
  const importLine = 'export const load = () => import("./renderer");';
  const target = `unc/${rule}`;
  const helper = 'import { lazyComponent } from "@/components/lazy-component";';
  const fixtures: Record<string, string> = {
    "static-import.ts": 'import { component } from "./component";',
    "type-import.ts": 'type Component = import("./component").Component;',
    "runtime-import.ts": `export const component = import("./component"); ${MARKER}`,
    "runtime-import.mts": `export const component = await import("./component"); ${MARKER}`,
    "computed.ts": `
"use client";
${helper}
declare const path: string;
export const Component = lazyComponent(() => import(path)); ${MARKER}
`,
    "client.tsx": `
"use client";
${helper}
export const Default = lazyComponent(() => import("./default"));
export const Named = lazyComponent(() => import("./named").then((m) => m.Named));
`,
    "aliased.tsx": `
"use client";
import { lazyComponent as load } from "@/components/lazy-component";
export const Component = load(() => import("./component"));
`,
    "server.tsx": `
${helper}
export const Component = lazyComponent(() => import("./component")); ${MARKER}
`,
    "late-client-string.tsx": `
${helper}
"use client";
export const Component = lazyComponent(() => import("./component")); ${MARKER}
`,
    "shadowed.tsx": `
"use client";
${helper}
export const Component = lazyComponent(() => import("./component"));
export function withLoader(lazyComponent: (load: () => Promise<object>) => object) {
  return lazyComponent(() => import("./component")); ${MARKER}
}
`,
    "wrong-module.tsx": `
"use client";
import { lazyComponent } from "./other-loader";
export const Component = lazyComponent(() => import("./component")); ${MARKER}
`,
    "later-argument.tsx": `
"use client";
${helper}
export const Component = lazyComponent(
  () => import("./first"),
  () => import("./later"), ${MARKER}
);
`,
    "arbitrary-then.tsx": `
"use client";
${helper}
export const Component = lazyComponent(() => import("./component").then((m) => wrap(m))); ${MARKER}
`,
    "multi-rule-disable.ts": `
${exemptionAbove}
// oxlint-disable-next-line eslint/no-console, ${target}
${importLine}
`,
    "unrelated-directive.ts": `
// eslint-disable-next-line eslint/no-console -- Consider ${target} separately.
${importLine} ${MARKER}
`,
    "blanket-no-import.ts": `
// oxlint-disable-next-line
type Renderer = import("./renderer").Renderer;
`,
    "blanket-unrelated.ts": `
// oxlint-disable-next-line
console.log("An unrelated line");
// oxlint-disable-next-line ${target} -- Load the renderer only when needed.
${importLine}
`,
    "blanket-client-loader.tsx": `
"use client";
${helper}
// oxlint-disable-next-line
export const Component = lazyComponent(() => import("./component").then((m) => m.Component));
`,
  };

  for (const prefix of ["oxlint", "eslint"]) {
    fixtures[`${prefix}-no-reason.ts`] = `
${exemptionAbove}
// ${prefix}-disable-next-line ${target}
${importLine}
`;
    fixtures[`${prefix}-blank-reason.ts`] = `
${exemptionAbove}
/* ${prefix}-disable-next-line ${target} --   */
${importLine}
`;
    fixtures[`${prefix}-missing-delimiter-space.ts`] = `
${exemptionAbove}
// ${prefix}-disable-next-line ${target} --Not spaced.
${importLine}
`;
    fixtures[`${prefix}-same-line-no-reason.ts`] = `
${exemptionAbove}
${importLine} // ${prefix}-disable-line ${target}
`;
    fixtures[`${prefix}-block-disable.ts`] = `
const marker = true;
${exemptionAbove}
/* ${prefix}-disable ${target} -- Load the dev-only parser. */
${importLine}
export const loadOther = () => import("./other");
${exemptionAbove}
/* ${prefix}-enable ${target} */
`;
    fixtures[`${prefix}-file-disable.ts`] = `
${exemptionAbove}
/* ${prefix}-disable ${target} -- Load the dev-only parser. */
${importLine}
`;
    fixtures[`${prefix}-blanket-next-line.ts`] = `
${exemptionAbove}
// ${prefix}-disable-next-line
${importLine}
`;
    fixtures[`${prefix}-multiline-blanket.ts`] = `
${exemptionAbove}
/* ${prefix}-disable-next-line
*/ ${importLine}
`;
    fixtures[`${prefix}-multiline-named.ts`] = `
${exemptionAbove}
/* ${prefix}-disable-next-line ${target} -- Load the renderer
   only when needed. */
${importLine}
`;
    const twoImports =
      'export const load = () => Promise.all([import("./renderer"), import("./other")]);';
    fixtures[`${prefix}-two-next-line.ts`] = `
${exemptionAbove}
// ${prefix}-disable-next-line ${target} -- Load the renderer only when needed.
${twoImports}
`;
    fixtures[`${prefix}-two-same-line.ts`] = `
${exemptionAbove}
${twoImports} // ${prefix}-disable-line ${target} -- Load the renderer only when needed.
`;
    fixtures[`${prefix}-exempt.ts`] = `
// ${prefix}-disable-next-line ${target} -- Open the renderer only when needed.
${importLine}
export const loadOther = () => import("./other"); // ${prefix}-disable-line ${target} -- Ditto.
`;
  }

  fixtures["loader-plus-exempt.tsx"] = `
"use client";
${helper}
// oxlint-disable-next-line ${target} -- Boot the dev-only parser when requested.
export const Component = lazyComponent(() => import("./component")); ${importLine}
`;

  it("reports only unexempted runtime imports and invalid exemption directives", () => {
    const report = runOxlint([rule, exemptionRule], fixtures);
    expect(report.number_of_files).toBe(Object.keys(fixtures).length);
    expect(reportedSites(report, rule)).toEqual(markedSites(fixtures));
    expect(reportedSites(report, exemptionRule)).toEqual(markedSites(fixtures, exemptionAbove, 1));
  });
});
