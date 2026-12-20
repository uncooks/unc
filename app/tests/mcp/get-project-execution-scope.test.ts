import { attachFixtureRepository } from "../helpers/fixtures";
import { observeTestDatabase } from "../helpers/db";
import { pinConvertedTask } from "../helpers/converted-task";
import { readCoordinationText } from "../helpers/mcp-text";
import { seedProjectGitToken } from "../helpers/secrets";
import { formatTaskSessionClaimForTest } from "../helpers/session-claims";
/**
 * `get_project` must answer about the checkout the agent is STANDING IN.
 *
 * An advisory agent scoped to a linked project works in a read-only checkout of
 * that project's repo. Reporting the superproject's `repo_url` and
 * `default_branch` answers the only question this tool is ever asked with the
 * wrong repository. Identity (`id`, `slug`) stays on the host, because every
 * other tool the agent calls — tasks, todos, memory writes — is host-owned.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { agents, projectLinks, projects } from "@/server/db/schema";
import { getMcpJwtSecret, signMcpJwt } from "@/server/mcp/auth";
import { handleMcpRequest } from "@/server/mcp/handler";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";

beforeEach(() => {
  process.env.VITEST = "true";
});

interface ProjectPayload {
  id: string;
  slug: string;
  repo_url: string | null;
  default_branch: string | null;
  git_provider: string | null;
  execution_project?: string;
  read_only?: boolean;
}

async function getProject(token: string): Promise<ProjectPayload> {
  const res = await handleMcpRequest(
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
        id: 1,
        method: "tools/call",
        params: { name: "get_project", arguments: {} },
      }),
    }),
  );
  const body = (await res.json()) as {
    result?: { content: { text: string }[] };
    error?: { message: string };
  };
  const text = body.result?.content[0]?.text;
  if (!text) throw new Error(`no content in get_project response: ${JSON.stringify(body)}`);
  const parsed = readCoordinationText(text);
  return {
    slug: parsed.project,
    repo_url: parsed.repo,
    default_branch: parsed["default branch"],
    git_provider: parsed.provider,
    ...(parsed["execution project"]
      ? { execution_project: parsed["execution project"], read_only: parsed["read only"] === "yes" }
      : {}),
  } as ProjectPayload;
}

async function coordinatorToken(s: Awaited<ReturnType<typeof scaffoldTask>>): Promise<string> {
  return signMcpJwt(
    {
      sub: s.coordinator.wireName,
      task: formatTaskSessionClaimForTest(s.taskNumber),
      projectId: s.projectId,
      role: "coordinator",
      executionGeneration: 0,
    },
    getMcpJwtSecret(),
  );
}

/** Make the coordinator advisory to a freshly linked project. */
async function scopeCoordinatorTo(
  db: TestDb,
  s: Awaited<ReturnType<typeof scaffoldTask>>,
  slug: string,
): Promise<{ projectId: string; slug: string }> {
  const projectId = ulid();
  await db.insert(projects).values({
    id: projectId,
    accountId: s.accountId,
    slug,
  });
  await attachFixtureRepository(
    db,
    { accountId: s.accountId, projectId: projectId },
    {
      repoUrl: "https://gitlab.example.test/example/backend",
      defaultBranch: "trunk",
      forgeRepoId: "123",
    },
  );
  await seedProjectGitToken(db, { accountId: s.accountId, projectId: projectId, plaintext: "t" });
  await db.insert(projectLinks).values({
    id: ulid(),
    accountId: s.accountId,
    sourceProjectId: s.projectId,
    targetProjectId: projectId,
  });
  await db
    .update(agents)
    .set({
      executionRepo: {
        kind: "git",
        projectId,
        repoUrl: "https://gitlab.example.test/example/backend",
        defaultBranch: "trunk",
        gitProvider: "gitlab",
        readOnly: true,
      },
      executionProjectId: projectId,
    })
    .where(eq(agents.id, s.coordinator.id));
  return { projectId, slug };
}

