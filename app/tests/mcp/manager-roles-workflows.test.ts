import { seedClientMcpAgent } from "../helpers/client-mcp-agent-fixture";
import { attachFixtureRepository } from "../helpers/fixtures";
import { isTaskVisibleToUser } from "@/lib/manager-task";
import * as goalBridge from "@/server/engine/goal-bridge";
import { scaffoldTask, seedTaskOwners, updateTaskPolicy } from "../helpers/fixtures";
import { insertDocumentFixtures } from "../helpers/document-fixtures";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { RESERVED_DOCUMENT_KINDS } from "@/lib/document-markdown";
import { readWorkflowText } from "../helpers/mcp-text";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { provisionTestAccountKeys, seedProjectGitToken } from "../helpers/secrets";
import { describe, expect, it, beforeEach, vi } from "vitest";
import { ulid } from "ulid";
import { and, eq, isNull, sql } from "drizzle-orm";
import { handleMcpRequest } from "@/server/mcp/handler";
import { generatePat } from "@/server/mcp/pat";
import { ensureManagerTask } from "@/server/engine/manager-provisioning";
import {
  accountIntegrationEntities,
  accounts,
  artifacts,
  agentRules,
  agents,
  documentKinds,
  documents,
  events,
  members,
  projectSubscriptions,
  taskLabels,
  projects,
  projectLoops,
  projectLoopRevisions,
  projectLinks,
  projectModels,
  roles,
  taskStates,
  tasks,
  userApiTokens,
  users,
  workflowRoles,
  workflows,
} from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import type { TestDb } from "../helpers/db";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { seedSlackIntegration } from "../helpers/slack";
import { slackCoordinatesSchema } from "@/server/integrations/slack/routing-types";
import { formatTaskSessionClaimForTest } from "../helpers/session-claims";
import { materializationOf, renderMaterialization } from "../helpers/runtime-materialization";
import { getMcpJwtSecret, signMcpJwt } from "@/server/mcp/auth";

beforeEach(() => {
  process.env.VITEST = "true";
});

interface McpTextContent {
  type: string;
  text: string;
}

interface McpToolResponse {
  result?: { content: McpTextContent[]; isError?: boolean };
  error?: { message: string };
}

type ToolArgs = Record<string, string | number | boolean | string[] | null>;

/**
 * Permissive shape for a deserialized JSON object value. Avoids `unknown`
 * (banned by lint) while still allowing tests to inspect arbitrary fields.
 */
type WireValue =
  | string
  | number
  | boolean
  | string[]
  | Record<string, string | number | boolean>
  | null;
type WireRow = Record<string, WireValue>;

