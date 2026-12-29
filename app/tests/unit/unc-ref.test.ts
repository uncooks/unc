import { describe, expect, it } from "vitest";
import {
  MAX_UNC_REF_NUMBER,
  formatArtifactRef,
  formatDocumentRef,
  formatDocumentProposalRef,
  formatDocumentRevisionRef,
  formatObservationRef,
  formatPlanRef,
  formatPlanRevisionRef,
  formatResultAttemptRef,
  formatResultItemRef,
  formatResultRef,
  formatTaskRef,
  formatTodoRef,
  formatValidationFindingRef,
  formatValidationRef,
  formatWireframeRef,
  formatWireframeRevisionRef,
  isUncRefNumberSegment,
  isUncRefProjectSegment,
  isUncRefVersionSegment,
  parseUncRef,
  parseDocumentTaskRefSource,
  type UncRef,
  type DocumentTaskRefSource,
} from "@/lib/unc-ref";
import fs from "node:fs";
import path from "node:path";

const UNC_REF_OBSERVATION_PROVIDERS = ["slack"] as const;

describe("unc-ref", () => {
  describe("parseUncRef", () => {
    it.each<[string, UncRef]>([
      ["unc://p/task/62", { kind: "task", projectSlug: "p", taskNumber: 62 }],
      ["unc://p/task/62/3", { kind: "todo", projectSlug: "p", taskNumber: 62, todoSequence: 3 }],
      ["unc://p/document/7", { kind: "document", projectSlug: "p", documentSequence: 7 }],
      ["unc://p/wireframe/4", { kind: "wireframe", projectSlug: "p", wireframeSequence: 4 }],
      [
        "unc://p/wireframe/4-2",
        { kind: "wireframeRevision", projectSlug: "p", wireframeSequence: 4, revision: 2 },
      ],
      [
        "unc://p/document/7-3",
        { kind: "documentRevision", projectSlug: "p", documentSequence: 7, revision: 3 },
      ],
      ["unc://p/artifact/7", { kind: "artifact", projectSlug: "p", artifactSequence: 7 }],
      ["unc://p/plan/7", { kind: "plan", projectSlug: "p", planSequence: 7 }],
      [
        "unc://p/plan/7-2",
        { kind: "planRevision", projectSlug: "p", planSequence: 7, revision: 2 },
      ],
      ["unc://p/result/7", { kind: "result", projectSlug: "p", resultSequence: 7 }],
      [
        "unc://p/result/7-2",
        { kind: "resultAttempt", projectSlug: "p", resultSequence: 7, attempt: 2 },
      ],
      [
        "unc://p/result/7-2/3",
        {
          kind: "resultItem",
          projectSlug: "p",
          resultSequence: 7,
          attempt: 2,
          itemPosition: 3,
        },
      ],
      ["unc://p/validation/7", { kind: "validation", projectSlug: "p", validationSequence: 7 }],
      [
        "unc://p/validation/7/8",
        {
          kind: "validationFinding",
          projectSlug: "p",
          validationSequence: 7,
          findingPosition: 8,
        },
      ],
      [
        "unc://p/slack/9",
        {
          kind: "observation",
          projectSlug: "p",
          provider: "slack",
          observationSequence: 9,
        },
      ],
      [
        "unc://my-project/task/2147483647",
        { kind: "task", projectSlug: "my-project", taskNumber: MAX_UNC_REF_NUMBER },
      ],
    ])("parses %s", (value, expected) => {
      expect(parseUncRef(value)).toEqual(expected);
    });

    it.each([
      "unc://p/task/0",
      "unc://p/task/01",
      "unc://p/task/+1",
      "unc://p/task/1junk",
      "unc://p/task/2147483648",
      "unc://p/task/62/3/4",
      "unc://p/document/7-3-1",
      "unc://p/validation/7-8",
      "unc://p/result/7/3",
      "unc://p/nosuchtype/1",
      "unc:///task/1",
      "unc://p//1",
      "unc://p/artifact/7/1",
      "unc://p/slack/9-1",
      "unc://p/slack/9/1",
      "unc://P/task/1",
      "unc://p-/task/1",
      "UNC://p/task/1",
      "unc://p/task/1/",
      "unc://p/task/1?tail",
      "unc://p/task/1#tail",
      "unc://p/task/1\n",
    ])("rejects %s", (value) => {
      expect(parseUncRef(value)).toBeNull();
    });
  });

  describe("UNC ref formatters", () => {
    it.each([
      [formatTaskRef("p", 62), "unc://p/task/62"],
      [formatTodoRef("p", 62, 3), "unc://p/task/62/3"],
      [formatDocumentRef("p", 7), "unc://p/document/7"],
      [formatDocumentRevisionRef("p", 7, 3), "unc://p/document/7-3"],
      [formatWireframeRef("p", 4), "unc://p/wireframe/4"],
      [formatWireframeRevisionRef("p", 4, 2), "unc://p/wireframe/4-2"],
      [formatArtifactRef("p", 7), "unc://p/artifact/7"],
      [formatPlanRef("p", 7), "unc://p/plan/7"],
      [formatPlanRevisionRef("p", 7, 2), "unc://p/plan/7-2"],
      [formatResultRef("p", 7), "unc://p/result/7"],
      [formatResultAttemptRef("p", 7, 2), "unc://p/result/7-2"],
      [formatResultItemRef("p", 7, 2, 3), "unc://p/result/7-2/3"],
      [formatValidationRef("p", 7), "unc://p/validation/7"],
      [formatValidationFindingRef("p", 7, 8), "unc://p/validation/7/8"],
      [formatObservationRef("p", "slack", 9), "unc://p/slack/9"],
    ])("formats %s", (actual, expected) => {
      expect(actual).toBe(expected);
    });

    it("refuses to emit a malformed external name", () => {
      expect(() => formatTaskRef("Bad Slug", 1)).toThrow("Invalid UNC project slug");
      expect(() => formatTaskRef("p", 0)).toThrow(RangeError);
      expect(() => formatResultAttemptRef("p", 1, MAX_UNC_REF_NUMBER + 1)).toThrow(RangeError);
      expect(() => formatValidationFindingRef("p", 1, 1.5)).toThrow(RangeError);
    });
  });

  describe("exact document source refs", () => {
    it.each([
      [
        "unc://p/document/7-3",
        { kind: "documentRevision", projectSlug: "p", documentSequence: 7, revision: 3 },
      ],
      [
        "unc://p/document/7/proposal/2",
        {
          kind: "documentProposal",
          projectSlug: "p",
          documentSequence: 7,
          baseRevision: null,
          proposal: 2,
        },
      ],
      [
        "unc://p/document/7-3/proposal/2",
        {
          kind: "documentProposal",
          projectSlug: "p",
          documentSequence: 7,
          baseRevision: 3,
          proposal: 2,
        },
      ],
    ] as const)("parses and exactly re-renders %s", (value, parsed) => {
      expect(parseDocumentTaskRefSource(value)).toEqual(parsed);
    });

    it.each([
      "unc://p/document/7",
      "unc://p/document/07/proposal/2",
      "unc://p/document/7-03/proposal/2",
      "unc://p/document/7/proposal/02",
      "unc://p/document/7-3/proposal/2/extra",
    ])("rejects non-exact document source %s", (value) => {
      expect(parseDocumentTaskRefSource(value)).toBeNull();
    });

    it("formats create and update proposal identities without an operation token", () => {
      expect(formatDocumentProposalRef("p", 7, 2)).toBe("unc://p/document/7/proposal/2");
      expect(formatDocumentProposalRef("p", 7, 2, 3)).toBe("unc://p/document/7-3/proposal/2");
    });
  });

  describe("UNC ref segment predicates", () => {
    it("uses the project slug validator", () => {
      expect(isUncRefProjectSegment("valid-project-2")).toBe(true);
      expect(isUncRefProjectSegment("Invalid_Project")).toBe(false);
    });

    it.each(["1", "42", String(MAX_UNC_REF_NUMBER)])("accepts numeric segment %s", (value) => {
      expect(isUncRefNumberSegment(value)).toBe(true);
    });

    it.each(["", "0", "01", "+1", "1.0", "1junk", "2147483648"])(
      "rejects numeric segment %s",
      (value) => {
        expect(isUncRefNumberSegment(value)).toBe(false);
      },
    );

    it("recognizes only a pair on the version axis", () => {
      expect(isUncRefVersionSegment("7-3")).toBe(true);
      expect(isUncRefVersionSegment("7-3-1")).toBe(false);
      expect(isUncRefVersionSegment("7-0")).toBe(false);
    });
  });
});

