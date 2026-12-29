import { seedClientMcpAgent } from "../helpers/client-mcp-agent-fixture";
import { describe, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { ulid } from "ulid";
import { z } from "zod";
import { agents, members, runtimes, userApiTokens } from "@/server/db/schema";
import type { RuntimeAdapterEntry } from "@/server/db/json-types";
import { buildCoordinatorInitialPrompt } from "@/server/engine/lifecycle";
import { buildManagerContext } from "@/server/engine/manager";
import { ensureManagerTask } from "@/server/engine/manager-provisioning";
import { listAccountRuntimeCatalogs } from "@/server/runtime/account-catalog";
import { handleMcpRequest } from "@/server/mcp/handler";
import { generatePat } from "@/server/mcp/pat";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import {
  hostExecutionTarget,
  promoteToManagerTask,
  scaffoldTask,
  type ScaffoldResult,
} from "../helpers/fixtures";
import {
  connectTestRuntime,
  createTestRuntime,
  offboardRuntimeAssignee,
} from "../helpers/runtime-fixtures";

const ELIGIBLE_MODELS = ["sol", "gpt-6-sol", "shared-model", "account-live-only"];
const LEAKS = [
  "dedicated-only",
  "connected-dedicated-only",
  "foreign-shared-leak",
  "foreign-dedicated-leak",
];

async function seedCatalogs(db: TestDb) {
  const account = await scaffoldTask(db, { withWorker: false });
  const other = await scaffoldTask(db, { withWorker: false });
  const memberId = ulid();
  await db.insert(members).values({
    id: memberId,
    organizationId: account.accountId,
    userId: other.userId,
    role: "member",
    createdAt: new Date(),
  });
  const definitions: {
    id: string;
    accountId: string;
    assigneeUserId?: string;
    live?: boolean;
    availableAdapters: RuntimeAdapterEntry[];
  }[] = [
    {
      id: "01J00000000000000000000001",
      accountId: account.accountId,
      availableAdapters: [
        {
          id: "codex",
          name: "Codex",
          models: [
            {
              id: "sol",
              label: "Sol",
              family: "sol",
              version: "6",
              resolvesTo: "gpt-6-sol",
              efforts: ["high"],
            },
            { efforts: [], id: "gpt-6-sol", label: "Sol 6", family: "sol", version: "6" },
            { efforts: [], id: "shared-model", label: "Shared account" },
          ],
        },
        { id: "claude", name: "Claude", models: [{ efforts: [], id: "eligible-claude" }] },
      ],
    },
    {
      id: "01J00000000000000000000002",
      accountId: account.accountId,
      assigneeUserId: other.userId,
      availableAdapters: [
        {
          id: "codex",
          name: "Codex",
          models: [
            { efforts: [], id: "dedicated-only" },
            { efforts: [], id: "shared-model", label: "From Dedicated" },
          ],
        },
      ],
    },
    {
      id: "01J00000000000000000000003",
      accountId: account.accountId,
      assigneeUserId: other.userId,
      live: true,
      availableAdapters: [
        { id: "codex", name: "Codex", models: [{ efforts: [], id: "connected-dedicated-only" }] },
      ],
    },
    {
      id: "01J00000000000000000000004",
      accountId: account.accountId,
      live: true,
      availableAdapters: [
        { id: "codex", name: "Codex", models: [{ efforts: [], id: "account-live-only" }] },
      ],
    },
    {
      id: "01J00000000000000000000005",
      accountId: other.accountId,
      live: true,
      availableAdapters: [
        { id: "codex", name: "Codex", models: [{ efforts: [], id: "foreign-shared-leak" }] },
      ],
    },
    {
      id: "01J00000000000000000000006",
      accountId: other.accountId,
      assigneeUserId: other.userId,
      live: true,
      availableAdapters: [
        { id: "codex", name: "Codex", models: [{ efforts: [], id: "foreign-dedicated-leak" }] },
      ],
    },
  ];
  for (const definition of [...definitions].reverse()) {
    const { runtimeId } = await createTestRuntime(db, definition);
    if (definition.live) await connectTestRuntime(db, runtimeId, { localReady: false });
  }
  return { account, other, memberId, eligibleIds: definitions.slice(0, 4).map((row) => row.id) };
}

async function managerPat(db: TestDb, fixture: ScaffoldResult): Promise<string> {
  const task = await ensureManagerTask(db, {
    userId: fixture.userId,
    projectId: fixture.projectId,
  });
  const agent = await seedClientMcpAgent(db, {
    taskId: task.id,
    roleId: fixture.coordinatorRoleId,
    agentConfig: { type: "claude", model: "none" },
  });
  const [row] = await db.select().from(agents).where(eq(agents.id, agent.id));
  expect(row?.runtimeId).toBeNull();
  const pat = generatePat();
  await db.insert(userApiTokens).values({
    id: ulid(),
    userId: fixture.userId,
    accountId: fixture.accountId,
    projectId: fixture.projectId,
    agentId: agent.id,
    label: "Catalog test PAT",
    tokenPrefix: pat.prefix,
    tokenLastFour: pat.lastFour,
    tokenHash: pat.hash,
  });
  return pat.raw;
}

let requestId = 0;
async function getModels(token: string, adapter = "codex") {
  const response = await handleMcpRequest(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
        "mcp-protocol-version": "2024-11-05",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++requestId,
        method: "tools/call",
        params: {
          name: "get_models",
          arguments: { agent_type: adapter },
        },
      }),
    }),
  );
  expect(response.status).toBe(200);
  const body = z
    .object({
      result: z.object({
        content: z.array(z.object({ type: z.literal("text"), text: z.string() })),
        isError: z.boolean().optional(),
      }),
    })
    .parse(await response.json());
  const text = body.result.content[0]?.text;
  if (text === undefined) throw new Error("get_models has no text result");
  return { data: text, isError: body.result.isError ?? false };
}