async function callTool(
  rawToken: string,
  toolName: string,
  args: ToolArgs = {},
  client?: "mem",
  requestId: string | number = 1,
): Promise<McpToolResponse> {
  const res = await handleMcpRequest(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${rawToken}`,
        "mcp-protocol-version": "2024-11-05",
        ...(client ? { "x-unc-client": client } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: requestId,
        method: "tools/call",
        params: { name: toolName, arguments: args },
      }),
    }),
  );
  return res.json() as Promise<McpToolResponse>;
}

function payloadText(body: McpToolResponse): string {
  const text = body.result?.content[0]?.text;
  if (!text) throw new Error("no text content in MCP response");
  return text;
}

function isErrorResponse(body: McpToolResponse): boolean {
  return body.result?.isError === true;
}
function errorMessage(body: McpToolResponse): string {
  return payloadText(body).replace(/^error: /u, "");
}

interface ManagerScaffold {
  accountId: string;
  userId: string;
  projectId: string;
  managerTaskId: string;
  managerAgentId: number;
  managerRoleId: string;
  rawToken: string;
}

async function scaffoldManager(db: TestDb): Promise<ManagerScaffold> {
  const accountId = ulid();
  const userId = ulid();
  const projectId = ulid();
  const mgrRoleId = ulid();

  await db.insert(accounts).values({
    id: accountId,
    slug: `acct-${accountId.slice(0, 6).toLowerCase()}`,
    createdAt: new Date(),
  });
  await db.insert(users).values({
    id: userId,
    name: "testuser",
    email: `u-${userId.slice(0, 6)}@test.local`,
  });
  await db.insert(members).values({
    id: ulid(),
    organizationId: accountId,
    userId,
    role: "admin",
    createdAt: new Date(),
  });
  await db.insert(projects).values({
    id: projectId,
    slug: `proj-${accountId.slice(0, 6).toLowerCase()}`,
    accountId,
  });
  await attachFixtureRepository(
    db,
    { accountId: accountId, projectId: projectId },
    { repoUrl: "https://github.com/o/r", defaultBranch: "main", forgeRepoId: "123" },
  );
  await provisionTestAccountKeys(db, accountId);
  await seedProjectGitToken(db, { accountId: accountId, projectId: projectId, plaintext: "t" });
  // Manager role — present so list_roles can exclude it.
  await db.insert(roles).values({
    id: mgrRoleId,
    projectId,
    name: "manager",
    description: "Manager",
    systemPrompt: "m",
    agent: { type: "claude", model: "sonnet" },
  });
  await db.update(projects).set({ managerRoleId: mgrRoleId }).where(eq(projects.id, projectId));

  const managerTask = await ensureManagerTask(db, { userId, projectId });
  const agent = await seedClientMcpAgent(db, {
    taskId: managerTask.id,
    roleId: mgrRoleId,
    agentConfig: { type: "claude", model: "none" },
  });

  const pat = generatePat();
  await db.insert(userApiTokens).values({
    id: ulid(),
    userId,
    accountId,
    projectId,
    agentId: agent.id,
    label: "Test PAT",
    tokenPrefix: pat.prefix,
    tokenLastFour: pat.lastFour,
    tokenHash: pat.hash,
  });

  return {
    accountId,
    userId,
    projectId,
    managerTaskId: managerTask.id,
    managerAgentId: agent.id,
    managerRoleId: mgrRoleId,
    rawToken: pat.raw,
  };
}

describe("manager MCP — roles by name", () => {
  it("round-trips, switches, reports, and clears a role scope by project slug", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldManager(db);
      const targetA = ulid();
      const targetB = ulid();
      await db.insert(projects).values([
        {
          id: targetA,
          accountId: m.accountId,
          slug: "advice-a",
        },
        // Repo-less linked targets remain valid for projected memory + scratch execution.
        { id: targetB, accountId: m.accountId, slug: "advice-b" },
      ]);
      await attachFixtureRepository(
        db,
        { accountId: m.accountId, projectId: targetA },
        {
          repoUrl: "https://github.com/acme/advice-a",
          defaultBranch: "a-main",
          forgeRepoId: "123",
        },
      );
      await seedProjectGitToken(db, {
        accountId: m.accountId,
        projectId: targetA,
        plaintext: "a-token",
      });
      await db.insert(projectLinks).values([
        {
          id: ulid(),
          accountId: m.accountId,
          sourceProjectId: m.projectId,
          targetProjectId: targetA,
        },
        {
          id: ulid(),
          accountId: m.accountId,
          sourceProjectId: m.projectId,
          targetProjectId: targetB,
        },
      ]);

      const created = await callTool(m.rawToken, "create_role", {
        name: "adviser-scope",
        description: "Adviser",
        system_prompt: "Read the target and advise.",
        agent_type: "claude",
        agent_model: "sonnet",
        scope_project: "advice-a",
      });
      expect(isErrorResponse(created)).toBe(false);
      expect(payloadText(created)).toContain("scope_project: advice-a");

      const listed = await callTool(m.rawToken, "list_roles");
      expect(
        payloadText(listed)
          .split("\n")
          .find((line) => line.startsWith("adviser-scope\t")),
      ).toContain("project advice-a");
      expect(
        payloadText(await callTool(m.rawToken, "get_role", { name: "adviser-scope" })),
      ).toContain("scope_project: advice-a");

      const switched = await callTool(m.rawToken, "update_role", {
        name: "adviser-scope",
        scope_project: "advice-b",
      });
      expect(isErrorResponse(switched)).toBe(false);
      const [afterSwitch] = await db
        .select({ scopeProjectId: roles.scopeProjectId })
        .from(roles)
        .where(and(eq(roles.projectId, m.projectId), eq(roles.name, "adviser-scope")));
      expect(afterSwitch?.scopeProjectId).toBe(targetB);

      const cleared = await callTool(m.rawToken, "update_role", {
        name: "adviser-scope",
        scope_project: null,
      });
      expect(isErrorResponse(cleared)).toBe(false);
      const [afterClear] = await db
        .select({ scopeProjectId: roles.scopeProjectId })
        .from(roles)
        .where(and(eq(roles.projectId, m.projectId), eq(roles.name, "adviser-scope")));
      expect(afterClear?.scopeProjectId).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["unlinked", "reverse-only", "transitive-only", "cross-account", "self"] as const)(
    "rejects manager scope_project=%s without mutating the role",
    async (variant) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const m = await scaffoldManager(db);
        const create = await callTool(m.rawToken, "create_role", {
          name: "scope-denial",
          description: "Adviser",
          system_prompt: "Advise only.",
          agent_type: "claude",
          agent_model: "sonnet",
        });
        expect(isErrorResponse(create)).toBe(false);

        let requestedSlug: string;
        let requestedId: string;
        if (variant === "self") {
          const [host] = await db
            .select({ slug: projects.slug })
            .from(projects)
            .where(eq(projects.id, m.projectId));
          requestedSlug = host?.slug ?? "";
          requestedId = m.projectId;
        } else if (variant === "cross-account") {
          const accountId = ulid();
          requestedId = ulid();
          requestedSlug = "foreign-scope";
          await db.insert(accounts).values({
            id: accountId,
            slug: `foreign-${accountId.slice(0, 6).toLowerCase()}`,
            createdAt: new Date(),
          });
          await db.insert(projects).values({ id: requestedId, accountId, slug: requestedSlug });
        } else {
          requestedId = ulid();
          requestedSlug = `scope-${variant}`;
          await db
            .insert(projects)
            .values({ id: requestedId, accountId: m.accountId, slug: requestedSlug });
          if (variant === "reverse-only") {
            await db.insert(projectLinks).values({
              id: ulid(),
              accountId: m.accountId,
              sourceProjectId: requestedId,
              targetProjectId: m.projectId,
            });
          } else if (variant === "transitive-only") {
            const middleId = ulid();
            await db
              .insert(projects)
              .values({ id: middleId, accountId: m.accountId, slug: "scope-middle" });
            await db.insert(projectLinks).values([
              {
                id: ulid(),
                accountId: m.accountId,
                sourceProjectId: m.projectId,
                targetProjectId: middleId,
              },
              {
                id: ulid(),
                accountId: m.accountId,
                sourceProjectId: middleId,
                targetProjectId: requestedId,
              },
            ]);
          }
        }

        const denied = await callTool(m.rawToken, "update_role", {
          name: "scope-denial",
          scope_project: requestedSlug,
        });
        expect(isErrorResponse(denied), requestedId).toBe(true);
        const [after] = await db
          .select({ scopeProjectId: roles.scopeProjectId })
          .from(roles)
          .where(and(eq(roles.projectId, m.projectId), eq(roles.name, "scope-denial")));
        expect(after?.scopeProjectId).toBeNull();
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("role CRUD: create/list, update/delete/restore, get_role text, duplicate-name rejection, soft-delete name reuse (merged)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldManager(db);

      // variant: create_role returns no id; list_roles drops id/system_prompt; manager role excluded
      const created = await callTool(m.rawToken, "create_role", {
        name: "dev1",
        description: "Developer",
        system_prompt: "you write code",
        agent_type: "claude",
        agent_model: "sonnet",
      });
      expect(isErrorResponse(created)).toBe(false);
      expect(payloadText(created)).toBe("role: dev1\ndescription: Developer\nagent: claude sonnet");
      // The compact role row exposes only config and description.
      const listed = await callTool(m.rawToken, "list_roles", {});
      expect(payloadText(listed)).toBe("dev1\tclaude sonnet\tDeveloper");

      // variant: update_role / delete_role / restore_role all key by name
      await callTool(m.rawToken, "create_role", {
        name: "dev2",
        description: "Developer",
        system_prompt: "v1",
        agent_type: "claude",
        agent_model: "sonnet",
      });
      const upd = await callTool(m.rawToken, "update_role", {
        name: "dev2",
        description: "Senior Dev",
        system_prompt: "v2",
      });
      expect(isErrorResponse(upd)).toBe(false);
      const dbRow = await db
        .select()
        .from(roles)
        .where(and(eq(roles.projectId, m.projectId), eq(roles.name, "dev2")))
        .limit(1);
      expect(dbRow[0]?.description).toBe("Senior Dev");
      expect(dbRow[0]?.systemPrompt).toBe("v2");

      const del = await callTool(m.rawToken, "delete_role", { name: "dev2" });
      expect(isErrorResponse(del)).toBe(false);
      const afterDel = await db
        .select()
        .from(roles)
        .where(and(eq(roles.projectId, m.projectId), eq(roles.name, "dev2")))
        .limit(1);
      expect(afterDel[0]?.deletedAt).not.toBeNull();

      const rest = await callTool(m.rawToken, "restore_role", { name: "dev2" });
      expect(isErrorResponse(rest)).toBe(false);
      const afterRest = await db
        .select()
        .from(roles)
        .where(and(eq(roles.projectId, m.projectId), eq(roles.name, "dev2")))
        .limit(1);
      expect(afterRest[0]?.deletedAt).toBeNull();

      // variant: get_role returns plain text with full system prompt
      await callTool(m.rawToken, "create_role", {
        name: "dev3",
        description: "Developer",
        system_prompt: "Line 1\nLine 2\nLine 3",
        agent_type: "claude",
        agent_model: "sonnet",
      });
      const got = await callTool(m.rawToken, "get_role", { name: "dev3" });
      expect(isErrorResponse(got)).toBe(false);
      const text = payloadText(got);
      // Plain text — NOT JSON. Verify literal newlines + sections.
      expect(text).toContain("name: dev3");
      expect(text).toContain("description: Developer");
      expect(text).toContain("agent_type: claude");
      expect(text).toContain("agent_model: sonnet");
      expect(text).toContain("is_validator: false");
      expect(text).toContain("Line 1\nLine 2\nLine 3");
      // The system prompt block follows the is_validator line + a blank line.
      expect(text).toMatch(/is_validator: false\n\nLine 1/);

      // variant: duplicate active role name fails with a clear MCP error
      const first = await callTool(m.rawToken, "create_role", {
        name: "dev4",
        description: "Developer",
        system_prompt: "v1",
        agent_type: "claude",
        agent_model: "sonnet",
      });
      expect(isErrorResponse(first)).toBe(false);
      const second = await callTool(m.rawToken, "create_role", {
        name: "dev4",
        description: "Developer 2",
        system_prompt: "v2",
        agent_type: "claude",
        agent_model: "sonnet",
      });
      expect(isErrorResponse(second)).toBe(true);
      expect(errorMessage(second)).toMatch(/already in use/i);

      // variant: soft-deleting a role frees its name for reuse
      await callTool(m.rawToken, "create_role", {
        name: "dev5",
        description: "v1",
        system_prompt: "p1",
        agent_type: "claude",
        agent_model: "sonnet",
      });
      await callTool(m.rawToken, "delete_role", { name: "dev5" });
      const recreated = await callTool(m.rawToken, "create_role", {
        name: "dev5",
        description: "v2",
        system_prompt: "p2",
        agent_type: "claude",
        agent_model: "sonnet",
      });
      expect(isErrorResponse(recreated)).toBe(false);

      // Two rows total for dev5: one soft-deleted, one active.
      const all = await db
        .select()
        .from(roles)
        .where(and(eq(roles.projectId, m.projectId), eq(roles.name, "dev5")));
      expect(all).toHaveLength(2);
      const active = all.filter((r) => r.deletedAt == null);
      expect(active).toHaveLength(1);
      expect(active[0]?.systemPrompt).toBe("p2");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  // note: reads the FIRST McpToolCall event per tool for this managerTaskId —
  // sharing a DB with the CRUD variants above (which also call
  // create/update/delete/restore_role) would let an earlier variant's event
  // win the lookup instead of this test's own role. Kept isolated.
  it("preserves role effort while changing models and clears it when switching adapters", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldManager(db);
      const roleId = ulid();
      await db.insert(roles).values({
        id: roleId,
        projectId: m.projectId,
        name: "effort-dev",
        description: "Developer",
        systemPrompt: "Implement",
        agent: { type: "claude", model: "sonnet", effort: "high" },
      });
      const readConfig = async () => {
        const [role] = await db
          .select({ config: roles.agent })
          .from(roles)
          .where(eq(roles.id, roleId));
        return role?.config;
      };

      expect(
        isErrorResponse(
          await callTool(m.rawToken, "update_role", { name: "effort-dev", agent_model: "opus" }),
        ),
      ).toBe(false);
      expect(await readConfig()).toEqual({ type: "claude", model: "opus", effort: "high" });

      expect(
        isErrorResponse(
          await callTool(m.rawToken, "update_role", {
            name: "effort-dev",
            agent_type: "codex",
            agent_model: "gpt-5",
          }),
        ),
      ).toBe(false);
      expect(await readConfig()).toEqual({ type: "codex", model: "gpt-5" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("McpToolCall events carry internal role UUID across create/update/delete/restore", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldManager(db);
      await callTool(m.rawToken, "create_role", {
        name: "dev",
        description: "Developer",
        system_prompt: "v1",
        agent_type: "claude",
        agent_model: "sonnet",
      });
      await callTool(m.rawToken, "update_role", { name: "dev", description: "Senior" });
      await callTool(m.rawToken, "delete_role", { name: "dev" });
      await callTool(m.rawToken, "restore_role", { name: "dev" });
      await callTool(m.rawToken, "get_role", { name: "dev" });

      // Now read events — all five should reference the same role UUID.
      const evRows = await db.select().from(events).where(eq(events.taskId, m.managerTaskId));
      const calls = evRows
        .filter((e) => e.eventType === "McpToolCall")
        .map(
          (e) =>
            e.payload as {
              type: "McpToolCall";
              tool: string;
              entityRef?: { kind: string; roleId?: string };
            },
        );

      const byTool = new Map<string, { kind: string; roleId?: string } | undefined>();
      for (const c of calls) {
        if (!byTool.has(c.tool)) byTool.set(c.tool, c.entityRef);
      }

      const dbRow = await db
        .select({ id: roles.id })
        .from(roles)
        .where(
          and(eq(roles.projectId, m.projectId), eq(roles.name, "dev"), isNull(roles.deletedAt)),
        )
        .limit(1);
      const expectedRoleId = dbRow[0]?.id;
      expect(typeof expectedRoleId).toBe("string");

      for (const tool of [
        "create_role",
        "update_role",
        "delete_role",
        "restore_role",
        "get_role",
      ]) {
        const ref = byTool.get(tool);
        expect(ref, `tool ${tool}`).toBeDefined();
        expect(ref?.kind).toBe("role");
        expect(ref?.roleId).toBe(expectedRoleId);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("manager MCP — workflows by name", () => {
  async function seedRoles(db: TestDb, projectId: string): Promise<void> {
    await db.insert(roles).values([
      {
        id: ulid(),
        projectId,
        name: "coordinator",
        description: "Coord",
        systemPrompt: "c",
        agent: { type: "claude", model: "sonnet" },
      },
      {
        id: ulid(),
        projectId,
        name: "dev",
        description: "Dev",
        systemPrompt: "d",
        agent: { type: "claude", model: "sonnet" },
      },
      {
        id: ulid(),
        projectId,
        name: "test",
        description: "Test",
        systemPrompt: "t",
        agent: { type: "claude", model: "sonnet" },
      },
    ]);
  }

  /** Two extra validator roles alongside the seedRoles() set. */
  async function seedValidators(db: TestDb, projectId: string): Promise<void> {
    await db.insert(roles).values([
      {
        id: ulid(),
        projectId,
        name: "val-fe",
        description: "FE validator",
        systemPrompt: "v",
        agent: { type: "claude", model: "sonnet" },
        isValidator: true,
      },
      {
        id: ulid(),
        projectId,
        name: "val-be",
        description: "BE validator",
        systemPrompt: "v",
        agent: { type: "claude", model: "sonnet" },
        isValidator: true,
      },
    ]);
  }

  it("refuses delete_workflow for a disabled current loop head and permits it after clearing the head", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldManager(db);
      await seedRoles(db, m.projectId);
      expect(
        isErrorResponse(
          await callTool(m.rawToken, "create_workflow", {
            name: "pinned-workflow",
            coordinator_role: "coordinator",
            worker_roles: ["dev"],
          }),
        ),
      ).toBe(false);
      const [workflow] = await db
        .select()
        .from(workflows)
        .where(and(eq(workflows.projectId, m.projectId), eq(workflows.name, "pinned-workflow")));
      if (!workflow) throw new Error("missing workflow");
      const [loop] = await db
        .insert(projectLoops)
        .values({
          projectId: m.projectId,
          accountId: m.accountId,
          name: "Disabled loop",
          action: "follow_up",
          enabled: false,
          createdBy: m.userId,
        })
        .returning();
      if (!loop) throw new Error("missing loop");
      const [revision] = await db
        .insert(projectLoopRevisions)
        .values({
          loopId: loop.id,
          projectId: m.projectId,
          revisionNumber: 1,
          action: "follow_up",
          workflowId: workflow.id,
          createdBy: m.userId,
          config: {
            action: "follow_up",
            ownerResolver: "fixture",
            messages: { fresh: "Message" },
            channelReplies: "Message",
            attachAsChannel: false,
            afterClose: { mode: "stop", ttlDays: 0 },
            trigger: {
              provider: "fixture",
              eventTypes: ["fresh"],
              connectionKey: "test",
              filter: {},
              conditions: [],
              payloadSchemas: { fresh: { type: "object" } },
            },
          },
        })
        .returning();
      if (!revision) throw new Error("missing revision");
      await db
        .update(projectLoops)
        .set({ currentRevisionId: revision.id })
        .where(eq(projectLoops.id, loop.id));
      const blocked = await callTool(m.rawToken, "delete_workflow", { name: "pinned-workflow" });
      expect(isErrorResponse(blocked)).toBe(true);
      expect(payloadText(blocked)).toContain("current loop heads");
      expect(
        (await db.select().from(workflows).where(eq(workflows.id, workflow.id)))[0]?.deletedAt,
      ).toBeNull();
      await db
        .update(projectLoops)
        .set({ currentRevisionId: null })
        .where(eq(projectLoops.id, loop.id));
      expect(
        isErrorResponse(await callTool(m.rawToken, "delete_workflow", { name: "pinned-workflow" })),
      ).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("appends workflow positions and refuses duplicate worker names on create and update", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldManager(db);
      await seedRoles(db, m.projectId);
      const coordinator = (
        await db
          .select()
          .from(roles)
          .where(and(eq(roles.projectId, m.projectId), eq(roles.name, "coordinator")))
      )[0];
      if (!coordinator) throw new Error("Missing coordinator role");
      await db.insert(workflows).values({
        id: ulid(),
        projectId: m.projectId,
        name: "existing",
        coordinatorRoleId: coordinator.id,
        position: 8,
      });

      const create = { name: "new", coordinator_role: "coordinator", worker_roles: ["dev"] };
      const rejected = await callTool(m.rawToken, "create_workflow", {
        ...create,
        worker_roles: ["dev", "dev"],
      });
      expect(isErrorResponse(rejected)).toBe(true);
      expect(errorMessage(rejected)).toBe('duplicate worker role "dev"');
      expect(isErrorResponse(await callTool(m.rawToken, "create_workflow", create))).toBe(false);

      const [stored] = await db
        .select()
        .from(workflows)
        .where(and(eq(workflows.projectId, m.projectId), eq(workflows.name, create.name)));
      expect(stored?.position).toBe(9);
      const update = await callTool(m.rawToken, "update_workflow", {
        name: create.name,
        worker_roles: ["test", "test"],
      });
      expect(isErrorResponse(update)).toBe(true);
      expect(errorMessage(update)).toBe('duplicate worker role "test"');
      expect(payloadText(await callTool(m.rawToken, "list_workflows"))).toBe(
        "existing: coordinator (coordinator)\nnew: coordinator (coordinator), dev",
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses the Manager role as coordinator or worker of a workflow, including on restore", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldManager(db);
      await seedRoles(db, m.projectId);
      const refusal = "The Manager role can only coordinate the Manager workflow";
      const before = await db.select().from(workflows).orderBy(workflows.id);
      for (const create of [
        { name: "led", coordinator_role: "manager", worker_roles: [] },
        { name: "joined", coordinator_role: "coordinator", worker_roles: ["dev", "manager"] },
      ]) {
        const response = await callTool(m.rawToken, "create_workflow", create);
        expect(isErrorResponse(response), create.name).toBe(true);
        expect(errorMessage(response)).toBe(refusal);
      }
      expect(await db.select().from(workflows).orderBy(workflows.id)).toEqual(before);

      expect(
        isErrorResponse(
          await callTool(m.rawToken, "create_workflow", {
            name: "work",
            coordinator_role: "coordinator",
            worker_roles: ["dev"],
          }),
        ),
      ).toBe(false);
      const [work] = await db
        .select()
        .from(workflows)
        .where(and(eq(workflows.projectId, m.projectId), eq(workflows.name, "work")));
      if (!work) throw new Error("Missing workflow");
      const updates: ToolArgs[] = [
        { name: "work", coordinator_role: "manager" },
        { name: "work", worker_roles: ["dev", "manager"] },
      ];
      for (const update of updates) {
        const response = await callTool(m.rawToken, "update_workflow", update);
        expect(isErrorResponse(response)).toBe(true);
        expect(errorMessage(response)).toBe(refusal);
      }
      expect((await db.select().from(workflows).where(eq(workflows.id, work.id)))[0]).toEqual(work);
      expect(
        (await db.select().from(workflowRoles).where(eq(workflowRoles.workflowId, work.id))).map(
          (row) => row.roleId,
        ),
      ).not.toContain(m.managerRoleId);

      await db.update(workflows).set({ deletedAt: new Date() }).where(eq(workflows.id, work.id));
      await db.insert(workflowRoles).values({ workflowId: work.id, roleId: m.managerRoleId });
      const restored = await callTool(m.rawToken, "restore_workflow", { name: "work" });
      expect(isErrorResponse(restored)).toBe(true);
      expect(errorMessage(restored)).toBe(`cannot restore workflow "work": ${refusal}`);
      expect(
        (await db.select().from(workflows).where(eq(workflows.id, work.id)))[0]?.deletedAt,
      ).not.toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("prunes stored agent overrides on coordinator and worker changes", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldManager(db);
      await seedRoles(db, m.projectId);
      const roleByName = new Map(
        (await db.select().from(roles).where(eq(roles.projectId, m.projectId))).map((role) => [
          role.name,
          role.id,
        ]),
      );
      const coordinator = roleByName.get("coordinator");
      const worker = roleByName.get("dev");
      const nextCoordinator = roleByName.get("test");
      if (!coordinator || !worker || !nextCoordinator) throw new Error("Missing workflow roles");

      const workflowId = ulid();
      const workerOverride = { type: "claude", model: "opus", effort: "high" } as const;
      await db.insert(workflows).values({
        id: workflowId,
        projectId: m.projectId,
        name: "override-check",
        coordinatorRoleId: coordinator,
        agentOverrides: {
          [coordinator]: { type: "claude", model: "opus" },
          [worker]: workerOverride,
        },
      });
      await db.insert(workflowRoles).values({ workflowId, roleId: worker });
      const readOverrides = async () => {
        const [workflow] = await db.select().from(workflows).where(eq(workflows.id, workflowId));
        return workflow?.agentOverrides;
      };
      expect(
        isErrorResponse(
          await callTool(m.rawToken, "update_workflow", {
            name: "override-check",
            coordinator_role: "test",
          }),
        ),
      ).toBe(false);
      expect(await readOverrides()).toEqual({ [worker]: workerOverride });
      expect(
        isErrorResponse(
          await callTool(m.rawToken, "update_workflow", {
            name: "override-check",
            worker_roles: [],
          }),
        ),
      ).toBe(false);
      expect(await readOverrides()).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("labels each workflow and validator membership without confusing reused names", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      async function seedReusedNames(projectId: string, coordinatorRoleId: string) {
        const archivedWorker = ulid();
        const activeValidator = ulid();
        const commonRole = {
          projectId,
          name: "review",
          description: "Review",
          systemPrompt: "Review",
          agent: { type: "claude", model: "sonnet" } as const,
        };
        await db.insert(roles).values([
          { ...commonRole, id: archivedWorker, deletedAt: new Date() },
          { ...commonRole, id: activeValidator, isValidator: true },
        ]);

        const currentId = ulid();
        const archivedId = ulid();
        const commonWorkflow = { projectId, name: "secure", coordinatorRoleId };
        await db.insert(workflows).values([
          { ...commonWorkflow, id: currentId, description: "Current", position: 6 },
          {
            ...commonWorkflow,
            id: archivedId,
            description: "Archived",
            position: 3,
            deletedAt: new Date(),
          },
        ]);
        await db.insert(workflowRoles).values([
          { workflowId: currentId, roleId: archivedWorker },
          { workflowId: currentId, roleId: activeValidator },
          { workflowId: archivedId, roleId: archivedWorker },
        ]);
        await db
          .update(workflows)
          .set({ defaultValidatorRoleId: activeValidator })
          .where(eq(workflows.id, currentId));
      }
      function checkMemberships(line: string | undefined, validatorLabel: string) {
        const [names, description] = line?.split("\t") ?? [];
        expect(description).toBe("Current");
        expect(names?.startsWith("secure: coordinator (coordinator), ")).toBe(true);
        expect(names?.split(", ").slice(1).sort()).toEqual(["review", validatorLabel].sort());
      }

      const m = await scaffoldManager(db);
      await seedRoles(db, m.projectId);
      const [coord] = await db
        .select({ id: roles.id })
        .from(roles)
        .where(and(eq(roles.projectId, m.projectId), eq(roles.name, "coordinator")));
      if (!coord) throw new Error("Missing coordinator role");
      await seedReusedNames(m.projectId, coord.id);
      const manager = payloadText(
        await callTool(m.rawToken, "list_workflows", { include_deleted: true }),
      ).split("\n");
      expect(manager[0]).toBe("secure[deleted]: coordinator (coordinator), review\tArchived");
      checkMemberships(manager[1], "review (default validator)");
      expect(manager).toHaveLength(2);

      process.env.MCP_SESSION_JWT_SECRET = "test-secret-that-is-long-enough";
      const s = await scaffoldTask(db, { withWorker: false });
      await seedReusedNames(s.projectId, s.coordinatorRoleId);
      const token = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          role: "coordinator",
          projectId: s.projectId,
          task: formatTaskSessionClaimForTest(s.taskNumber),
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      for (const kind of ["regular", "goal"] as const) {
        if (kind === "goal") await updateTaskPolicy(db, s.taskId, { kind });
        const coordinator = payloadText(await callTool(token, "list_workflows")).split("\n");
        expect(coordinator[0]).toBe("W: coordinator (coordinator), dev");
        checkMemberships(coordinator[1], "review (validator)");
        expect(coordinator).toHaveLength(2);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("marks a custom-named validator as its workflow default", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldManager(db);
      await seedRoles(db, m.projectId);
      await db.insert(roles).values({
        id: ulid(),
        projectId: m.projectId,
        name: "sec-review",
        description: "Security review",
        systemPrompt: "Review",
        agent: { type: "claude", model: "sonnet" },
        isValidator: true,
      });
      const created = await callTool(m.rawToken, "create_workflow", {
        name: "secure",
        coordinator_role: "coordinator",
        worker_roles: ["dev", "sec-review"],
        default_validator_role: "sec-review",
      });
      expect(isErrorResponse(created)).toBe(false);
      expect(payloadText(await callTool(m.rawToken, "list_workflows"))).toBe(
        "secure: coordinator (coordinator), dev, sec-review (default validator)",
      );
      const machine = JSON.parse(
        payloadText(await callTool(m.rawToken, "list_workflows", {}, "mem")),
      ) as { workflows: WireRow[] };
      expect(machine).toEqual({
        workflows: [
          {
            name: "secure",
            coordinator_role: "coordinator",
            worker_roles: ["dev", "sec-review"],
            default_validator_role: "sec-review",
            is_goal_workflow: false,
            is_collab_workflow: false,
            delegation_style: "focused",
            deleted: false,
          },
        ],
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("delegation_style: create, list tag, omitted update keeps it, explicit focused reverts", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldManager(db);
      await seedRoles(db, m.projectId);
      const created = await callTool(m.rawToken, "create_workflow", {
        name: "parallel",
        coordinator_role: "coordinator",
        worker_roles: ["dev"],
        delegation_style: "fan_out",
      });
      expect(isErrorResponse(created)).toBe(false);
      const listText = async () => payloadText(await callTool(m.rawToken, "list_workflows"));
      const machineStyle = async () =>
        (
          JSON.parse(payloadText(await callTool(m.rawToken, "list_workflows", {}, "mem"))) as {
            workflows: WireRow[];
          }
        ).workflows[0]?.delegation_style;
      expect(await listText()).toBe("parallel[fan-out]: coordinator (coordinator), dev");
      expect(await machineStyle()).toBe("fan_out");

      const membership = await callTool(m.rawToken, "update_workflow", {
        name: "parallel",
        worker_roles: ["dev", "test"],
        description: "Parallel team",
      });
      expect(isErrorResponse(membership)).toBe(false);
      expect(await machineStyle()).toBe("fan_out");

      const reverted = await callTool(m.rawToken, "update_workflow", {
        name: "parallel",
        delegation_style: "focused",
      });
      expect(isErrorResponse(reverted)).toBe(false);
      expect(await machineStyle()).toBe("focused");
      expect(await listText()).toBe(
        "parallel: coordinator (coordinator), dev, test\tParallel team",
      );

      const invalid = await callTool(m.rawToken, "update_workflow", {
        name: "parallel",
        delegation_style: "swarm",
      });
      expect(isErrorResponse(invalid)).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("workflow CRUD: create/list omits ids, is_goal_workflow flag, update/delete/restore by name, duplicate-name and unknown-role rejection, flip guard under active task (merged)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldManager(db);
      await seedRoles(db, m.projectId);

      // variant: create_workflow accepts role names; output is { name } only;
      // list_workflows omits UUID fields. Must run first — asserts exactly
      // one workflow exists so far.
      const created = await callTool(m.rawToken, "create_workflow", {
        name: "dev-test1",
        coordinator_role: "coordinator",
        worker_roles: ["dev", "test"],
      });
      expect(isErrorResponse(created)).toBe(false);
      expect(payloadText(created)).toBe("dev-test1");

      const listed = await callTool(m.rawToken, "list_workflows", {});
      const lst = readWorkflowText(payloadText(listed)) as { workflows: WireRow[] };
      expect(lst.workflows).toHaveLength(1);
      const row = lst.workflows[0];
      if (!row) throw new Error("expected one workflow row");
      expect(row.name).toBe("dev-test1");
      expect(row.coordinator_role).toBe("coordinator");
      expect(row.worker_roles).toEqual(["dev", "test"]);
      expect(row.deleted).toBe(false);
      expect(row.is_goal_workflow).toBe(false);
      expect(row.is_collab_workflow).toBe(false);
      expect("id" in row).toBe(false);
      expect("coordinator_role_id" in row).toBe(false);
      expect("worker_role_ids" in row).toBe(false);

      // variant: list_workflows exposes is_goal_workflow so the manager can
      // tell the kinds apart
      await callTool(m.rawToken, "create_workflow", {
        name: "dev-test3",
        coordinator_role: "coordinator",
        worker_roles: ["dev"],
      });
      await callTool(m.rawToken, "create_workflow", {
        name: "goal3",
        coordinator_role: "coordinator",
        worker_roles: ["dev"],
        is_goal_workflow: true,
      });
      await callTool(m.rawToken, "create_workflow", {
        name: "collab3",
        coordinator_role: "coordinator",
        worker_roles: [],
        is_collab_workflow: true,
      });
      const listed2 = await callTool(m.rawToken, "list_workflows", {});
      const lst2 = readWorkflowText(payloadText(listed2)) as { workflows: WireRow[] };
      const byName2 = new Map(lst2.workflows.map((w) => [w.name, w]));
      expect(byName2.get("dev-test3")?.is_goal_workflow).toBe(false);
      expect(byName2.get("goal3")?.is_goal_workflow).toBe(true);
      expect(byName2.get("collab3")?.is_collab_workflow).toBe(true);

      const conflicting = await callTool(m.rawToken, "create_workflow", {
        name: "conflicting3",
        coordinator_role: "coordinator",
        worker_roles: [],
        is_goal_workflow: true,
        is_collab_workflow: true,
      });
      expect(isErrorResponse(conflicting)).toBe(true);
      expect(errorMessage(conflicting)).toMatch(/cannot be both/i);

      const conflictingUpdate = await callTool(m.rawToken, "update_workflow", {
        name: "collab3",
        is_goal_workflow: true,
      });
      expect(isErrorResponse(conflictingUpdate)).toBe(true);
      expect(errorMessage(conflictingUpdate)).toMatch(/cannot be both/i);

      // variant: update_workflow / delete_workflow / restore_workflow all key
      // by name
      await callTool(m.rawToken, "create_workflow", {
        name: "wf4",
        coordinator_role: "coordinator",
        worker_roles: ["dev"],
      });
      const upd = await callTool(m.rawToken, "update_workflow", {
        name: "wf4",
        worker_roles: ["dev", "test"],
      });
      expect(isErrorResponse(upd)).toBe(false);
      const wfRow = await db
        .select()
        .from(workflows)
        .where(and(eq(workflows.projectId, m.projectId), eq(workflows.name, "wf4")))
        .limit(1);
      const wf4 = wfRow[0];
      if (!wf4) throw new Error("expected workflow row");
      expect(wf4.deletedAt).toBeNull();
      const wrs = await db.select().from(workflowRoles).where(eq(workflowRoles.workflowId, wf4.id));
      expect(wrs).toHaveLength(2);

      const del = await callTool(m.rawToken, "delete_workflow", { name: "wf4" });
      expect(isErrorResponse(del)).toBe(false);
      const afterDel = await db
        .select()
        .from(workflows)
        .where(and(eq(workflows.projectId, m.projectId), eq(workflows.name, "wf4")))
        .limit(1);
      expect(afterDel[0]?.deletedAt).not.toBeNull();

      const rest = await callTool(m.rawToken, "restore_workflow", { name: "wf4" });
      expect(isErrorResponse(rest)).toBe(false);
      const afterRest = await db
        .select()
        .from(workflows)
        .where(and(eq(workflows.projectId, m.projectId), eq(workflows.name, "wf4")))
        .limit(1);
      expect(afterRest[0]?.deletedAt).toBeNull();

      // variant: duplicate active workflow name fails with a clear MCP error
      const dupFirst = await callTool(m.rawToken, "create_workflow", {
        name: "wf5",
        coordinator_role: "coordinator",
        worker_roles: [],
      });
      expect(isErrorResponse(dupFirst)).toBe(false);
      const dupSecond = await callTool(m.rawToken, "create_workflow", {
        name: "wf5",
        coordinator_role: "coordinator",
        worker_roles: [],
      });
      expect(isErrorResponse(dupSecond)).toBe(true);
      expect(errorMessage(dupSecond)).toMatch(/already in use/i);

      // variant: create_workflow rejects unknown role names with a clear error
      const bad = await callTool(m.rawToken, "create_workflow", {
        name: "wf14",
        coordinator_role: "coordinator",
        worker_roles: ["nonexistent"],
      });
      expect(isErrorResponse(bad)).toBe(true);
      expect(errorMessage(bad)).toMatch(/role .*nonexistent.* not active/i);

      // variant: update_workflow refuses to flip is_goal_workflow under tasks
      // already using it
      await callTool(m.rawToken, "create_workflow", {
        name: "wf2",
        coordinator_role: "coordinator",
        worker_roles: ["dev"],
      });
      const wf2Rows = await db.select().from(workflows).where(eq(workflows.name, "wf2")).limit(1);
      const wf2Id = wf2Rows[0]?.id;
      if (!wf2Id) throw new Error("expected the created workflow");

      // Unused → the flip is allowed.
      const ok = await callTool(m.rawToken, "update_workflow", {
        name: "wf2",
        is_goal_workflow: true,
      });
      expect(isErrorResponse(ok)).toBe(false);
      await callTool(m.rawToken, "update_workflow", { name: "wf2", is_goal_workflow: false });

      // A regular task now uses it — flipping it to a goal workflow would
      // strand that task on the wrong side of the pairing.
      await db.insert(tasks).values(
        withTaskExecutionPolicy({
          id: ulid(),
          projectId: m.projectId,
          number: 900,
          slug: "user",
          title: "User",
          content: "C",
          requirePlanApproval: false,
          createdBy: m.userId,
          workflowId: wf2Id,
          kind: "regular",
        }),
      );
      await seedTaskOwners(db);
      const blocked = await callTool(m.rawToken, "update_workflow", {
        name: "wf2",
        is_goal_workflow: true,
      });
      expect(isErrorResponse(blocked)).toBe(true);
      expect(payloadText(blocked)).toMatch(/already using this workflow/i);

      const after = await db.select().from(workflows).where(eq(workflows.id, wf2Id)).limit(1);
      expect(after[0]?.isGoalWorkflow).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("workflow validator constraints: two validators need a default on every kind, validator coordinator rejection, add/flip a second validator (merged)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldManager(db);
      await seedRoles(db, m.projectId);
      await seedValidators(db, m.projectId);

      // variant: two validators need a default on a regular workflow too
      const regular = await callTool(m.rawToken, "create_workflow", {
        name: "regular-two-validators",
        coordinator_role: "coordinator",
        worker_roles: ["val-fe", "val-be"],
      });
      expect(isErrorResponse(regular)).toBe(true);
      expect(errorMessage(regular)).toMatch(/must nominate a default validator role/);
      const regularOk = await callTool(m.rawToken, "create_workflow", {
        name: "regular-two-validators",
        coordinator_role: "coordinator",
        worker_roles: ["val-fe", "val-be"],
        default_validator_role: "val-fe",
      });
      expect(isErrorResponse(regularOk)).toBe(false);

      const goal = await callTool(m.rawToken, "create_workflow", {
        name: "goal-two-validators",
        coordinator_role: "coordinator",
        worker_roles: ["val-fe", "val-be"],
        default_validator_role: "val-fe",
        is_goal_workflow: true,
      });
      expect(isErrorResponse(goal)).toBe(false);
      const listedGoal = await callTool(m.rawToken, "list_workflows", {});
      const lstGoal = readWorkflowText(payloadText(listedGoal)) as { workflows: WireRow[] };
      const goalRow = lstGoal.workflows.find((w) => w.name === "goal-two-validators");
      expect(goalRow?.worker_roles).toEqual(["val-fe", "val-be"]);
      expect(goalRow?.default_validator_role).toBe("val-fe");

      const changedDefault = await callTool(m.rawToken, "update_workflow", {
        name: "goal-two-validators",
        default_validator_role: "val-be",
      });
      expect(isErrorResponse(changedDefault)).toBe(false);
      await callTool(m.rawToken, "update_workflow", {
        name: "goal-two-validators",
        default_validator_role: "val-fe",
      });

      // variant: create_workflow rejects a validator coordinator regardless
      // of is_goal_workflow
      for (const isGoal of [false, true]) {
        const res = await callTool(m.rawToken, "create_workflow", {
          name: `coord-validator-${String(isGoal)}`,
          coordinator_role: "val-fe",
          worker_roles: [],
          is_goal_workflow: isGoal,
        });
        expect(isErrorResponse(res)).toBe(true);
        expect(errorMessage(res)).toMatch(/coordinator role cannot be a validator/);
      }

      // variant: a two-validator goal workflow can turn regular
      const createdGoalWf = await callTool(m.rawToken, "create_workflow", {
        name: "goalwf8",
        coordinator_role: "coordinator",
        worker_roles: ["val-fe", "val-be"],
        default_validator_role: "val-fe",
        is_goal_workflow: true,
      });
      expect(isErrorResponse(createdGoalWf)).toBe(false);

      // worker_roles omitted → effective set read from the existing rows.
      const flip = await callTool(m.rawToken, "update_workflow", {
        name: "goalwf8",
        is_goal_workflow: false,
      });
      expect(isErrorResponse(flip)).toBe(false);
      const goalwf8Rows = await db
        .select({
          isGoalWorkflow: workflows.isGoalWorkflow,
          defaultValidatorRoleId: workflows.defaultValidatorRoleId,
        })
        .from(workflows)
        .where(and(eq(workflows.projectId, m.projectId), eq(workflows.name, "goalwf8")))
        .limit(1);
      expect(goalwf8Rows[0]?.isGoalWorkflow).toBe(false);
      expect(goalwf8Rows[0]?.defaultValidatorRoleId).not.toBeNull();

      // variant: a regular workflow created with one validator nominates it,
      // and keeps it as default when a second validator joins
      await callTool(m.rawToken, "create_workflow", {
        name: "wf-regular9",
        coordinator_role: "coordinator",
        worker_roles: ["val-fe"],
      });
      const added = await callTool(m.rawToken, "update_workflow", {
        name: "wf-regular9",
        worker_roles: ["val-fe", "val-be"],
      });
      expect(isErrorResponse(added)).toBe(false);
      const listed9 = await callTool(m.rawToken, "list_workflows", {});
      const row9 = (
        readWorkflowText(payloadText(listed9)) as { workflows: WireRow[] }
      ).workflows.find((w) => w.name === "wf-regular9");
      expect(row9?.default_validator_role).toBe("val-fe");

      // A non-default validator may still be turned off, and re-setting an
      // existing one is a no-op. Run last because the other cases need both.
      await callTool(m.rawToken, "create_workflow", {
        name: "wf-regular12",
        coordinator_role: "coordinator",
        worker_roles: ["val-fe"],
      });
      // Re-setting the flag on the workflow's own validator must not trip the
      // guard — it would otherwise find ITSELF as the existing validator.
      const again = await callTool(m.rawToken, "update_role", {
        name: "val-be",
        is_validator: true,
      });
      expect(isErrorResponse(again)).toBe(false);
      const off = await callTool(m.rawToken, "update_role", {
        name: "val-be",
        is_validator: false,
      });
      expect(isErrorResponse(off)).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("update_role validator back-door guard: coordinator rejected, second validator allowed, drifted-illegal restore blocked (merged)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldManager(db);
      await seedRoles(db, m.projectId);
      await seedValidators(db, m.projectId);

      // variant: restore_workflow refuses a workflow that drifted illegal
      // while archived. Runs first — leaves "coordinator" back at
      // is_validator=false so the later variants start from a clean slate.
      await callTool(m.rawToken, "create_workflow", {
        name: "wf-regular13",
        coordinator_role: "coordinator",
        worker_roles: ["dev", "val-fe"],
      });
      await callTool(m.rawToken, "delete_workflow", { name: "wf-regular13" });

      // Legal only because the workflow is archived.
      const flip13 = await callTool(m.rawToken, "update_role", {
        name: "coordinator",
        is_validator: true,
      });
      expect(isErrorResponse(flip13)).toBe(false);

      const restored = await callTool(m.rawToken, "restore_workflow", { name: "wf-regular13" });
      expect(isErrorResponse(restored)).toBe(true);
      expect(errorMessage(restored)).toMatch(/cannot restore workflow "wf-regular13"/);
      expect(errorMessage(restored)).toMatch(/coordinator role cannot be a validator/);

      const wf13Rows = await db
        .select({ deletedAt: workflows.deletedAt })
        .from(workflows)
        .where(and(eq(workflows.projectId, m.projectId), eq(workflows.name, "wf-regular13")))
        .limit(1);
      expect(wf13Rows[0]?.deletedAt).not.toBeNull();

      // Unmarking the coordinator makes it restorable.
      await callTool(m.rawToken, "update_role", { name: "coordinator", is_validator: false });
      const restoredOk = await callTool(m.rawToken, "restore_workflow", { name: "wf-regular13" });
      expect(isErrorResponse(restoredOk)).toBe(false);

      // variant: update_role cannot back-door a validator coordinator, and a
      // second validator keeps the existing default. Uses a dedicated "coord10" coordinator role (not
      // the shared "coordinator") so the "coordinates workflow X" error names
      // an unambiguous single workflow even though "coordinator" itself also
      // coordinates wf-regular13 above.
      const coord10Id = ulid();
      await db.insert(roles).values({
        id: coord10Id,
        projectId: m.projectId,
        name: "coord10",
        description: "Coord 10",
        systemPrompt: "c",
        agent: { type: "claude", model: "sonnet" },
      });
      await callTool(m.rawToken, "create_workflow", {
        name: "wf-regular10",
        coordinator_role: "coord10",
        worker_roles: ["dev", "val-fe"],
      });

      // The workflow's coordinator can never become a validator.
      const coordFlip = await callTool(m.rawToken, "update_role", {
        name: "coord10",
        is_validator: true,
      });
      expect(isErrorResponse(coordFlip)).toBe(true);
      expect(errorMessage(coordFlip)).toMatch(/coordinates workflow "wf-regular10"/);

      // `dev` becomes a second validator; val-fe stays the default here and
      // in wf-regular13 above.
      const secondFlip = await callTool(m.rawToken, "update_role", {
        name: "dev",
        is_validator: true,
      });
      expect(isErrorResponse(secondFlip)).toBe(false);
      const listed10 = await callTool(m.rawToken, "list_workflows", {});
      const row10 = (
        readWorkflowText(payloadText(listed10)) as { workflows: WireRow[] }
      ).workflows.find((w) => w.name === "wf-regular10");
      expect(row10?.default_validator_role).toBe("val-fe");

      const roleRows = await db
        .select({ name: roles.name, isValidator: roles.isValidator })
        .from(roles)
        .where(eq(roles.projectId, m.projectId));
      const byName = new Map(roleRows.map((r) => [r.name, r.isValidator]));
      expect(byName.get("coord10")).toBe(false);
      expect(byName.get("dev")).toBe(true);

      // variant: update_role allows a second validator on a GOAL workflow.
      // Uses a dedicated "dev11" role so only wf-goal11 is affected.
      const dev11Id = ulid();
      await db.insert(roles).values({
        id: dev11Id,
        projectId: m.projectId,
        name: "dev11",
        description: "Dev 11",
        systemPrompt: "d",
        agent: { type: "claude", model: "sonnet" },
      });
      await callTool(m.rawToken, "create_workflow", {
        name: "wf-goal11",
        coordinator_role: "coordinator",
        worker_roles: ["dev11", "val-fe"],
        is_goal_workflow: true,
      });
      const goalFlip = await callTool(m.rawToken, "update_role", {
        name: "dev11",
        is_validator: true,
      });
      expect(isErrorResponse(goalFlip)).toBe(false);
      const dev11Rows = await db
        .select({ isValidator: roles.isValidator })
        .from(roles)
        .where(and(eq(roles.projectId, m.projectId), eq(roles.name, "dev11")))
        .limit(1);
      expect(dev11Rows[0]?.isValidator).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("delete_role/restore_role/restore_workflow keep the workflow default validator", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldManager(db);
      await seedRoles(db, m.projectId);
      await seedValidators(db, m.projectId);
      const created = await callTool(m.rawToken, "create_workflow", {
        name: "wf-restore",
        coordinator_role: "coordinator",
        worker_roles: ["val-fe"],
      });
      expect(isErrorResponse(created)).toBe(false);
      const readDefault = async () => {
        const listed = await callTool(m.rawToken, "list_workflows", { include_deleted: true });
        return (readWorkflowText(payloadText(listed)) as { workflows: WireRow[] }).workflows.find(
          (w) => w.name === "wf-restore",
        )?.default_validator_role;
      };
      expect(await readDefault()).toBe("val-fe");

      expect(isErrorResponse(await callTool(m.rawToken, "delete_role", { name: "val-fe" }))).toBe(
        false,
      );
      expect(await readDefault()).toBeNull();
      expect(isErrorResponse(await callTool(m.rawToken, "restore_role", { name: "val-fe" }))).toBe(
        false,
      );
      expect(await readDefault()).toBe("val-fe");

      // Archived workflow: the role restore skips it, the workflow restore repairs it.
      await callTool(m.rawToken, "delete_workflow", { name: "wf-restore" });
      await callTool(m.rawToken, "delete_role", { name: "val-fe" });
      await callTool(m.rawToken, "restore_role", { name: "val-fe" });
      const restored = await callTool(m.rawToken, "restore_workflow", { name: "wf-restore" });
      expect(isErrorResponse(restored)).toBe(false);
      expect(await readDefault()).toBe("val-fe");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  // note: reads the FIRST McpToolCall event per tool for this managerTaskId —
  // sharing a DB with the CRUD/validator variants above (which also call
  // create/update/delete/restore_workflow) would let an earlier variant's
  // event win the lookup instead of this test's own workflow. Kept isolated.
  it("McpToolCall events carry internal workflow UUID across create/update/delete/restore", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldManager(db);
      await seedRoles(db, m.projectId);
      await callTool(m.rawToken, "create_workflow", {
        name: "wf",
        coordinator_role: "coordinator",
        worker_roles: ["dev"],
      });
      await callTool(m.rawToken, "update_workflow", { name: "wf", worker_roles: ["dev", "test"] });
      await callTool(m.rawToken, "delete_workflow", { name: "wf" });
      await callTool(m.rawToken, "restore_workflow", { name: "wf" });

      const evRows = await db.select().from(events).where(eq(events.taskId, m.managerTaskId));
      const calls = evRows
        .filter((e) => e.eventType === "McpToolCall")
        .map(
          (e) =>
            e.payload as {
              type: "McpToolCall";
              tool: string;
              entityRef?: { kind: string; workflowId?: string };
            },
        );

      const byTool = new Map<string, { kind: string; workflowId?: string } | undefined>();
      for (const c of calls) {
        if (!byTool.has(c.tool)) byTool.set(c.tool, c.entityRef);
      }

      const wfRow = await db
        .select({ id: workflows.id })
        .from(workflows)
        .where(
          and(
            eq(workflows.projectId, m.projectId),
            eq(workflows.name, "wf"),
            isNull(workflows.deletedAt),
          ),
        )
        .limit(1);
      const expectedWfId = wfRow[0]?.id;
      expect(typeof expectedWfId).toBe("string");

      for (const tool of [
        "create_workflow",
        "update_workflow",
        "delete_workflow",
        "restore_workflow",
      ]) {
        const ref = byTool.get(tool);
        expect(ref, `tool ${tool}`).toBeDefined();
        expect(ref?.kind).toBe("workflow");
        expect(ref?.workflowId).toBe(expectedWfId);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

async function runtimeManagerToken(db: TestDb, m: ManagerScaffold): Promise<string> {
  process.env.MCP_SESSION_JWT_SECRET = "test-secret-that-is-long-enough";
  const [agent] = await db.select().from(agents).where(eq(agents.id, m.managerAgentId));
  const [managerTask] = await db.select().from(tasks).where(eq(tasks.id, m.managerTaskId));
  if (!agent || !managerTask) throw new Error("manager fixture is incomplete");
  const { runtimeId } = await createTestRuntime(db, {
    accountId: m.accountId,
  });
  await db
    .update(agents)
    .set({ runtimeId, turnIncarnationId: crypto.randomUUID() })
    .where(eq(agents.id, agent.id));
  return signMcpJwt(
    {
      sub: agent.wireName,
      task: formatTaskSessionClaimForTest(managerTask.number),
      projectId: m.projectId,
      role: "manager",
      executionGeneration: agent.executionGeneration,
    },
    getMcpJwtSecret(),
  );
}

describe("manager MCP — loops", () => {
  interface LoopScaffold extends ManagerScaffold {
    runtimeId: string;
    labelId: string;
    workflowId: string;
  }

  async function scaffoldLoops(db: TestDb): Promise<LoopScaffold> {
    const m = await scaffoldManager(db);
    await db.insert(roles).values([
      {
        id: ulid(),
        projectId: m.projectId,
        name: "coordinator",
        description: "Coord",
        systemPrompt: "c",
        agent: { type: "claude", model: "sonnet" },
      },
      {
        id: ulid(),
        projectId: m.projectId,
        name: "dev",
        description: "Dev",
        systemPrompt: "d",
        agent: { type: "claude", model: "sonnet" },
      },
    ]);
    const workflow = await callTool(m.rawToken, "create_workflow", {
      name: "standard",
      coordinator_role: "coordinator",
      worker_roles: ["dev"],
    });
    expect(isErrorResponse(workflow)).toBe(false);
    const [workflowRow] = await db
      .select({ id: workflows.id })
      .from(workflows)
      .where(and(eq(workflows.projectId, m.projectId), eq(workflows.name, "standard")));
    if (!workflowRow) throw new Error("missing workflow");
    const { runtimeId } = await createTestRuntime(db, {
      accountId: m.accountId,
      name: "build-box",
    });
    const labelId = ulid();
    await db
      .insert(taskLabels)
      .values({ id: labelId, projectId: m.projectId, name: "bug", description: "Bug" });
    return { ...m, runtimeId, labelId, workflowId: workflowRow.id };
  }

  function scheduleDefinition(overrides: Record<string, string | null | object> = {}) {
    return {
      action: "create",
      name: "Weekly report",
      workflow: "standard",
      runtimeRouting: "runtime",
      runtime: "build-box",
      label: "bug",
      trigger: {
        provider: "schedule",
        eventTypes: ["tick"],
        authorityConfig: { cron: "0 9 * * 1", timezone: "UTC" },
      },
      config: { title: "Weekly {payload.nominalFireAt}" },
      ...overrides,
    };
  }

  const createdId = (text: string) => {
    const id = /^created (\S+) revision 1, /u.exec(text)?.[1];
    if (!id) throw new Error(`unexpected create output: ${text}`);
    return id;
  };

  it("creates a disabled loop from names, lists it, and round-trips get → update", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldLoops(db);
      const created = await callTool(m.rawToken, "create_loop", {
        definition: JSON.stringify(scheduleDefinition()),
      });
      expect(isErrorResponse(created)).toBe(false);
      const createdText = payloadText(created);
      const loopId = createdId(createdText);
      expect(createdText).toBe(
        `created ${loopId} revision 1, disabled (the user enables it in Settings → Loops)`,
      );
      const [creation] = await db
        .select({ payload: events.payload })
        .from(events)
        .where(sql`${events.payload}->>'tool' = 'create_loop'`);
      expect(creation?.payload).toMatchObject({ rowTarget: { name: "Weekly report" } });
      const [head] = await db.select().from(projectLoops).where(eq(projectLoops.id, loopId));
      const [subscription] = await db
        .select()
        .from(projectSubscriptions)
        .where(eq(projectSubscriptions.loopId, loopId));
      const [revision] = await db
        .select()
        .from(projectLoopRevisions)
        .where(eq(projectLoopRevisions.loopId, loopId));
      expect(head?.enabled).toBe(false);
      expect(subscription?.enabled).toBe(false);
      expect(revision).toMatchObject({
        revisionNumber: 1,
        workflowId: m.workflowId,
        runtimeId: m.runtimeId,
        labelId: m.labelId,
        runAsUserId: m.userId,
      });

      expect(payloadText(await callTool(m.rawToken, "list_loops"))).toBe(
        `${loopId}\tWeekly report\tcreates tasks\tschedule tick\tdisabled\tpriority ${String(head?.priority)}`,
      );

      const got = payloadText(await callTool(m.rawToken, "get_loop", { loop_id: loopId }));
      const [header, trigger, creates, definitionLabel, ...definitionLines] = got.split("\n");
      expect(header).toBe(`loop ${loopId}\tWeekly report\tdisabled\trevision 1`);
      expect(trigger).toBe("trigger: schedule tick, cron 0 9 * * 1, timezone UTC");
      expect(creates).toBe(
        "creates: workflow standard, runtime build-box, label bug, run as user_testuser",
      );
      expect(definitionLabel).toBe("definition:");
      const definition = JSON.parse(definitionLines.join("\n")) as Record<string, WireValue>;
      expect(definition).toMatchObject({
        action: "create",
        workflow: "standard",
        runtimeRouting: "runtime",
        runtime: "build-box",
        label: "bug",
        runAs: "user_testuser",
      });

      await db.update(projectLoops).set({ enabled: true }).where(eq(projectLoops.id, loopId));
      await db
        .update(projectSubscriptions)
        .set({ enabled: true })
        .where(eq(projectSubscriptions.loopId, loopId));
      const updated = await callTool(m.rawToken, "update_loop", {
        loop_id: loopId,
        expected_revision: 1,
        definition: JSON.stringify({ ...definition, name: "Weekly digest" }),
      });
      expect(payloadText(updated)).toBe(
        `published ${loopId} revision 2, enabled: changes are live`,
      );
      const stale = await callTool(m.rawToken, "update_loop", {
        loop_id: loopId,
        expected_revision: 1,
        definition: JSON.stringify({ ...definition, name: "Stale edit" }),
      });
      expect(isErrorResponse(stale)).toBe(true);
      expect(errorMessage(stale)).toContain("Loop revision changed");
      const [after] = await db.select().from(projectLoops).where(eq(projectLoops.id, loopId));
      expect(after).toMatchObject({ name: "Weekly digest", enabled: true });
      const revisions = await db
        .select({ revision: projectLoopRevisions.revisionNumber })
        .from(projectLoopRevisions)
        .where(eq(projectLoopRevisions.loopId, loopId));
      expect(revisions).toHaveLength(2);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("creates and republishes webhook loops without exposing credentials", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldLoops(db);
      const webhook = await callTool(m.rawToken, "create_loop", {
        definition: JSON.stringify(
          scheduleDefinition({
            name: "Hook",
            trigger: {
              provider: "webhook",
              eventTypes: ["request"],
              authorityConfig: { authMode: "hmac_sha256", authHeaderName: "x-unc-signature" },
              samplePayload: {},
            },
            config: { title: "Hook {event.type}" },
          }),
        ),
      });
      expect(isErrorResponse(webhook)).toBe(false);
      const webhookText = payloadText(webhook);
      expect(webhookText.split("\n")[1]).toBe(
        "webhook secret issued; it is not shown here. The user views it by rotating credentials in Settings → Loops.",
      );
      const journal = await db
        .select({ payload: events.payload })
        .from(events)
        .where(eq(events.taskId, m.managerTaskId));
      expect(JSON.stringify(journal)).not.toMatch(/revealOnce|"secret"/u);

      const hookId = createdId(webhookText);
      const got = payloadText(await callTool(m.rawToken, "get_loop", { loop_id: hookId }));
      const definition = got.slice(got.indexOf("definition:\n") + "definition:\n".length);
      const updated = await callTool(m.rawToken, "update_loop", {
        loop_id: hookId,
        definition,
      });
      expect(payloadText(updated)).toMatch(new RegExp(`^published ${hookId} revision 2`, "u"));
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses unknown names, invalid definitions, ambiguous runAs handles and non-admins", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldLoops(db);
      const refusal = async (definition: string) => {
        const body = await callTool(m.rawToken, "create_loop", { definition });
        expect(isErrorResponse(body)).toBe(true);
        return errorMessage(body);
      };
      expect(await refusal(JSON.stringify(scheduleDefinition({ workflow: "nope" })))).toContain(
        'workflow "nope"',
      );
      expect(await refusal(JSON.stringify(scheduleDefinition({ runtime: "nope" })))).toContain(
        'runtime "nope"',
      );
      expect(await refusal(JSON.stringify(scheduleDefinition({ label: "nope" })))).toContain(
        'label "nope"',
      );
      expect(await refusal("{not json")).toMatch(/^definition: invalid JSON: /u);
      expect(await refusal(JSON.stringify({ ...scheduleDefinition(), name: 7 }))).toMatch(
        /^name: /mu,
      );
      const emptyConfig = await refusal(
        JSON.stringify(
          scheduleDefinition({
            trigger: { provider: "schedule", eventTypes: ["tick"], authorityConfig: {} },
          }),
        ),
      );
      expect(emptyConfig).toContain("cron");
      expect(emptyConfig).toContain("timezone");

      const twinId = ulid();
      await db
        .insert(users)
        .values({ id: twinId, name: "testuser", email: `twin-${twinId}@test.local` });
      await db.insert(members).values({
        id: ulid(),
        organizationId: m.accountId,
        userId: twinId,
        role: "member",
        createdAt: new Date(),
      });
      expect(
        await refusal(JSON.stringify(scheduleDefinition({ runAs: "user_testuser" }))),
      ).toContain('ambiguous user handle: 2 members of this account are named "testuser"');

      await db
        .update(members)
        .set({ role: "member" })
        .where(and(eq(members.userId, m.userId), eq(members.organizationId, m.accountId)));
      await refusal(JSON.stringify(scheduleDefinition()));
      expect(
        await db.select().from(projectLoops).where(eq(projectLoops.projectId, m.projectId)),
      ).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("shows invalid, follow-up and seeded states on get_loop", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldLoops(db);
      const loopId = createdId(
        payloadText(
          await callTool(m.rawToken, "create_loop", {
            definition: JSON.stringify(scheduleDefinition()),
          }),
        ),
      );
      await db
        .update(workflows)
        .set({ deletedAt: new Date() })
        .where(eq(workflows.id, m.workflowId));
      const invalid = payloadText(await callTool(m.rawToken, "get_loop", { loop_id: loopId }));
      expect(invalid.split("\n")[1]).toMatch(/^invalid: \S/u);
      expect(payloadText(await callTool(m.rawToken, "list_loops"))).toMatch(/\tinvalid: \S/u);

      const [head] = await db.select().from(projectLoops).where(eq(projectLoops.id, loopId));
      if (!head?.currentRevisionId) throw new Error("missing revision");
      await db
        .update(projectLoops)
        .set({ action: "follow_up", deletable: false })
        .where(eq(projectLoops.id, loopId));
      await db
        .update(projectLoopRevisions)
        .set({
          action: "follow_up",
          config: {
            action: "follow_up",
            ownerResolver: "fixture",
            messages: { tick: "Message" },
            channelReplies: "Message",
            attachAsChannel: false,
            afterClose: { mode: "stop", ttlDays: 0 },
            trigger: {
              provider: "schedule",
              eventTypes: ["tick"],
              connectionKey: "test",
              filter: {},
              conditions: [],
              payloadSchemas: { tick: { type: "object" } },
            },
          },
        })
        .where(eq(projectLoopRevisions.id, head.currentRevisionId));
      const followUp = payloadText(await callTool(m.rawToken, "get_loop", { loop_id: loopId }));
      expect(followUp).toContain("\nfollows up: owner resolver fixture, run as user_testuser\n");
      expect(followUp).toContain(
        "\ndeletable: no, seeded by the schedule integration; it can be disabled but not deleted\n",
      );
      expect(payloadText(await callTool(m.rawToken, "list_loops"))).toContain(
        "\tfollows up\tschedule tick\t",
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("resolves runtime names without choosing ambiguous hosts and accepts initiator routing without a fixed runtime", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldLoops(db);
      const initiated: Record<string, string | null | object> = scheduleDefinition({
        runtimeRouting: "initiator",
      });
      const contradictory = JSON.stringify(initiated);
      const rejected = await callTool(m.rawToken, "create_loop", { definition: contradictory });
      expect(isErrorResponse(rejected)).toBe(true);
      expect(errorMessage(rejected)).toContain("Omit runtime when using initiator routing");
      delete initiated.runtime;
      const created = await callTool(m.rawToken, "create_loop", {
        definition: JSON.stringify(initiated),
      });
      expect(isErrorResponse(created)).toBe(false);
      const refusedUpdate = await callTool(m.rawToken, "update_loop", {
        loop_id: createdId(payloadText(created)),
        definition: contradictory,
      });
      expect(isErrorResponse(refusedUpdate)).toBe(true);
      expect(errorMessage(refusedUpdate)).toContain("Omit runtime when using initiator routing");
      const fixed: Record<string, string | null | object> = scheduleDefinition();
      delete fixed.runtime;
      expect(
        errorMessage(
          await callTool(m.rawToken, "create_loop", { definition: JSON.stringify(fixed) }),
        ),
      ).toContain("Choose a runtime");
      await createTestRuntime(db, {
        accountId: m.accountId,
        name: "build-box",
      });
      expect(
        errorMessage(
          await callTool(m.rawToken, "create_loop", {
            definition: JSON.stringify(scheduleDefinition()),
          }),
        ),
      ).toContain('runtime name "build-box" is ambiguous');
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("lists loop options as text with pasteable values", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldLoops(db);
      const text = payloadText(await callTool(m.rawToken, "list_loop_options"));
      const sections = text.split("\n").filter((line) => !line.startsWith(" "));
      expect(sections).toEqual([
        "triggers (trigger.provider, trigger.eventTypes):",
        ...(text.includes("\ntrigger.filter fields:\n") ? ["trigger.filter fields:"] : []),
        "trigger.authorityConfig fields:",
        "connections (trigger.authorityConfig):",
        "channel destinations (config.channels):",
        "runtimes (runtime):",
        "labels (label):",
        "members (runAs):",
        "Resolved destination fields (task.…): follow_up conditions and config.messages, config.channelReplies, create config.followups.repeats.message and replies.message only. Not available for create conditions, new-task setup, or dedupe/identity templates.",
      ]);
      expect(text).toContain("\n  schedule\ttick\n");
      expect(text).toContain(
        "\n  schedule (schedule tick):\n    cron\tstring, required\n    timezone\tstring, required\n    overlapPolicy\tparallel | skip | follow_up, default skip\n",
      );
      expect(text).toContain(
        "\n  slack_installation\tnone connected (ask the user to connect slack)\n",
      );
      expect(text).toContain("\n  build-box\tdisconnected\n");
      expect(text).toContain("\nlabels (label):\n  bug\n");
      expect(text).toContain("\nmembers (runAs):\n  user_testuser (default runAs)");
      expect(text).toContain("  task.id\tnumber:");
      for (const key of [
        "ref",
        "title",
        "kind",
        "source",
        "branch",
        "baseBranch",
        "user",
        "workflow",
      ])
        expect(text).toContain(`  task.${key}\tstring:`);
      expect(text).not.toContain("  task.number\t");
      expect(text).not.toContain("  task.user.email\t");
      expect(text).not.toContain("  task.workflow.name\t");
      expect(text).not.toContain('"$schema"');
      expect(text).not.toContain('"properties"');

      const { integration } = await seedSlackIntegration(db, m, {
        binding: { runtimeId: m.runtimeId },
      });
      await db.insert(accountIntegrationEntities).values({
        id: ulid(),
        accountIntegrationId: integration.id,
        kind: "channel",
        externalId: "C123",
        name: "eng",
      });
      const slack = payloadText(
        await callTool(m.rawToken, "list_loop_options", { provider: "slack" }),
      );
      const channelLine = slack
        .split("\n")
        .find((line) => line.startsWith("  slack channel #eng\t"));
      const channel = JSON.parse(channelLine?.split("\t")[1] ?? "") as WireRow;
      const coordinates = { installationId: integration.id, channel: "C123" };
      expect(channel).toEqual({
        provider: "slack",
        kind: "channel",
        destination: coordinates,
        result: false,
        triggerOrigin: false,
      });
      const created = await callTool(m.rawToken, "create_loop", {
        definition: JSON.stringify(
          scheduleDefinition({ config: { title: "Channel report", channels: [channel] } }),
        ),
      });
      expect(payloadText(created)).toMatch(/^created .* revision 1, disabled/u);

      const machine = JSON.parse(
        payloadText(await callTool(m.rawToken, "list_loop_options", {}, "mem")),
      ) as { destinations: { label: string; entry: WireRow }[] };
      expect(machine.destinations).toContainEqual({
        label: "slack channel #eng",
        entry: { provider: "slack", kind: "channel", destination: coordinates },
      });

      const example = slack.split("\n").find((line) => / example event: /u.test(line));
      expect(example).toBeDefined();
      expect(() => {
        JSON.parse(example?.split(" example event: ")[1] ?? "");
      }).not.toThrow();
      expect(slack).toMatch(/\n {2}event\.\S+\t/u);
      expect(
        isErrorResponse(await callTool(m.rawToken, "list_loop_options", { provider: "nope" })),
      ).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("writes the definition file for a runtime manager and accepts it back", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldLoops(db);
      const token = await runtimeManagerToken(db, m);
      const loopId = createdId(
        payloadText(
          await callTool(token, "create_loop", {
            definition: JSON.stringify(scheduleDefinition()),
          }),
        ),
      );
      const got = await callTool(token, "get_loop", { loop_id: loopId });
      expect(isErrorResponse(got)).toBe(false);
      if (!got.result) throw new Error("missing get_loop result");
      const rendered = renderMaterialization(materializationOf(got.result));
      const [project] = await db.select().from(projects).where(eq(projects.id, m.projectId));
      const relativePath = `${String(project?.slug)}/loop/${loopId}.json`;
      expect(rendered.files.map((file) => file.relativePath)).toEqual([relativePath]);
      expect(rendered.text).toContain(
        `\ndefinition_path: /repos/agents/${String(m.managerAgentId)}/${relativePath}`,
      );
      expect(rendered.text).not.toContain("definition:\n");
      const updated = await callTool(token, "update_loop", {
        loop_id: loopId,
        definition: rendered.files[0]?.content ?? "",
      });
      expect(payloadText(updated)).toBe(`published ${loopId} revision 2, disabled`);
      const both = await callTool(token, "update_loop", {
        loop_id: loopId,
        definition: "{}",
        definition_path: "/tmp/x.json",
      });
      expect(isErrorResponse(both)).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("advertises the loop tools to the manager with example outputs", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldLoops(db);
      const res = await handleMcpRequest(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            Authorization: `Bearer ${m.rawToken}`,
            "mcp-protocol-version": "2024-11-05",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        }),
      );
      const body = (await res.json()) as {
        result?: { tools: { name: string; description?: string }[] };
      };
      const tools = new Map((body.result?.tools ?? []).map((tool) => [tool.name, tool]));
      // Historical names are private decoder input, never public tool aliases.
      for (const legacy of [
        "list_template_options",
        "list_templates",
        "get_template",
        "create_template",
        "update_template",
      ]) {
        expect(tools.has(legacy)).toBe(false);
        expect(errorMessage(await callTool(m.rawToken, legacy, {}))).toContain("not found");
      }
      expect(tools.get("get_project")?.description).toBe(
        "Project and repository summary (no secrets)",
      );
      expect(tools.get("create_document")?.description).toContain("project Library");
      expect(tools.get("update_document")?.description).toContain("exact current revision ref");
      expect(tools.get("diff_document")?.description).toContain("inline for client MCP");
      expect(tools.get("update_loop")?.description).toContain(
        "Action, provider and authority kind cannot change.",
      );
      expect(tools.get("update_loop")?.description).toContain("expected_revision");
      const optionsDescription = tools.get("list_loop_options")?.description;
      expect(optionsDescription).toContain(
        "copy the actual entry from the channel destinations listing",
      );
      const exampleLine = optionsDescription
        ?.split("\n")
        .find((line) => line.startsWith("  slack channel #eng\t"));
      const example = JSON.parse(exampleLine?.split("\t")[1] ?? "") as WireRow;
      expect(example).toMatchObject({
        provider: "slack",
        kind: "channel",
        result: false,
        triggerOrigin: false,
      });
      expect(slackCoordinatesSchema.safeParse(example.destination).success).toBe(true);

      const rejected = await callTool(m.rawToken, "get_loop", { template_id: "legacy-id" });
      expect(isErrorResponse(rejected)).toBe(true);
      expect(errorMessage(rejected)).toContain("Unrecognized key");

      for (const name of [
        "list_loop_options",
        "list_loops",
        "get_loop",
        "create_loop",
        "update_loop",
      ])
        expect(tools.get(name)?.description).toContain("\n\nExample output:\n");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

async function listToolNames(token: string, client?: "workers" | "todos"): Promise<Set<string>> {
  const res = await handleMcpRequest(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
        "mcp-protocol-version": "2024-11-05",
        ...(client ? { "x-unc-client": client } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    }),
  );
  const body = (await res.json()) as {
    result?: { tools: { name: string; inputSchema: { properties?: Record<string, object> } }[] };
  };
  return new Set((body.result?.tools ?? []).map((tool) => tool.name));
}

const PROJECT_CONFIG_TOOLS = [
  "list_prompt_rules",
  "create_prompt_rule",
  "update_prompt_rule",
  "delete_prompt_rule",
  "reorder_prompt_rules",
  "list_task_labels",
  "create_task_label",
  "update_task_label",
  "delete_task_label",
  "create_document_kind",
  "update_document_kind",
  "delete_document_kind",
] as const;

const REMOVED_QUEUE_TOOLS = [
  "list_queues",
  "create_queue",
  "update_queue",
  "start_queue",
  "stop_queue",
  "set_queue_paused",
  "clear_queue_halt",
  "delete_queue",
  "enqueue_task",
  "dequeue_task",
] as const;

const MODEL_TOOLS = [
  "get_model_policy",
  "update_model_policy",
  "create_model_compaction",
  "update_model_compaction",
  "delete_model_compaction",
] as const;

describe("manager MCP — project settings", () => {
  it("registers the settings tools for the manager only", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldManager(db);
      const managerTools = await listToolNames(m.rawToken);
      expect(await listToolNames(m.rawToken, "workers")).toEqual(managerTools);
      expect(await listToolNames(m.rawToken, "todos")).toEqual(managerTools);
      for (const name of [
        "list_agents",
        "get_agent",
        "add_worker",
        "stop_agent",
        "assign",
        "fork_agent",
        "ask_agent",
        "list_todos",
        "get_todo",
        "create_todo",
        "complete_todo",
        "answer_question",
        "raise_blocker",
        "resolve_blocker",
        "finish_assignment",
      ]) {
        expect(managerTools.has(name), name).toBe(false);
      }
      for (const name of [...PROJECT_CONFIG_TOOLS, ...MODEL_TOOLS]) {
        expect(managerTools.has(name)).toBe(true);
      }

      const s = await scaffoldTask(db, { withWorker: false, taskNumber: 700, taskSlug: "t-700" });
      const coordinatorToken = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          task: formatTaskSessionClaimForTest(700),
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      const coordinatorTools = await listToolNames(coordinatorToken);
      for (const name of REMOVED_QUEUE_TOOLS) {
        expect(managerTools.has(name)).toBe(false);
        expect(coordinatorTools.has(name)).toBe(false);
      }
      await updateTaskPolicy(db, s.taskId, { kind: "goal" });
      const goalieTools = await listToolNames(coordinatorToken);
      expect(goalieTools.has("create_child")).toBe(true);
      for (const name of REMOVED_QUEUE_TOOLS) expect(goalieTools.has(name)).toBe(false);
      expect(coordinatorTools.size).toBeGreaterThan(0);
      for (const name of [...PROJECT_CONFIG_TOOLS, ...MODEL_TOOLS]) {
        expect(coordinatorTools.has(name)).toBe(false);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("registers no spawn tools on a Manager task, and keeps them for the same coordinator on a regular task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, taskNumber: 701, taskSlug: "t-701" });
      const coordinatorToken = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          task: formatTaskSessionClaimForTest(701),
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      const spawnTools = ["add_worker", "fork_agent"];
      const { seedManagerWorkflow, setProjectManagerRole } =
        await import("@/server/engine/manager-workflow");
      const workflowId = await db.transaction(async (tx) => {
        await setProjectManagerRole(tx, s.projectId, s.coordinatorRoleId);
        return seedManagerWorkflow(tx, s.projectId);
      });
      const regular = await listToolNames(coordinatorToken, "workers");
      for (const name of spawnTools) expect(regular.has(name)).toBe(true);
      await updateTaskPolicy(db, s.taskId, { kind: "manager", workflowId });
      const manager = await listToolNames(coordinatorToken, "workers");
      expect(manager.has("assign")).toBe(false);
      expect((await listToolNames(coordinatorToken, "todos")).has("assign")).toBe(true);
      for (const name of spawnTools) expect(manager.has(name)).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("prompt rules: create, list as labelled blocks, update, toggle, reorder, delete", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldManager(db);
      expect(payloadText(await callTool(m.rawToken, "list_prompt_rules"))).toBe("none");

      const first = payloadText(
        await callTool(m.rawToken, "create_prompt_rule", {
          name: "No manual migrations",
          content: "Never write drizzle snapshots yourself, use `pnpm db:generate`.",
          audiences: ["coordinator", "worker"],
        }),
      );
      const firstId = /^created rule 1\. No manual migrations\nid: (\S+)$/u.exec(first)?.[1];
      expect(firstId).toBeDefined();
      const second = payloadText(
        await callTool(m.rawToken, "create_prompt_rule", {
          name: "No narration",
          content: "Fence ``` inside",
          model_match: "opus, sonnet",
        }),
      );
      const secondId = /^created rule 2\. No narration\nid: (\S+)$/u.exec(second)?.[1];
      if (!firstId || !secondId) throw new Error(`unexpected create output: ${first} / ${second}`);

      expect(payloadText(await callTool(m.rawToken, "list_prompt_rules"))).toBe(
        [
          "## 1. No manual migrations",
          `id: ${firstId}`,
          "status: enabled",
          "applies to: coordinator, worker",
          "models: all",
          "```markdown",
          "Never write drizzle snapshots yourself, use `pnpm db:generate`.",
          "```",
          "",
          "## 2. No narration",
          `id: ${secondId}`,
          "status: enabled",
          "applies to: all agents",
          "models: opus, sonnet",
          "````markdown",
          "Fence ``` inside",
          "````",
        ].join("\n"),
      );

      const machineList = JSON.parse(
        payloadText(await callTool(m.rawToken, "list_prompt_rules", {}, "mem")),
      ) as { rules: { id: string; audiences: string[] | null }[] };
      const allAudiences = machineList.rules.find((rule) => rule.id === secondId)?.audiences;
      expect(allAudiences).toBeNull();

      expect(
        payloadText(
          await callTool(m.rawToken, "update_prompt_rule", {
            id: secondId,
            enabled: false,
            audiences: ["manager"],
            name: "Quiet",
          }),
        ),
      ).toBe("ok");
      const [updated] = await db.select().from(agentRules).where(eq(agentRules.id, secondId));
      expect(updated).toMatchObject({ enabled: false, audienceMask: 1, name: "Quiet" });

      expect(
        payloadText(
          await callTool(m.rawToken, "update_prompt_rule", {
            id: firstId,
            audiences: allAudiences ?? null,
          }),
        ),
      ).toBe("ok");
      expect(payloadText(await callTool(m.rawToken, "list_prompt_rules"))).toContain(
        `id: ${firstId}\nstatus: enabled\napplies to: all agents`,
      );
      expect(
        payloadText(
          await callTool(m.rawToken, "update_prompt_rule", { id: secondId, enabled: false }),
        ),
      ).toBe("ok");

      const partial = await callTool(m.rawToken, "reorder_prompt_rules", {
        ordered_ids: [secondId],
      });
      expect(payloadText(partial)).toBe("error: Order must contain every prompt rule");
      expect(
        payloadText(
          await callTool(m.rawToken, "reorder_prompt_rules", { ordered_ids: [secondId, firstId] }),
        ),
      ).toBe("ok");
      expect(payloadText(await callTool(m.rawToken, "list_prompt_rules"))).toMatch(
        /^## 1\. Quiet\n.*\nstatus: disabled\napplies to: manager\n/u,
      );

      expect(payloadText(await callTool(m.rawToken, "delete_prompt_rule", { id: firstId }))).toBe(
        "ok",
      );
      expect(payloadText(await callTool(m.rawToken, "delete_prompt_rule", { id: firstId }))).toBe(
        "error: Prompt rule not found",
      );
      const deletions = await db
        .select({ payload: events.payload })
        .from(events)
        .where(
          and(
            eq(events.taskId, m.managerTaskId),
            sql`${events.payload}->>'tool' = 'delete_prompt_rule'`,
          ),
        );
      expect(deletions.map(({ payload }) => payload)).toMatchObject([
        { rowTarget: { name: "No manual migrations" } },
      ]);
      expect(payloadText(await callTool(m.rawToken, "update_prompt_rule", { id: secondId }))).toBe(
        "error: no fields to update",
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("prompt rules: a runtime manager's schema takes content_path and refuses it unexpanded", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldManager(db);
      const token = await runtimeManagerToken(db, m);
      const refused = await callTool(token, "create_prompt_rule", {
        name: "From file",
        content_path: "/tmp/rule.md",
      });
      expect(payloadText(refused)).toBe(
        "error: content_path must be expanded by the runtime before this tool is called",
      );
      const pat = await callTool(m.rawToken, "create_prompt_rule", {
        name: "From file",
        content_path: "/tmp/rule.md",
      });
      expect(isErrorResponse(pat)).toBe(true);
      expect(payloadText(pat)).toContain("content_path");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("task labels: create, duplicate refusal, list, rename, delete unlabels tasks", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldManager(db);
      expect(payloadText(await callTool(m.rawToken, "list_task_labels"))).toBe("none");
      expect(
        payloadText(
          await callTool(m.rawToken, "create_task_label", {
            name: "bugs",
            description: "Defects reported by users",
          }),
        ),
      ).toBe("bugs");
      expect(
        payloadText(
          await callTool(m.rawToken, "create_task_label", { name: "bugs", description: "Again" }),
        ),
      ).toBe('error: A label named "bugs" already exists in this project.');
      await callTool(m.rawToken, "create_task_label", {
        name: "infra",
        description: "CI, deploy and runtime plumbing",
      });
      expect(payloadText(await callTool(m.rawToken, "list_task_labels"))).toBe(
        "bugs\tDefects reported by users\ninfra\tCI, deploy and runtime plumbing",
      );

      expect(
        payloadText(
          await callTool(m.rawToken, "update_task_label", { name: "bugs", new_name: "defects" }),
        ),
      ).toBe("ok");
      const [label] = await db.select().from(taskLabels).where(eq(taskLabels.name, "defects"));
      expect(label?.description).toBe("Defects reported by users");
      if (!label) throw new Error("label missing");

      const taskId = ulid();
      await createTaskWithLifecycle(db, {
        task: withTaskExecutionPolicy({
          id: taskId,
          projectId: m.projectId,
          number: 910,
          slug: "labelled",
          title: "Labelled",
          content: "C",
          createdBy: m.userId,
          labelId: label.id,
        }),
        commandId: `test:label-delete:${taskId}`,
        ingress: "browser",
        receipt: { scope: "project", scopeId: m.projectId },
      });

      expect(
        payloadText(await callTool(m.rawToken, "delete_task_label", { name: "defects" })),
      ).toBe("ok\nunlabeled 1 task");
      const [task] = await db
        .select({ labelId: tasks.labelId })
        .from(tasks)
        .where(eq(tasks.id, taskId));
      expect(task?.labelId).toBeNull();
      expect(payloadText(await callTool(m.rawToken, "delete_task_label", { name: "infra" }))).toBe(
        "ok",
      );
      expect(payloadText(await callTool(m.rawToken, "delete_task_label", { name: "infra" }))).toBe(
        'error: Label "infra" not found',
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("document kinds: create, reserved create/delete refusal, reserved description edit, in-use delete refusal", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldManager(db);
      await db
        .insert(documentKinds)
        .values(
          RESERVED_DOCUMENT_KINDS.map((kind) => ({ id: ulid(), projectId: m.projectId, ...kind })),
        );

      expect(
        payloadText(
          await callTool(m.rawToken, "create_document_kind", {
            name: "spec",
            description: "Specifications",
          }),
        ),
      ).toBe("spec");
      expect(
        payloadText(
          await callTool(m.rawToken, "create_document_kind", { name: "canvas", description: "x" }),
        ),
      ).toBe("error: 'canvas' is a reserved kind, created automatically with every project.");
      expect(
        payloadText(
          await callTool(m.rawToken, "update_document_kind", {
            name: "canvas",
            description: "Slack scratch space",
          }),
        ),
      ).toBe("ok");
      const [canvas] = await db
        .select()
        .from(documentKinds)
        .where(and(eq(documentKinds.projectId, m.projectId), eq(documentKinds.name, "canvas")));
      expect(canvas?.description).toBe("Slack scratch space");
      expect(
        payloadText(await callTool(m.rawToken, "delete_document_kind", { name: "general" })),
      ).toBe("error: 'general' is a reserved kind and cannot be deleted.");

      await insertDocumentFixtures(db, {
        id: ulid(),
        projectId: m.projectId,
        seq: 1,
        placement: "library",
        title: "Spec",
        body: "",
        kind: "spec",
      });
      expect(
        payloadText(await callTool(m.rawToken, "delete_document_kind", { name: "spec" })),
      ).toBe(
        "error: Cannot delete kind — documents still reference it. Reassign those documents first.",
      );
      await db.delete(documents).where(eq(documents.projectId, m.projectId));
      expect(
        payloadText(await callTool(m.rawToken, "delete_document_kind", { name: "spec" })),
      ).toBe("ok");
      expect(payloadText(await callTool(m.rawToken, "list_document_kinds"))).not.toMatch(
        /^spec\t/mu,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("manager MCP — model policy", () => {
  it("get, update session policy, compaction override CRUD", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldManager(db);
      const [before] = await db
        .select({ autoResumeOnQuota: projects.autoResumeOnQuota })
        .from(projects)
        .where(eq(projects.id, m.projectId));
      const autoResume = before?.autoResumeOnQuota === true;
      expect(payloadText(await callTool(m.rawToken, "get_model_policy"))).toBe(
        [
          `auto-resume after quota reset: ${autoResume ? "on" : "off"}`,
          "validator context limit: 2 todos",
          "compaction overrides: none (every model uses 300000 tokens, 3 compactions)",
        ].join("\n"),
      );

      expect(payloadText(await callTool(m.rawToken, "update_model_policy"))).toBe(
        "error: no fields to update",
      );
      const tooBig = payloadText(
        await callTool(m.rawToken, "update_model_policy", { validator_context_limit: 51 }),
      );
      expect(tooBig).toMatch(/^error: invalid arguments for update_model_policy\n/u);
      expect(tooBig).toContain("validator_context_limit");
      expect(
        payloadText(
          await callTool(m.rawToken, "update_model_policy", {
            auto_resume_on_quota: !autoResume,
            validator_context_limit: 5,
          }),
        ),
      ).toBe("ok");
      const [after] = await db
        .select({
          autoResumeOnQuota: projects.autoResumeOnQuota,
          validatorMaxTodos: projects.validatorMaxTodos,
        })
        .from(projects)
        .where(eq(projects.id, m.projectId));
      expect(after).toEqual({ autoResumeOnQuota: !autoResume, validatorMaxTodos: 5 });

      expect(
        payloadText(
          await callTool(m.rawToken, "create_model_compaction", {
            model_match: "opus, sonnet",
            auto_compact_tokens: 600_000,
            max_compactions: 5,
          }),
        ),
      ).toBe("created compaction override opus, sonnet");
      expect(
        payloadText(
          await callTool(m.rawToken, "create_model_compaction", {
            model_match: "opus, sonnet",
            auto_compact_tokens: 600_000,
          }),
        ),
      ).toBe('error: Model "opus, sonnet" is already configured in this project');
      expect(
        payloadText(
          await callTool(m.rawToken, "create_model_compaction", {
            model_match: "",
            auto_compact_tokens: 400_123,
          }),
        ),
      ).toBe('created compaction override ""');
      expect(
        payloadText(
          await callTool(m.rawToken, "update_model_compaction", {
            model_match: "opus, sonnet",
            enabled: false,
          }),
        ),
      ).toBe("ok");
      expect(payloadText(await callTool(m.rawToken, "get_model_policy"))).toBe(
        [
          `auto-resume after quota reset: ${autoResume ? "off" : "on"}`,
          "validator context limit: 5 todos",
          "compaction overrides (default 300000 tokens, 3 compactions):",
          '""\t400123 tokens\t3 compactions\tenabled',
          "opus, sonnet\t600000 tokens\t5 compactions\tdisabled",
        ].join("\n"),
      );

      expect(
        payloadText(
          await callTool(m.rawToken, "update_model_compaction", {
            model_match: "opus, sonnet",
            new_model_match: "opus",
            auto_compact_tokens: 700_000,
          }),
        ),
      ).toBe("ok");
      const [renamed] = await db
        .select()
        .from(projectModels)
        .where(and(eq(projectModels.projectId, m.projectId), eq(projectModels.modelMatch, "opus")));
      expect(renamed).toMatchObject({
        autoCompactTokens: 700_000,
        maxCompactions: 5,
        enabled: false,
      });
      expect(
        payloadText(await callTool(m.rawToken, "update_model_compaction", { model_match: "opus" })),
      ).toBe("error: no fields to update");
      expect(
        payloadText(await callTool(m.rawToken, "delete_model_compaction", { model_match: "opus" })),
      ).toBe("ok");
      expect(
        payloadText(await callTool(m.rawToken, "delete_model_compaction", { model_match: "opus" })),
      ).toBe("error: Model not found");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("protected Manager workflow MCP", () => {
  it("refuses manager CRUD and create_task while keeping PAT singleton provisioning", async () => {
    const { seedManagerWorkflow } = await import("@/server/engine/manager-workflow");
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldManager(db);
      await db.transaction((tx) => seedManagerWorkflow(tx, m.projectId));
      for (const [tool, args] of [
        ["update_workflow", { name: "Manager", coordinator_role: "Anything" }],
        ["update_workflow", { name: "Manager", is_goal_workflow: true }],
        ["delete_workflow", { name: "Manager" }],
        [
          "create_task",
          { slug: "blocked", title: "blocked", content: "blocked", workflow: "Manager" },
        ],
      ] as const) {
        const response = await callTool(m.rawToken, tool, args);
        expect(isErrorResponse(response)).toBe(true);
        expect(errorMessage(response)).toContain("Manager workflow is protected");
      }
      expect(payloadText(await callTool(m.rawToken, "list_workflows"))).not.toContain("Manager");
      const s = await scaffoldTask(db, { taskNumber: 700 });
      await db.transaction((tx) => seedManagerWorkflow(tx, s.projectId));
      const token = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          task: formatTaskSessionClaimForTest(700),
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      const refused = await callTool(token, "create_task", {
        slug: "blocked",
        title: "blocked",
        content: "blocked",
        workflow: "Manager",
      });
      expect(isErrorResponse(refused)).toBe(true);
      expect(errorMessage(refused)).toContain("Manager workflow is protected");
      expect((await ensureManagerTask(db, { projectId: m.projectId, userId: m.userId })).id).toBe(
        m.managerTaskId,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("composed manager coordinator authority", () => {
  it("never lists private manager targets or PAT hosts through composed filters and pagination", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      process.env.MCP_SESSION_JWT_SECRET = "test-secret-that-is-long-enough";
      const s = await scaffoldTask(db, { withWorker: false });
      await db
        .update(projects)
        .set({ managerRoleId: s.coordinatorRoleId })
        .where(eq(projects.id, s.projectId));
      expect(
        isTaskVisibleToUser({ kind: "manager", workflowId: null, createdBy: s.userId }, s.userId),
      ).toBe(false);
      const otherUser = ulid();
      await db
        .insert(users)
        .values({ id: otherUser, name: "Other owner", email: `${otherUser}@test.local` });
      await db.insert(members).values({
        id: ulid(),
        organizationId: s.accountId,
        userId: otherUser,
        role: "member",
        createdAt: new Date(),
      });
      const managerWorkflow = ulid();
      await db.insert(workflows).values({
        id: managerWorkflow,
        projectId: s.projectId,
        name: "Private Manager",
        coordinatorRoleId: s.coordinatorRoleId,
        isManagerWorkflow: true,
      });
      await updateTaskPolicy(db, s.taskId, { kind: "manager", workflowId: managerWorkflow });
      const hidden: string[] = [];
      for (const [index, owner] of [s.userId, otherUser].entries()) {
        for (const related of [false, true]) {
          const id = ulid();
          const number = 1000 + index * 2 + Number(related);
          await createTaskWithLifecycle(db, {
            task: withTaskExecutionPolicy({
              id,
              projectId: s.projectId,
              number,
              slug: `private-${number}`,
              title: `PRIVATE SUBJECT ${number}`,
              content: "PRIVATE CONTENT",
              createdBy: owner,
              kind: "manager",
              workflowId: managerWorkflow,
              relatedTaskId: related ? s.taskId : null,
            }),
            commandId: `privacy:${id}`,
            ingress: "browser",
            receipt: { scope: "project", scopeId: s.projectId },
          });
          hidden.push(`unc://${s.projectSlug}/task/${number}`);
        }
        const host = await ensureManagerTask(db, { userId: owner, projectId: s.projectId });
        hidden.push(`unc://${s.projectSlug}/task/${host.number}`);
      }
      const token = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          role: "coordinator",
          projectId: s.projectId,
          task: formatTaskSessionClaimForTest(s.taskNumber),
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      expect((await listToolNames(token)).has("create_role")).toBe(true);
      for (const related of [undefined, null, `unc://${s.projectSlug}/task/${s.taskNumber}`]) {
        for (let offset = 0; offset < 8; offset++) {
          const response = await callTool(token, "list_tasks", {
            ...(related === undefined ? {} : { related_task_id: related }),
            limit: 1,
            offset,
          });
          expect(response.result?.isError, payloadText(response)).not.toBe(true);
          const output = payloadText(response);
          expect(output).not.toContain("PRIVATE");
          for (const ref of hidden) expect(output).not.toContain(ref);
        }
      }
      for (const ref of hidden) {
        const response = await callTool(token, "list_tasks", { related_task_id: ref });
        expect(response.result?.isError).toBe(true);
        expect(payloadText(response)).toMatch(/related task not found/i);
      }
      // Shared ordinary coordinators cannot reveal another task even with the same creator.
      await updateTaskPolicy(db, s.taskId, { kind: "regular", workflowId: s.workflowId });
      const visible = payloadText(await callTool(token, "list_tasks", { limit: 100 }));
      expect(visible).not.toContain("PRIVATE");
      for (const ref of hidden) expect(visible).not.toContain(ref);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("denies manager tools to a Manager-role coordinator of a regular task, then composes both families on the Manager task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      process.env.MCP_SESSION_JWT_SECRET = "test-secret-that-is-long-enough";
      const s = await scaffoldTask(db, { withWorker: true, taskStatus: "planning" });
      await db
        .update(projects)
        .set({ managerRoleId: s.coordinatorRoleId })
        .where(eq(projects.id, s.projectId));
      await db
        .update(tasks)
        .set({ brief: "Please investigate", title: "", content: "" })
        .where(eq(tasks.id, s.taskId));
      const token = (wireName: string, role: "coordinator" | "worker") =>
        signMcpJwt(
          {
            sub: wireName,
            role,
            projectId: s.projectId,
            task: formatTaskSessionClaimForTest(s.taskNumber),
            executionGeneration: 0,
          },
          getMcpJwtSecret(),
        );
      const coordToken = await token(s.coordinator.wireName, "coordinator");
      // Holding the Manager role on a regular task grants no manager tools.
      const names = await listToolNames(coordToken);
      expect(names.has("assign")).toBe(false);
      expect((await listToolNames(coordToken, "todos")).has("assign")).toBe(true);
      for (const name of ["submit_plan", "submit_result", "ask_user", "fill_task_details"])
        expect(names.has(name), name).toBe(true);
      for (const name of ["create_role", "list_loops"]) expect(names.has(name), name).toBe(false);
      const fill = await callTool(coordToken, "fill_task_details", {
        title: "Investigate",
        content: "Investigate the issue",
      });
      expect(fill.result?.isError, payloadText(fill)).not.toBe(true);

      await db.update(tasks).set({ requirePlanApproval: false }).where(eq(tasks.id, s.taskId));
      await db
        .update(taskStates)
        .set({ phase: "execute", planGate: "none" })
        .where(eq(taskStates.taskId, s.taskId));
      const [wf] = await db.select().from(workflows).where(eq(workflows.id, s.workflowId));
      if (!wf) throw new Error("missing workflow");
      const create = async (slug: string, extra: ToolArgs = {}) => {
        const response = await callTool(
          coordToken,
          "create_task",
          {
            slug,
            title: slug,
            content: "Do the scoped work",
            ...extra,
          },
          undefined,
          crypto.randomUUID(),
        );
        expect(response.result?.isError, payloadText(response)).not.toBe(true);
        const [task] = await db
          .select()
          .from(tasks)
          .where(and(eq(tasks.projectId, s.projectId), eq(tasks.slug, slug)));
        expect(task).toBeDefined();
        if (!task) throw new Error("created task missing");
        return task;
      };
      const goalId = ulid();
      await createTaskWithLifecycle(db, {
        task: withTaskExecutionPolicy({
          id: goalId,
          projectId: s.projectId,
          number: 900,
          slug: "owning-goal",
          title: "Goal",
          content: "Goal",
          createdBy: s.userId,
          kind: "goal",
          workflowId: s.workflowId,
        }),
        commandId: "test:composition:goal",
        ingress: "browser",
        receipt: { scope: "project", scopeId: s.projectId },
      });
      await db
        .update(tasks)
        .set({ goalTaskId: goalId, parentTaskId: goalId })
        .where(eq(tasks.id, s.taskId));
      const notice = vi.spyOn(goalBridge, "notifyOwnerOfDescendantTask");
      const artifactCount = async () =>
        (await db.select().from(artifacts).where(eq(artifacts.taskId, s.taskId))).length;
      const baseline = await artifactCount();
      expect((await create("related-default")).relatedTaskId).toBe(s.taskId);
      expect((await create("related-explicit", { workflow: wf.name })).relatedTaskId).toBe(
        s.taskId,
      );
      const collabId = ulid();
      const goalWorkflowId = ulid();
      await db.insert(workflows).values([
        {
          id: collabId,
          projectId: s.projectId,
          name: "Collab",
          coordinatorRoleId: s.coordinatorRoleId,
          isCollabWorkflow: true,
        },
        {
          id: goalWorkflowId,
          projectId: s.projectId,
          name: "Goal",
          coordinatorRoleId: s.coordinatorRoleId,
          isGoalWorkflow: true,
        },
      ]);
      const relatedChat = await create("related-chat", { workflow: "Collab" });
      expect(relatedChat.relatedTaskId).toBe(s.taskId);
      expect(relatedChat.kind).toBe("collab");
      expect(relatedChat.requirePlanApproval).toBe(false);
      expect(relatedChat.executionPolicy.startMode).toBe("direct");
      expect(await artifactCount()).toBe(baseline + 3);
      expect(notice).toHaveBeenCalledTimes(3);
      expect(notice).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({
          ownerTaskId: goalId,
          creatorTaskId: s.taskId,
          newTaskId: relatedChat.id,
        }),
      );
      // The workflow-backed Manager task composes both families.
      await db.insert(workflows).values({
        id: ulid(),
        projectId: s.projectId,
        name: "Protected Manager",
        coordinatorRoleId: s.coordinatorRoleId,
        isManagerWorkflow: true,
      });
      const [managerWorkflow] = await db
        .select()
        .from(workflows)
        .where(and(eq(workflows.projectId, s.projectId), eq(workflows.isManagerWorkflow, true)));
      if (!managerWorkflow) throw new Error("missing manager workflow");
      await db
        .update(tasks)
        .set({ kind: "manager", workflowId: managerWorkflow.id })
        .where(eq(tasks.id, s.taskId));
      // Structural coordinator authority is independent of the manager role.
      await db
        .update(projects)
        .set({ managerRoleId: s.workerRoleId })
        .where(eq(projects.id, s.projectId));
      const managerNames = await listToolNames(coordToken);
      expect(managerNames.has("restore_task")).toBe(false);
      expect((await listToolNames(coordToken, "todos")).has("assign")).toBe(true);
      expect(managerNames.has("create_todo")).toBe(false);
      expect((await listToolNames(coordToken, "todos")).has("create_todo")).toBe(true);
      for (const name of ["submit_result", "create_role", "ask_user"])
        expect(managerNames.has(name), name).toBe(true);
      for (const name of ["list_loops", "save_memory", "fill_task_details"])
        expect(managerNames.has(name), name).toBe(true);
      const explicitFill = await callTool(coordToken, "fill_task_details", {
        task_id: `unc://${s.projectSlug}/task/${s.taskNumber}`,
        title: "Investigate again",
        content: "Investigate the issue",
      });
      expect(explicitFill.result?.isError, payloadText(explicitFill)).not.toBe(true);
      const goalTask = await create("top-goal", { workflow: "Goal" });
      expect(goalTask.kind).toBe("goal");
      expect(goalTask.relatedTaskId).toBeNull();
      for (const approval of [true, false]) {
        const task = await create(`approval-${approval}`, {
          workflow: wf.name,
          require_plan_approval: approval,
        });
        expect(task.relatedTaskId).toBeNull();
        expect(task.requirePlanApproval).toBe(approval);
      }
      const topChat = await create("top-chat", { workflow: "Collab", require_plan_approval: true });
      expect(topChat.relatedTaskId).toBeNull();
      // An explicit opt-in gives the collab a plan stage.
      expect(topChat.requirePlanApproval).toBe(true);
      expect(topChat.executionPolicy).toMatchObject({ startMode: "plan", planApproval: true });
      expect(await artifactCount()).toBe(baseline + 3);
      expect(notice).toHaveBeenCalledTimes(3);
      notice.mockRestore();
      const legacy = await callTool(coordToken, "create_task", {
        slug: "refused-legacy",
        title: "Refused",
        content: "No writes",
        workflow: wf.name,
        creation_scope: "related",
      });
      expect(legacy.result?.isError).toBe(true);
      expect(payloadText(legacy)).toContain("creation_scope");
      expect(await db.select().from(tasks).where(eq(tasks.slug, "refused-legacy"))).toHaveLength(0);

      for (const task of [relatedChat, goalTask]) {
        const clear = await callTool(coordToken, "update_task", {
          task_id: `unc://${s.projectSlug}/task/${task.number}`,
          content: "",
        });
        expect(clear.result?.isError, payloadText(clear)).not.toBe(true);
        const [updated] = await db
          .select({ content: tasks.content })
          .from(tasks)
          .where(eq(tasks.id, task.id));
        expect(updated?.content).toBe("");
      }

      const omitted = await callTool(coordToken, "create_task", {
        slug: "omitted",
        title: "Omitted",
        content: "No writes",
      });
      expect(omitted.result?.isError).toBe(true);
      const protectedChoice = await callTool(coordToken, "create_task", {
        slug: "protected-choice",
        title: "Protected",
        content: "No writes",
        workflow: managerWorkflow.name,
      });
      expect(protectedChoice.result?.isError).toBe(true);
      expect((await create("manager-related", { workflow: wf.name })).relatedTaskId).toBe(s.taskId);

      if (!s.worker) throw new Error("missing worker");
      const workerToken = await token(s.worker.wireName, "worker");
      for (const validator of [false, true]) {
        await db.update(roles).set({ isValidator: validator }).where(eq(roles.id, s.workerRoleId));
        const workerNames = await listToolNames(workerToken);
        for (const name of [
          "create_role",
          "save_memory",
          "repair_memory_conflict",
          "create_memory_kind",
        ])
          expect(workerNames.has(name), name).toBe(false);
        const denied = await callTool(
          workerToken,
          "save_memory",
          { kind: "unc", description: "unauthorized", content: "No" },
          "mem",
        );
        expect(denied.result?.isError ?? Boolean(denied.error)).toBe(true);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps PAT manager authority after the project manager role is repaired", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldManager(db);
      const replacement = ulid();
      await db.insert(roles).values({
        id: replacement,
        projectId: m.projectId,
        name: "replacement-manager",
        description: "Manager",
        systemPrompt: "Manage",
        agent: { type: "claude", model: "sonnet" },
      });
      await db
        .update(projects)
        .set({ managerRoleId: replacement })
        .where(eq(projects.id, m.projectId));
      const names = await listToolNames(m.rawToken);
      for (const name of ["create_role", "create_task", "save_memory", "repair_memory_conflict"])
        expect(names.has(name), name).toBe(true);
      expect(
        isErrorResponse(
          await callTool(m.rawToken, "create_role", {
            name: "pat-authorized",
            description: "Authorized",
            system_prompt: "Work",
            agent_type: "claude",
            agent_model: "sonnet",
          }),
        ),
      ).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