describe("get_project", () => {
  it("reports the advisory project's repo while keeping host identity", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "idle" });
      const backend = await scopeCoordinatorTo(db, s, `be-${ulid().slice(0, 8)}`);

      const payload = await getProject(await coordinatorToken(s));

      expect(payload.repo_url).toBe("https://gitlab.example.test/example/backend");
      expect(payload.default_branch).toBe("trunk");
      expect(payload.git_provider).toBe("gitlab");
      expect(payload.execution_project).toBe(backend.slug);
      expect(payload.read_only).toBe(true);
      // Identity is the HOST's — the project every other tool acts on.
      expect(payload.id).toBeUndefined();
      expect(payload.slug).toBe(s.projectSlug);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("reports the host pin instead of the new default without reading project Git fields", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldTask(db, { withWorker: false, coordinatorState: "idle" });
      const { a } = await pinConvertedTask(db, f);
      const { queries } = observeTestDatabase(pglite);
      expect(await getProject(await coordinatorToken(f))).toMatchObject({
        repo_url: a.repoUrl,
        default_branch: "main",
        git_provider: "github",
      });
      expect(queries.length).toBeGreaterThan(0);
      for (const q of queries)
        expect(q.sql).not.toMatch(
          /"projects"\."(?:repo_url|default_branch|git_provider|forge_repo_id|git_token_\w+|webhook_\w+)"/,
        );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("reports the host project for an unscoped agent", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "idle" });

      const payload = await getProject(await coordinatorToken(s));

      expect(payload).toEqual({
        slug: s.projectSlug,
        repo_url: "https://github.com/o/r",
        default_branch: "main",
        git_provider: "github",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  /**
   * `get_project` deliberately does NOT resolve through
   * `executionProjectForAgent`: that throws on a row carrying the
   * `execution_repo_invalidated` fence, and backfills a DB row for a legacy
   * null snapshot. A read-only tool must do neither. Reading the already-derived
   * `session.scopeProjectId` makes the property hold by construction — this
   * pins it so a refactor back to a resolver fails loudly.
   */
  it("still answers for a fenced agent, and writes nothing", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "idle" });
      const backend = await scopeCoordinatorTo(db, s, `be-${ulid().slice(0, 8)}`);
      await db
        .update(agents)
        .set({ errorType: "execution_repo_invalidated" })
        .where(eq(agents.id, s.coordinator.id));

      const before = (await db.select().from(agents).where(eq(agents.id, s.coordinator.id)))[0];

      // The fence is a SESSION-level refusal (`invalid_scope_project`), not a
      // tool-level throw — the agent never reaches its tools at all.
      const res = await handleMcpRequest(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            Authorization: `Bearer ${await coordinatorToken(s)}`,
            "mcp-protocol-version": "2024-11-05",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "get_project", arguments: {} },
          }),
        }),
      );
      expect(res.status).toBe(403);

      // The row is untouched either way — no backfill, no generation bump.
      const after = (await db.select().from(agents).where(eq(agents.id, s.coordinator.id)))[0];
      expect(after).toEqual(before);
      expect(after?.executionProjectId).toBe(backend.projectId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  /** The other half: a legacy row with no snapshot answers on the host and is not rewritten. */
  it("answers on the host for a legacy null snapshot without backfilling the row", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "idle" });
      await db
        .update(agents)
        .set({ executionRepo: null, executionProjectId: null })
        .where(eq(agents.id, s.coordinator.id));

      const payload = await getProject(await coordinatorToken(s));
      expect(payload.repo_url).toBe("https://github.com/o/r");
      expect(payload.execution_project).toBeUndefined();

      const after = (await db.select().from(agents).where(eq(agents.id, s.coordinator.id)))[0];
      expect(after?.executionRepo).toBeNull();
      expect(after?.executionProjectId).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
