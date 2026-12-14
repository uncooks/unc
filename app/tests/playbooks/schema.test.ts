import { describe, expect, it } from "vitest";
import { GET } from "@/app/api/schemas/playbook/v1/route";
import { playbookSchema, type playbookJsonSchema, type Playbook } from "@/server/playbooks/schema";
import { catalogProblems, playbookSource } from "@/server/playbooks/source";

const tier = "fast";
const roles = [
  { name: "lead", description: "Lead", systemPrompt: "Lead.", tier },
  { name: "dev", description: "Dev", systemPrompt: "Dev.", tier },
  { name: "rev", description: "Rev", systemPrompt: "Rev.", tier, isValidator: true },
  { name: "rev2", description: "Rev2", systemPrompt: "Rev2.", tier, isValidator: true },
];

function base(overrides: object = {}, workflow: object = {}) {
  return {
    schemaVersion: 1,
    id: "test",
    name: "Test",
    summary: "A test playbook",
    requiresRepository: true,
    roles,
    workflow: { name: "build", coordinator: "lead", participants: ["dev", "rev"], ...workflow },
    ...overrides,
  };
}

function issues(input: object): string[] {
  const result = playbookSchema.safeParse(input);
  return result.success ? [] : result.error.issues.map((issue) => issue.message);
}

function parsed(overrides: object = {}): Playbook {
  return playbookSchema.parse(base(overrides));
}

describe("playbook catalog", () => {
  it("parses every bundled playbook in dependency-safe order", async () => {
    const playbooks = await playbookSource().list();
    expect(playbooks.map((p) => [p.id, p.requiresRepository, p.requires])).toEqual([
      ["feature", true, []],
      ["solo", true, []],
      ["goal", true, ["feature", "solo"]],
      ["collab", false, []],
      ["research", false, []],
      ["garage", true, []],
    ]);
  });

  it("serves the required repository flag as a boolean in the v1 JSON Schema", async () => {
    const response = GET();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/schema+json");
    const schema = (await response.json()) as typeof playbookJsonSchema & { $id: string };
    expect(schema).toMatchObject({
      $id: "https://unc.sh/api/schemas/playbook/v1",
      type: "object",
      required: [
        "schemaVersion",
        "id",
        "name",
        "summary",
        "requiresRepository",
        "roles",
        "workflow",
      ],
      properties: { requiresRepository: { type: "boolean" } },
      additionalProperties: false,
    });
    expect(schema).not.toHaveProperty("properties.projectTypes");
  });

  it("refuses an unknown or narrower requirement and a role defined two ways", () => {
    const solo = parsed({ id: "solo" });
    expect(catalogProblems([parsed({ id: "goal", requires: ["ghost"] })])).toEqual([
      'goal requires unknown playbook "ghost"',
    ]);
    expect(
      catalogProblems([
        solo,
        parsed({ id: "goal", requires: ["solo"], requiresRepository: false }),
      ]),
    ).toEqual(['goal requires "solo", which needs a repository']);
    expect(catalogProblems([solo, parsed({ id: "goal", requires: ["solo"] })])).toEqual([]);
    expect(
      catalogProblems([
        parsed({ id: "scratch", requiresRepository: false }),
        parsed({ id: "notes", requiresRepository: false, requires: ["scratch"] }),
      ]),
    ).toEqual([]);
    const changedLead = parsed({
      id: "other",
      roles: roles.map((r) => (r.name === "lead" ? { ...r, systemPrompt: "Different." } : r)),
    });
    expect(catalogProblems([solo, changedLead])).toEqual([
      'role "lead" differs between solo and other',
    ]);
  });
});

describe("playbook schema rules", () => {
  it("requires an explicit boolean and rejects the legacy field", () => {
    const omitted: Partial<ReturnType<typeof base>> = base();
    delete omitted.requiresRepository;
    const missing = playbookSchema.safeParse(omitted);
    expect(missing.success).toBe(false);
    expect(missing.error?.issues).toContainEqual(
      expect.objectContaining({
        code: "invalid_type",
        path: ["requiresRepository"],
      }),
    );
    expect(playbookSchema.safeParse(base({ requiresRepository: "true" })).success).toBe(false);
    expect(playbookSchema.safeParse(base({ projectTypes: ["code"] })).success).toBe(false);
    expect(parsed({ requiresRepository: false }).requiresRepository).toBe(false);
  });

  it("accepts a valid playbook", () => {
    expect(issues(base())).toEqual([]);
  });

  it.each([
    [
      "duplicate role names",
      base(
        {
          roles: [
            { name: "dev", description: "a", systemPrompt: "a", tier },
            { name: "dev", description: "b", systemPrompt: "b", tier },
          ],
        },
        { coordinator: "dev", participants: [] },
      ),
      'duplicate name "dev"',
    ],
    [
      "the Manager role name",
      base(
        { roles: [{ name: "Manager", description: "m", systemPrompt: "m", tier }] },
        {
          coordinator: "Manager",
          participants: [],
        },
      ),
      '"Manager" is reserved for the project manager',
    ],
    ["an unknown coordinator", base({}, { coordinator: "ghost" }), 'unknown role "ghost"'],
    ["an unknown participant", base({}, { participants: ["ghost"] }), 'unknown role "ghost"'],
    [
      "a validator coordinator",
      base({}, { coordinator: "rev", participants: [] }),
      "the coordinator role cannot be a validator role",
    ],
    [
      "a coordinator among participants",
      base({}, { participants: ["lead"] }),
      "the coordinator role cannot also be a participant role",
    ],
    [
      "a default validator outside the participants",
      base({}, { participants: ["dev"], defaultValidator: "rev" }),
      "the default validator must be a participant",
    ],
    [
      "a default validator that is not a validator",
      base({}, { participants: ["dev"], defaultValidator: "dev" }),
      "the default validator must be a validator role",
    ],
    [
      "several validators without a default",
      base({}, { participants: ["rev", "rev2"] }),
      "name the default validator among several validator roles",
    ],
    [
      "a goal and collab workflow",
      base({}, { isGoalWorkflow: true, isCollabWorkflow: true }),
      "a workflow cannot be both a goal and a collab workflow",
    ],
    ["a self requirement", base({ requires: ["test"] }), "a playbook cannot require itself"],
    [
      "a duplicate requirement",
      base({ requires: ["solo", "solo"] }),
      'duplicate requirement "solo"',
    ],
  ])("rejects %s", (_label, input, message) => {
    expect(issues(input)).toContain(message);
  });

  it("rejects a fixed agent config on a role and another version", () => {
    expect(
      issues(
        base(
          {
            roles: [
              {
                name: "lead",
                description: "d",
                systemPrompt: "d",
                agent: { type: "claude", model: "opus" },
              },
            ],
          },
          { participants: [] },
        ),
      ),
    ).not.toEqual([]);
    expect(playbookSchema.safeParse(base({ schemaVersion: 2 })).success).toBe(false);
  });
});
