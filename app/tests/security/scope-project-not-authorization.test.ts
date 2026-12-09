import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * roles.scopeProjectId is configuration/projection, never task-write authority.
 * This exact inventory forces every reader/writer to be security-reviewed.
 *
 * Note what the readers split into. `roles.scopeProjectId` proper is read by
 * the AUTHORING surfaces plus the place that derives a target at an agent's
 * birth (`agent-execution-repo.ts`). Everything else reads the derived,
 * already-validated `session.scopeProjectId` /
 * `agentScopeProjectId(executionRepo)` — the agent's immutable snapshot, not
 * the role's current column. That split is the point: a role edit must not
 * reach a live agent.
 */
const SRC_DIR = path.resolve(__dirname, "../../src");
const ALLOWED = new Set([
  "server/db/schema.ts",
  "server/engine/agent-execution-repo.ts",
  // The single snapshot-only derivation every consumer below goes through.
  "server/engine/agent-scope.ts",
  // Prepared worker birth snapshots validate linked read-only scope, not task writes.
  "server/engine/plan.ts",
  // Null-scope fast path builds a host snapshot; non-null scopes use the canonical resolver.
  "server/task-state/seams/first-start.ts",
  // Picks an agent's MCP server set by its derived scope. Read-only.
  "server/engine/mcp-servers.ts",
  "server/engine/memory/read-scope.ts",
  "server/engine/role-scope.ts",
  // Uses the same effective project for Slack tool discovery.
  "server/mcp/register-tools.ts",
  "server/mcp/session.ts",
  // `get_project` reports the repo of the checkout the agent stands in.
  "server/mcp/tools/coordinator.ts",
  "server/mcp/tools/manager.ts",
  "server/mcp/tools/memory.ts",
  // Rechecks the effective project's Slack access on every invocation.
  "server/trpc/routers/role.ts",
  "components/project-settings-workflows.tsx",
]);

async function walk(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const out: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(full)));
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

describe("scopeProjectId is never write authorization", () => {
  it("has an exact reviewed reader/writer inventory and only the role authoring surfaces write it", async () => {
    const referencing: string[] = [];
    for (const file of await walk(SRC_DIR)) {
      const contents = await fs.readFile(file, "utf8");
      if (contents.includes("scopeProjectId") || contents.includes("scope_project_id")) {
        referencing.push(path.relative(SRC_DIR, file));
      }
    }
    expect(new Set(referencing)).toEqual(ALLOWED);

    const authoringSurfaces = new Set([
      "server/mcp/tools/manager.ts",
      "server/trpc/routers/role.ts",
      "components/project-settings-workflows.tsx",
    ]);
    expect(new Set(referencing.filter((relative) => authoringSurfaces.has(relative)))).toEqual(
      authoringSurfaces,
    );

    // Line-exact on purpose: every occurrence below was read and judged a READ
    // projection, so any edit that moves one has to be re-read before the pin is
    // updated. Two of them are bare conditions rather than whole assignments
    // because the formatter puts `const projectLines =` and `projectSlug:` on
    // the line above — a re-wrap, verified against the pre-format source, not a
    // change in what the guard tests.
    const memoryTool = await fs.readFile(path.join(SRC_DIR, "server/mcp/tools/memory.ts"), "utf8");
    expect(
      memoryTool
        .split("\n")
        .filter((line) => line.includes("scopeProjectId"))
        .map((line) => line.trim()),
    ).toEqual([
      // Staged save responses qualify the host ref for a projected session.
      // This only shapes the reply; write routing remains host-scoped.
      "...(session.scopeProjectId != null",
      "projectedProjectId: session.scopeProjectId,",
      "projectedProjectId: session.scopeProjectId,",
      "const qualifyRefs = session.scopeProjectId != null || input.project != null;",
      "if (session.scopeProjectId != null && input.project == null) {",
      // The condition alone: the formatter keeps `const projectLines =` on its
      // own line. Still a read, which is the whole point of the inventory.
      "session.scopeProjectId != null || input.project != null",
      "...(session.scopeProjectId != null",
      "const qualifyKinds = session.scopeProjectId != null || input.project != null;",
      "projectedProjectId: session.scopeProjectId,",
      "projectedProjectId: session.scopeProjectId,",
      "if (session.scopeProjectId != null && input.memoryId != null && input.project == null) {",
      // Likewise, wrapped away from its `projectSlug:` key.
      "session.scopeProjectId != null || input.project != null",
    ]);
  });
});