describe("account-eligible cached catalogs", () => {
  it("sorts eligible offline/member catalogs and enforces optional runtime scope", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedCatalogs(db);
      const rows = await listAccountRuntimeCatalogs(db, fixture.account.accountId);
      expect(rows.map((row) => row.id)).toEqual(fixture.eligibleIds);
      expect(
        (
          await listAccountRuntimeCatalogs(db, fixture.account.accountId, fixture.eligibleIds[0])
        ).map((row) => row.id),
      ).toEqual(fixture.eligibleIds.slice(0, 1));
      expect(
        await listAccountRuntimeCatalogs(
          db,
          fixture.account.accountId,
          "01J00000000000000000000005",
        ),
      ).toEqual([]);
      expect(
        await listAccountRuntimeCatalogs(db, fixture.account.accountId, "missing-runtime"),
      ).toEqual([]);
      await offboardRuntimeAssignee(db, {
        accountId: fixture.account.accountId,
        membershipId: fixture.memberId,
      });
      expect(
        (await listAccountRuntimeCatalogs(db, fixture.account.accountId)).map((row) => row.id),
      ).toEqual([fixture.eligibleIds[0], fixture.eligibleIds[3]]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("builds the manager prompt from the eligible offline union and reports an empty eligible account", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedCatalogs(db);
      const scope = { projectId: fixture.account.projectId, creatorId: fixture.account.userId };
      const prompt = await buildManagerContext(db, scope);
      expect(prompt).toContain(`- codex: ${ELIGIBLE_MODELS.join(", ")}`);
      expect(prompt).toContain("- claude: eligible-claude");
      for (const model of LEAKS) expect(prompt).not.toContain(model);
      const assigneePrompt = await buildManagerContext(db, {
        ...scope,
        creatorId: fixture.other.userId,
      });
      expect(assigneePrompt).toContain("shared-model, dedicated-only, connected-dedicated-only");
      await db.delete(runtimes).where(inArray(runtimes.id, fixture.eligibleIds));
      const empty = await buildManagerContext(db, scope);
      expect(empty.split("[available models]\n")[1]?.split("\n\n")[0]).toBe("(no runtimes)");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("includes the task creator’s Dedicated catalog in the manager launch prompt", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, { withWorker: false });
      await promoteToManagerTask(db, fixture);
      await createTestRuntime(db, {
        accountId: fixture.accountId,
        assigneeUserId: fixture.userId,
        availableAdapters: [
          { id: "codex", name: "Codex", models: [{ id: "dedicated-launch-model", efforts: [] }] },
        ],
      });
      const prompt = await buildCoordinatorInitialPrompt(db, {
        taskId: fixture.taskId,
        projectId: fixture.projectId,
        roleId: fixture.coordinatorRoleId,
        adapterType: "codex",
        executionTarget: await hostExecutionTarget(db, fixture.projectId),
      });
      expect(prompt.split("[available models]\n")[1]?.split("\n\n")[0]).toBe(
        "- codex: dedicated-launch-model",
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("returns a deterministic deduplicated PAT fallback without catalogs from another member’s Dedicated runtimes", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedCatalogs(db);
      const token = await managerPat(db, fixture.account);
      const result = await getModels(token);
      expect(result.isError).toBe(false);
      expect(result.data).toBe(
        [
          "codex:",
          "sol\tSol\tfamily sol\t→ gpt-6-sol",
          "gpt-6-sol\tSol 6\tfamily sol",
          "shared-model\tShared account",
          "account-live-only",
        ].join("\n"),
      );
      expect((await getModels(token)).data).toBe(result.data);
      expect((await getModels(token, "claude")).data).toBe("claude:\neligible-claude");
      expect((await getModels(token, "opencode")).data).toBe("opencode:\nnone");
      for (const model of LEAKS) expect(result.data).not.toContain(model);
      await db.delete(runtimes).where(inArray(runtimes.id, fixture.eligibleIds));
      const empty = await getModels(token);
      expect(empty.isError).toBe(true);
      expect(empty.data).toBe("error: runtime not found");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
