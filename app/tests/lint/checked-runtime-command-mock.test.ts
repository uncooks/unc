import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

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

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unc-lint-runtime-mock-"));
afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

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
function runOxlint(): OxlintJsonReport {
  for (const [name, source] of Object.entries(FIXTURES)) {
    fs.writeFileSync(path.join(dir, name), source);
  }
  fs.writeFileSync(
    path.join(dir, ".oxlintrc.json"),
    JSON.stringify({
      plugins: [],
      categories: {},
      jsPlugins: [{ name: "unc", specifier: path.join(APP_ROOT, "lint/unc-plugin.mjs") }],
      rules: { "unc/checked-runtime-command-mock": "error" },
    }),
  );
  const args = ["--config", path.join(dir, ".oxlintrc.json"), "--format", "json", dir];
  let output = "";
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
}

const report = runOxlint();
const reported = report.diagnostics
  .filter((diagnostic) => diagnostic.code.includes("checked-runtime-command-mock"))
  .map((diagnostic) => {
    const line = diagnostic.labels?.[0]?.span.line;
    return `${path.basename(diagnostic.filename)}:${String(line ?? "?")}`;
  })
  .sort((a, b) => a.localeCompare(b));

describe("unc/checked-runtime-command-mock", () => {
  const expected = Object.entries(FIXTURES)
    .flatMap(([name, source]) =>
      source
        .split("\n")
        .flatMap((line, index) => (line.includes(MARKER) ? [`${name}:${String(index + 1)}`] : [])),
    )
    .sort((a, b) => a.localeCompare(b));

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