describe("unc-ref-inventory", () => {
  const sourceRoot = path.resolve(process.cwd(), "src");

  function sourceFiles(root: string): string[] {
    return fs.readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
      const absolute = path.join(root, entry.name);
      if (entry.isDirectory()) return sourceFiles(absolute);
      return /\.(?:ts|tsx|css|md)$/.test(entry.name) ? [absolute] : [];
    });
  }

  const productionSources = sourceFiles(sourceRoot);

  const formatterCases: readonly [
    name: string,
    format: () => string,
    parsed: UncRef | DocumentTaskRefSource,
    parse?: (ref: string) => UncRef | DocumentTaskRefSource | null,
  ][] = [
    [
      "formatTaskRef",
      () => formatTaskRef("one-project", 62),
      { kind: "task", projectSlug: "one-project", taskNumber: 62 },
    ],
    [
      "formatTodoRef",
      () => formatTodoRef("one-project", 62, 3),
      { kind: "todo", projectSlug: "one-project", taskNumber: 62, todoSequence: 3 },
    ],
    [
      "formatDocumentRef",
      () => formatDocumentRef("one-project", 7),
      { kind: "document", projectSlug: "one-project", documentSequence: 7 },
    ],
    [
      "formatDocumentRevisionRef",
      () => formatDocumentRevisionRef("one-project", 7, 3),
      { kind: "documentRevision", projectSlug: "one-project", documentSequence: 7, revision: 3 },
    ],
    [
      "formatDocumentProposalRef",
      () => formatDocumentProposalRef("one-project", 7, 2, 3),
      {
        kind: "documentProposal",
        projectSlug: "one-project",
        documentSequence: 7,
        baseRevision: 3,
        proposal: 2,
      },
      parseDocumentTaskRefSource,
    ],
    [
      "formatWireframeRef",
      () => formatWireframeRef("one-project", 4),
      { kind: "wireframe", projectSlug: "one-project", wireframeSequence: 4 },
    ],
    [
      "formatWireframeRevisionRef",
      () => formatWireframeRevisionRef("one-project", 4, 2),
      {
        kind: "wireframeRevision",
        projectSlug: "one-project",
        wireframeSequence: 4,
        revision: 2,
      },
    ],
    [
      "formatArtifactRef",
      () => formatArtifactRef("one-project", 7),
      { kind: "artifact", projectSlug: "one-project", artifactSequence: 7 },
    ],
    [
      "formatPlanRef",
      () => formatPlanRef("one-project", 7),
      { kind: "plan", projectSlug: "one-project", planSequence: 7 },
    ],
    [
      "formatPlanRevisionRef",
      () => formatPlanRevisionRef("one-project", 7, 2),
      { kind: "planRevision", projectSlug: "one-project", planSequence: 7, revision: 2 },
    ],
    [
      "formatResultRef",
      () => formatResultRef("one-project", 7),
      { kind: "result", projectSlug: "one-project", resultSequence: 7 },
    ],
    [
      "formatResultAttemptRef",
      () => formatResultAttemptRef("one-project", 7, 2),
      { kind: "resultAttempt", projectSlug: "one-project", resultSequence: 7, attempt: 2 },
    ],
    [
      "formatResultItemRef",
      () => formatResultItemRef("one-project", 7, 2, 3),
      {
        kind: "resultItem",
        projectSlug: "one-project",
        resultSequence: 7,
        attempt: 2,
        itemPosition: 3,
      },
    ],
    [
      "formatValidationRef",
      () => formatValidationRef("one-project", 7),
      { kind: "validation", projectSlug: "one-project", validationSequence: 7 },
    ],
    [
      "formatValidationFindingRef",
      () => formatValidationFindingRef("one-project", 7, 8),
      {
        kind: "validationFinding",
        projectSlug: "one-project",
        validationSequence: 7,
        findingPosition: 8,
      },
    ],
    ...UNC_REF_OBSERVATION_PROVIDERS.map((provider): [string, () => string, UncRef] => [
      `formatObservationRef:${provider}`,
      () => formatObservationRef("one-project", provider, 7),
      { kind: "observation", projectSlug: "one-project", provider, observationSequence: 7 },
    ]),
  ];

  describe("UNC ref emitter inventory", () => {
    it.each(formatterCases)(
      "round-trips %s through the strict parser",
      (_name, format, parsed, parse = parseUncRef) => {
        const ref = format();
        expect(parse(ref)).toEqual(parsed);
      },
    );

    it("enumerates every exported formatter", () => {
      const moduleSource = fs.readFileSync(path.join(sourceRoot, "lib/unc-ref.ts"), "utf8");
      const exported = [...moduleSource.matchAll(/export function (format[A-Za-z]+Ref)\s*\(/g)]
        .map((match) => match[1])
        .sort();
      const covered = formatterCases
        .map(([name]) => name.split(":", 1)[0])
        .filter((name, index, all) => all.indexOf(name) === index)
        .sort();
      expect(covered).toEqual(exported);
    });

    it.each([
      ["artifact URI", /artifact:\/\//],
      ["evidence URI", /evidence:\/\//],
      ["document wire revision", /document:doc_(?:<n>|\d+)@/],
      ["finding composite", /finding_(?:<id>|[A-Za-z0-9]+)_(?:<n>|\d+)/],
    ])("keeps the retired %s grammar out of production sources", (_label, retired) => {
      const offenders = productionSources
        .filter((file) => retired.test(fs.readFileSync(file, "utf8")))
        .map((file) => path.relative(process.cwd(), file));
      expect(offenders).toEqual([]);
    });

    it("keeps the compatibility-only session claim private to the explicit session-claim callers", () => {
      const importers = productionSources
        .filter((file) => file.endsWith(".ts") || file.endsWith(".tsx"))
        .filter((file) => {
          if (file.endsWith(path.join("server", "mcp", "session-claim.ts"))) return false;
          return /from\s+["']@\/server\/mcp\/session-claim["']/.test(fs.readFileSync(file, "utf8"));
        })
        .map((file) => path.relative(sourceRoot, file).replaceAll(path.sep, "/"))
        .sort();

      expect(importers).toEqual(
        [
          "server/e2e/handoff-fixture.ts",
          "server/engine/durable-spawn.ts",
          "server/engine/lifecycle.ts",
          "server/engine/review.ts",
          "server/mcp/session.ts",
        ].sort(),
      );
    });
  });
});
