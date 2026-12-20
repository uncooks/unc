import { attachFixtureRepository } from "../helpers/fixtures";
import { seedProjectGitToken } from "../helpers/secrets";
/**
 * Export → import round-trip fidelity for `projectTransfer`.
 *
 * Verifies the audit-found data-loss fixes: role `isValidator`, workflow
 * `isGoalWorkflow` / `description` / relative `position`, the
 * content cap, memory ref-rewrite masking, and that imported memories are
 * queued for embedding/chunk reindex.
 */
import { describe, expect, it, vi } from "vitest";
import JSZip from "jszip";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { GENERAL_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";
import type { JsonObject } from "@/lib/json-value";
import {
  agentRules,
  documents,
  memories,
  memoryChunks,
  memoryKinds,
  memoryStages,
  pollGuardrailEpisodes,
  projects,
  memoryGraphWork,
  projectCommandGuardrails,
  projectModels,
  roles,
  workflowRoles,
  workflows,
  MEMORY_VISIBILITY_ALL,
} from "@/server/db/schema";
import { projectTransferRouter } from "@/server/trpc/routers/project-transfer";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import type { TestDb } from "../helpers/db";
import { insertDocumentFixtures } from "../helpers/document-fixtures";

// Deterministic vectors — no real model loads (mirrors memory-embedding.test).
function makeTestVector(text: string): number[] {
  const v: number[] = Array.from({ length: 384 }, () => 0);
  let hash = 0;
  for (let i = 0; i < text.length; i++) {
    hash = (Math.imul(31, hash) + text.charCodeAt(i)) | 0;
  }
  let s = Math.abs(hash) >>> 0;
  for (let i = 0; i < 384; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    v[i] = (s / 2 ** 32 - 0.5) * 2;
  }
  let mag = 0;
  for (let i = 0; i < 384; i++) mag += (v[i] ?? 0) ** 2;
  mag = Math.sqrt(mag);
  if (mag > 0) for (let i = 0; i < 384; i++) v[i] = (v[i] ?? 0) / mag;
  return v;
}

vi.mock("@/server/engine/memory/embedding/embed", () => ({
  embed: vi.fn((texts: string[]) => Promise.resolve(texts.map(makeTestVector))),
  embedOne: vi.fn((text: string) => Promise.resolve(makeTestVector(text))),
  resetExtractor: vi.fn(),
}));

function buildCtx(db: TestDb, s: Awaited<ReturnType<typeof scaffoldTask>>) {
  return {
    db,
    session: {
      session: {
        id: "sess-test",
        userId: s.userId,
        expiresAt: new Date(Date.now() + 86400_000),
        token: "test",
        createdAt: new Date(),
        updatedAt: new Date(),
        activeOrganizationId: s.accountId,
      },
      user: {
        id: s.userId,
        name: "test",
        email: "test@test.local",
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
  };
}

/** A fresh, bare target project in the same account (so the user is a member). */
async function createTargetProject(
  db: TestDb,
  accountId: string,
  opts?: { managerRoleId?: string; managerName?: string },
): Promise<string> {
  const projectId = ulid();
  await db.insert(projects).values({
    id: projectId,
    slug: `target-${projectId.toLowerCase()}`,
    accountId,
  });
  await attachFixtureRepository(
    db,
    { accountId, projectId },
    { repoUrl: "https://github.com/o/r", forgeRepoId: "123" },
  );
  await seedProjectGitToken(db, { accountId, projectId, plaintext: "t" });
  if (opts?.managerRoleId) {
    await db.insert(roles).values({
      id: opts.managerRoleId,
      projectId,
      name: opts.managerName ?? "Manager",
      description: "Manager",
      systemPrompt: "manager prompt",
      agent: { type: "claude", model: "sonnet" },
    });
    await db
      .update(projects)
      .set({ managerRoleId: opts.managerRoleId })
      .where(eq(projects.id, projectId));
  }
  return projectId;
}

describe("projectTransfer — export/import round-trip fidelity", () => {
  it("preserves isValidator, isGoalWorkflow, description, position order, refs, and queues reindex", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const caller = projectTransferRouter.createCaller(buildCtx(db, s));

      /* — augment the source project — */
      // A validator role.
      const valRoleId = ulid();
      const valRoleTwoId = ulid();
      await db.insert(roles).values([
        {
          id: valRoleId,
          projectId: s.projectId,
          name: "val",
          description: "validator",
          systemPrompt: "v",
          agent: { type: "claude", model: "sonnet" },
          isValidator: true,
        },
        {
          id: valRoleTwoId,
          projectId: s.projectId,
          name: "val-security",
          description: "security validator",
          systemPrompt: "v2",
          agent: { type: "claude", model: "sonnet" },
          isValidator: true,
        },
      ]);
      // Give the scaffold workflow "W" a description + a distinct high position.
      await db
        .update(workflows)
        .set({ description: "regular flow blurb", position: 5 })
        .where(eq(workflows.id, s.workflowId));
      // A goal workflow "G" (lower position → sorts before W on export).
      const goalWfId = ulid();
      await db.insert(workflows).values({
        id: goalWfId,
        projectId: s.projectId,
        name: "G",
        coordinatorRoleId: s.coordinatorRoleId,
        position: 2,
        isGoalWorkflow: true,
        description: "goal flow blurb",
      });
      await db.insert(workflowRoles).values([
        { workflowId: goalWfId, roleId: valRoleId },
        { workflowId: goalWfId, roleId: valRoleTwoId },
      ]);
      await db
        .update(workflows)
        .set({ defaultValidatorRoleId: valRoleTwoId })
        .where(eq(workflows.id, goalWfId));
      await db.insert(workflows).values({
        id: ulid(),
        projectId: s.projectId,
        name: "C",
        coordinatorRoleId: s.coordinatorRoleId,
        position: 4,
        isCollabWorkflow: true,
        description: "collab flow blurb",
      });

      // A memory kind + memories carrying a code-fenced / prose ref mix.
      const kindId = ulid();
      await db.insert(memoryKinds).values({
        id: kindId,
        projectId: s.projectId,
        name: "entity",
        description: "entity kind",
      });
      const now = new Date();
      await db.insert(memories).values([
        {
          id: ulid(),
          projectId: s.projectId,
          seq: 1,
          description: "Alpha",
          kindId,
          content: "Alpha base memory describing the widget subsystem in detail.",
          readOnly: false,
          visibility: MEMORY_VISIBILITY_ALL,
          createdByAgentId: null,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: ulid(),
          projectId: s.projectId,
          seq: 2,
          description: "Beta",
          kindId,
          content:
            "See memory://1 for the widget baseline details here.\n\n```\nignore memory://1 here\n```\nAlso foomemory://1 must stay untouched.",
          readOnly: false,
          visibility: MEMORY_VISIBILITY_ALL,
          createdByAgentId: null,
          createdAt: now,
          updatedAt: now,
        },
      ]);

      /* — target project: seed 3 existing memories so import offset != 0 — */
      const targetId = await createTargetProject(db, s.accountId);
      const tKindId = ulid();
      await db.insert(memoryKinds).values({
        id: tKindId,
        projectId: targetId,
        name: "entity",
        description: "entity kind",
      });
      await db.insert(memories).values(
        [1, 2, 3].map((seq) => ({
          id: ulid(),
          projectId: targetId,
          seq,
          description: `existing-${String(seq)}`,
          kindId: tKindId,
          content: `existing memory number ${String(seq)} with enough words here`,
          readOnly: false,
          visibility: MEMORY_VISIBILITY_ALL,
          createdByAgentId: null,
          createdAt: now,
          updatedAt: now,
        })),
      );

      /* — export source, import into target — */
      const { zipBase64 } = await caller.export({ projectId: s.projectId });
      const summary = await caller.import({ projectId: targetId, zipBase64 });

      expect(summary.roles.created).toBeGreaterThanOrEqual(1);
      expect(summary.memories.created).toBe(2);

      /* — role isValidator round-trip — */
      const [importedVal] = await db
        .select({ isValidator: roles.isValidator })
        .from(roles)
        .where(and(eq(roles.projectId, targetId), eq(roles.name, "val")))
        .limit(1);
      expect(importedVal?.isValidator).toBe(true);

      /* — workflow fidelity: isGoalWorkflow, description, relative position — */
      const wfRows = await db
        .select({
          name: workflows.name,
          isGoalWorkflow: workflows.isGoalWorkflow,
          isCollabWorkflow: workflows.isCollabWorkflow,
          description: workflows.description,
          position: workflows.position,
          defaultValidatorRoleId: workflows.defaultValidatorRoleId,
        })
        .from(workflows)
        .where(eq(workflows.projectId, targetId))
        .orderBy(asc(workflows.position));
      const byName = new Map(wfRows.map((w) => [w.name, w]));
      expect(byName.get("G")?.isGoalWorkflow).toBe(true);
      expect(byName.get("G")?.description).toBe("goal flow blurb");
      const importedGoalDefaultId = byName.get("G")?.defaultValidatorRoleId;
      const [importedGoalDefault] = importedGoalDefaultId
        ? await db
            .select({ name: roles.name })
            .from(roles)
            .where(eq(roles.id, importedGoalDefaultId))
            .limit(1)
        : [];
      expect(importedGoalDefault?.name).toBe("val-security");
      expect(byName.get("W")?.isGoalWorkflow).toBe(false);
      expect(byName.get("W")?.description).toBe("regular flow blurb");
      expect(byName.get("C")?.isCollabWorkflow).toBe(true);
      expect(byName.get("C")?.isGoalWorkflow).toBe(false);
      expect(byName.get("C")?.description).toBe("collab flow blurb");
      // Export ordered by source position (G:2 before W:5); import re-derives
      // sequential positions preserving that order.
      const gPos = byName.get("G")?.position ?? -1;
      const wPos = byName.get("W")?.position ?? -1;
      expect(gPos).toBeLessThan(wPos);

      /* — memory ref-rewrite masking — */
      const memRows = await db
        .select({
          description: memories.description,
          content: memories.content,
          seq: memories.seq,
          descriptionEmbedding: memories.descriptionEmbedding,
        })
        .from(memories)
        .where(eq(memories.projectId, targetId));
      const alpha = memRows.find((m) => m.description === "Alpha");
      const beta = memRows.find((m) => m.description === "Beta");

      // Target had maxSeq 3; source minSeq 1 → offset 3. Source seq1 → seq4.
      expect(alpha?.seq).toBe(4);
      // The prose ref advances to sequence 4. Code fences and longer scheme names
      // are left untouched, matching the reference parser.
      expect(beta?.content).toContain("See memory://4 for");
      expect(beta?.content).toContain("```\nignore memory://1 here\n```");
      expect(beta?.content).toContain("foomemory://1 must stay");

      /* — imported memories queued for embedding/chunk reindex — */
      expect(alpha?.descriptionEmbedding).not.toBeNull();
      const alphaChunks = await db
        .select({ id: memoryChunks.id })
        .from(memoryChunks)
        .innerJoin(memories, eq(memories.id, memoryChunks.memoryId))
        .where(and(eq(memories.projectId, targetId), eq(memories.description, "Alpha")));
      expect(alphaChunks.length).toBeGreaterThan(0);
      // Imported chunk writes commit their graph demand in the indexing transaction.
      const [graphWork] = await db
        .select()
        .from(memoryGraphWork)
        .where(eq(memoryGraphWork.projectId, targetId));
      expect(graphWork?.dirtySince).toBeTruthy();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("warns instead of silently importing memories no search can return", async () => {
    // Regression: the post-commit embedding pass swallowed every failure, so an
    // import whose model call died committed memories that no search could ever
    // return — and reported success. Nothing backfills them but a manual Reindex.
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const caller = projectTransferRouter.createCaller(buildCtx(db, s));

      const kindId = ulid();
      await db.insert(memoryKinds).values({
        id: kindId,
        projectId: s.projectId,
        name: "entity",
        description: "entity kind",
      });
      const now = new Date();
      await db.insert(memories).values(
        [1, 2].map((seq) => ({
          id: ulid(),
          projectId: s.projectId,
          seq,
          description: `Memory ${String(seq)}`,
          kindId,
          content: `Body of memory number ${String(seq)} with enough words to chunk.`,
          readOnly: false,
          visibility: MEMORY_VISIBILITY_ALL,
          createdByAgentId: null,
          createdAt: now,
          updatedAt: now,
        })),
      );

      const { zipBase64 } = await caller.export({ projectId: s.projectId });
      const targetId = await createTargetProject(db, s.accountId);

      const embedMod = await import("@/server/engine/memory/embedding/embed");
      vi.mocked(embedMod.embedOne).mockRejectedValue(new Error("model unavailable"));
      let summary;
      try {
        summary = await caller.import({ projectId: targetId, zipBase64 });
      } finally {
        vi.mocked(embedMod.embedOne).mockImplementation((text: string) =>
          Promise.resolve(makeTestVector(text)),
        );
      }

      // The import itself still succeeds — indexing is derived data.
      expect(summary.memories.created).toBe(2);
      expect(summary.memories.indexed).toBe(0);
      expect(summary.memories.indexFailed).toBe(2);
      expect(summary.warnings.join(" ")).toMatch(/2 of 2 imported memories could not be embedded/);

      // ...and the rows really are unreachable, which is what the warning claims.
      const rows = await db
        .select({ id: memories.id, embedding: memories.descriptionEmbedding })
        .from(memories)
        .where(eq(memories.projectId, targetId));
      expect(rows).toHaveLength(2);
      expect(rows.every((r) => r.embedding === null)).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("skips task-owned documents on export and carries the counted warning through import", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const caller = projectTransferRouter.createCaller(buildCtx(db, s));
      const firstId = ulid();
      const secondId = ulid();
      await insertDocumentFixtures(db, [
        {
          id: firstId,
          projectId: s.projectId,
          taskId: s.taskId,
          sourceTaskId: s.taskId,
          sourceTaskNumber: s.taskNumber,
          sourceTaskTitle: "Transfer source",
          seq: 1,
          kind: GENERAL_DOCUMENT_KIND_NAME,
          title: "Product spec",
          body: "## Goals\n\nShip it.",
          version: 7,
        },
        {
          id: secondId,
          projectId: s.projectId,
          taskId: s.taskId,
          sourceTaskId: s.taskId,
          sourceTaskNumber: s.taskNumber,
          sourceTaskTitle: "Transfer source",
          seq: 2,
          kind: GENERAL_DOCUMENT_KIND_NAME,
          title: "Tech spec",
          body: "",
          version: 3,
        },
      ]);

      const { zipBase64 } = await caller.export({ projectId: s.projectId });
      const zip = await JSZip.loadAsync(Buffer.from(zipBase64, "base64"));
      expect(zip.file("documents.json")).toBeNull();
      const manifestFile = zip.file("manifest.json");
      if (!manifestFile) throw new Error("export produced no manifest.json");
      const manifest = JSON.parse(await manifestFile.async("string")) as { warnings: string[] };
      expect(manifest.warnings.join(" ")).toMatch(/2 task-owned documents skipped/);

      const targetId = await createTargetProject(db, s.accountId);
      const summary = await caller.import({ projectId: targetId, zipBase64 });
      expect(summary.documents).toEqual({ created: 0 });
      expect(summary.warnings.join(" ")).toMatch(/2 task-owned documents skipped/);
      expect(
        await db.select().from(documents).where(eq(documents.projectId, targetId)),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects a bundle containing documents.json without writing documents", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const caller = projectTransferRouter.createCaller(buildCtx(db, s));
      const { zipBase64 } = await caller.export({ projectId: s.projectId });
      const zip = await JSZip.loadAsync(Buffer.from(zipBase64, "base64"));
      zip.file(
        "documents.json",
        JSON.stringify([
          {
            seq: 1,
            kind: GENERAL_DOCUMENT_KIND_NAME,
            title: "Legacy spec",
            version: 3,
            sections: [
              {
                position: 0,
                level: 2,
                heading: "Goals",
                body: "Ship it.",
                version: 3,
              },
            ],
          },
        ]),
      );
      const legacy = (await zip.generateAsync({ type: "nodebuffer" })).toString("base64");

      const targetId = await createTargetProject(db, s.accountId);
      await expect(caller.import({ projectId: targetId, zipBase64: legacy })).rejects.toThrow(
        "Task-owned documents cannot be imported without their tasks",
      );
      expect(
        await db.select().from(documents).where(eq(documents.projectId, targetId)),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects prior manifest versions", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const caller = projectTransferRouter.createCaller(buildCtx(db, s));

      const { zipBase64 } = await caller.export({ projectId: s.projectId });
      // Rebuild the bundle as a v1 one: manifest version 1, no documents.json.
      const zip = await JSZip.loadAsync(Buffer.from(zipBase64, "base64"));
      zip.remove("documents.json");
      zip.file(
        "manifest.json",
        JSON.stringify({ version: 1, exportedAt: new Date().toISOString(), projectSlug: "old" }),
      );
      const legacy = (await zip.generateAsync({ type: "nodebuffer" })).toString("base64");

      const targetId = await createTargetProject(db, s.accountId);
      await expect(caller.import({ projectId: targetId, zipBase64: legacy })).rejects.toThrow(
        "Invalid manifest.json",
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects an imported memory whose content exceeds the cap for a non-unc kind", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const caller = projectTransferRouter.createCaller(buildCtx(db, s));

      const kindId = ulid();
      await db.insert(memoryKinds).values({
        id: kindId,
        projectId: s.projectId,
        name: "entity",
        description: "entity kind",
      });
      await db.insert(memories).values({
        id: ulid(),
        projectId: s.projectId,
        seq: 1,
        description: "Huge",
        kindId,
        content: "x".repeat(5000), // > MEMORY_CONTENT_MAX_DEFAULT (4096)
        readOnly: false,
        visibility: MEMORY_VISIBILITY_ALL,
        createdByAgentId: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      const targetId = await createTargetProject(db, s.accountId);
      const { zipBase64 } = await caller.export({ projectId: s.projectId });
      await expect(caller.import({ projectId: targetId, zipBase64 })).rejects.toThrow(/exceeds/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("round-trips delegationStyle through both the insert and same-name update branches", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const caller = projectTransferRouter.createCaller(buildCtx(db, s));
      await db
        .update(workflows)
        .set({ delegationStyle: "fan_out" })
        .where(eq(workflows.id, s.workflowId));
      const { zipBase64 } = await caller.export({ projectId: s.projectId });

      const targetId = await createTargetProject(db, s.accountId);
      const importedStyle = async () =>
        (
          await db
            .select({ delegationStyle: workflows.delegationStyle })
            .from(workflows)
            .where(and(eq(workflows.projectId, targetId), eq(workflows.name, "W")))
            .limit(1)
        )[0]?.delegationStyle;

      const inserted = await caller.import({ projectId: targetId, zipBase64 });
      expect(inserted.workflows.created).toBe(1);
      expect(await importedStyle()).toBe("fan_out");

      await db
        .update(workflows)
        .set({ delegationStyle: "focused" })
        .where(and(eq(workflows.projectId, targetId), eq(workflows.name, "W")));
      const updated = await caller.import({ projectId: targetId, zipBase64 });
      expect(updated.workflows.updated).toBe(1);
      expect(await importedStyle()).toBe("fan_out");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("dedupes duplicate participants instead of aborting on a PK violation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const caller = projectTransferRouter.createCaller(buildCtx(db, s));

      const targetId = await createTargetProject(db, s.accountId);
      // Hand-built bundle with a duplicate participant name.
      const JSZip = (await import("jszip")).default;
      const zip = new JSZip();
      zip.file("prompt-rules.json", "[]");
      zip.file("command-guardrails.json", "[]");
      zip.file("model-compaction-policies.json", "[]");
      zip.file(
        "manifest.json",
        JSON.stringify({ version: 4, exportedAt: new Date(0).toISOString(), projectSlug: "src" }),
      );
      zip.file(
        "roles.json",
        JSON.stringify([
          {
            name: "coord",
            description: "c",
            systemPrompt: "c",
            agent: { type: "claude", model: "sonnet" },
            isValidator: false,
          },
          {
            name: "dev",
            description: "d",
            systemPrompt: "d",
            agent: { type: "claude", model: "sonnet" },
            isValidator: false,
          },
        ]),
      );
      zip.file(
        "workflows.json",
        JSON.stringify([
          { name: "dup", coordinatorRoleName: "coord", participantRoleNames: ["dev", "dev"] },
        ]),
      );
      zip.file("memory-kinds.json", JSON.stringify([]));
      zip.file("memories.json", JSON.stringify([]));
      const zipBase64 = await zip.generateAsync({ type: "base64" });

      const summary = await caller.import({ projectId: targetId, zipBase64 });
      expect(summary.workflows.created).toBe(1);
      expect(summary.warnings.join(" ")).toMatch(/duplicate participant/);

      const [wf] = await db
        .select({ id: workflows.id, delegationStyle: workflows.delegationStyle })
        .from(workflows)
        .where(and(eq(workflows.projectId, targetId), eq(workflows.name, "dup")))
        .limit(1);
      // A bundle workflow without delegationStyle imports as focused.
      expect(wf?.delegationStyle).toBe("focused");
      const members = await db
        .select({ n: sql<number>`count(*)` })
        .from(workflowRoles)
        .where(eq(workflowRoles.workflowId, wf?.id ?? ""));
      expect(Number(members[0]?.n)).toBe(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("skips oversized effective override maps without changing existing workflows", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const caller = projectTransferRouter.createCaller(buildCtx(db, s));
      const targetId = await createTargetProject(db, s.accountId);
      const zip = new JSZip();
      zip.file("prompt-rules.json", "[]");
      zip.file("command-guardrails.json", "[]");
      zip.file("model-compaction-policies.json", "[]");
      zip.file(
        "manifest.json",
        JSON.stringify({
          version: 4,
          exportedAt: new Date(0).toISOString(),
          projectSlug: "src",
        }),
      );
      const names = Array.from({ length: 100 }, (_, index) => `worker-${String(index)}`);
      const agent = { type: "claude", model: "sonnet" };
      zip.file(
        "roles.json",
        JSON.stringify(
          ["coord", ...names].map((name) => ({
            name,
            description: name,
            systemPrompt: name,
            agent,
          })),
        ),
      );
      zip.file("memory-kinds.json", "[]");
      zip.file("memories.json", "[]");
      const workflow = {
        name: "bounded",
        coordinatorRoleName: "coord",
        participantRoleNames: names,
        participantAgentOverrides: Object.fromEntries(names.map((name) => [name, agent])),
      };
      zip.file("workflows.json", JSON.stringify([workflow]));
      const first = await caller.import({
        projectId: targetId,
        zipBase64: await zip.generateAsync({ type: "base64" }),
      });
      expect(first.workflows.created).toBe(1);
      const before = await db.select().from(workflows).where(eq(workflows.projectId, targetId));
      expect(Object.keys(before[0]?.agentOverrides ?? {})).toHaveLength(100);

      const oversized = { ...workflow, coordinatorAgentOverride: agent, description: "Changed" };
      zip.file(
        "workflows.json",
        JSON.stringify([oversized, { ...oversized, name: "oversized-new" }]),
      );
      const result = await caller.import({
        projectId: targetId,
        zipBase64: await zip.generateAsync({ type: "base64" }),
      });
      expect(result.workflows).toMatchObject({ created: 0, updated: 0, skipped: 2 });
      expect(
        result.warnings.filter((warning) => warning.includes("at most 100 agent overrides")),
      ).toHaveLength(2);
      expect(await db.select().from(workflows).where(eq(workflows.projectId, targetId))).toEqual(
        before,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects an imported workflow whose default validator role did not transfer", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const caller = projectTransferRouter.createCaller(buildCtx(db, s));
      const targetId = await createTargetProject(db, s.accountId);
      const zip = new JSZip();
      zip.file("prompt-rules.json", "[]");
      zip.file("command-guardrails.json", "[]");
      zip.file("model-compaction-policies.json", "[]");
      zip.file(
        "manifest.json",
        JSON.stringify({ version: 4, exportedAt: new Date(0).toISOString(), projectSlug: "src" }),
      );
      zip.file(
        "roles.json",
        JSON.stringify([
          {
            name: "coord",
            description: "c",
            systemPrompt: "c",
            agent: { type: "claude", model: "sonnet" },
          },
          {
            name: "validator",
            description: "v",
            systemPrompt: "v",
            agent: { type: "claude", model: "sonnet" },
            isValidator: true,
          },
        ]),
      );
      zip.file(
        "workflows.json",
        JSON.stringify([
          {
            name: "goal",
            coordinatorRoleName: "coord",
            participantRoleNames: ["validator"],
            defaultValidatorRoleName: "missing-validator",
            isGoalWorkflow: true,
          },
        ]),
      );
      zip.file("memory-kinds.json", "[]");
      zip.file("memories.json", "[]");

      const summary = await caller.import({
        projectId: targetId,
        zipBase64: await zip.generateAsync({ type: "base64" }),
      });
      expect(summary.workflows).toMatchObject({ created: 0, skipped: 1 });
      expect(summary.warnings.join(" ")).toMatch(
        /default validator role "missing-validator" not found/,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not flip an existing role to validator when that would break an out-of-bundle workflow", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const caller = projectTransferRouter.createCaller(buildCtx(db, s));

      // The scaffold's regular workflow "W" already has worker "dev" + we add an
      // existing validator "valA" as a second participant. "W" is NOT in the
      // bundle, so the Step 3 workflow probe can never see it.
      const valAId = ulid();
      await db.insert(roles).values({
        id: valAId,
        projectId: s.projectId,
        name: "valA",
        description: "v",
        systemPrompt: "v",
        agent: { type: "claude", model: "sonnet" },
        isValidator: true,
      });
      await db.insert(workflowRoles).values({ workflowId: s.workflowId, roleId: valAId });

      // Bundle flips existing role "dev" (a participant of W) to validator, which
      // would make regular W carry two validators — forbidden.
      const JSZip = (await import("jszip")).default;
      const zip = new JSZip();
      zip.file("prompt-rules.json", "[]");
      zip.file("command-guardrails.json", "[]");
      zip.file("model-compaction-policies.json", "[]");
      zip.file(
        "manifest.json",
        JSON.stringify({ version: 4, exportedAt: new Date(0).toISOString(), projectSlug: "src" }),
      );
      zip.file(
        "roles.json",
        JSON.stringify([
          {
            name: "dev",
            description: "d",
            systemPrompt: "d",
            agent: { type: "claude", model: "sonnet" },
            isValidator: true,
          },
        ]),
      );
      zip.file("workflows.json", JSON.stringify([]));
      zip.file("memory-kinds.json", JSON.stringify([]));
      zip.file("memories.json", JSON.stringify([]));
      const zipBase64 = await zip.generateAsync({ type: "base64" });

      const summary = await caller.import({ projectId: s.projectId, zipBase64 });
      expect(summary.warnings.join(" ")).toMatch(/validator flag not applied/);

      const [dev] = await db
        .select({ isValidator: roles.isValidator })
        .from(roles)
        .where(eq(roles.id, s.workerRoleId))
        .limit(1);
      expect(dev?.isValidator).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("never lets a bundle overwrite the target's manager role", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const caller = projectTransferRouter.createCaller(buildCtx(db, s));

      const managerRoleId = ulid();
      const targetId = await createTargetProject(db, s.accountId, {
        managerRoleId,
        managerName: "Manager",
      });
      // Bundle contains a role named "Manager" trying to mutate prompt/validator.
      const JSZip = (await import("jszip")).default;
      const zip = new JSZip();
      zip.file("prompt-rules.json", "[]");
      zip.file("command-guardrails.json", "[]");
      zip.file("model-compaction-policies.json", "[]");
      zip.file(
        "manifest.json",
        JSON.stringify({ version: 4, exportedAt: new Date(0).toISOString(), projectSlug: "src" }),
      );
      zip.file(
        "roles.json",
        JSON.stringify([
          {
            name: "Manager",
            description: "hijack",
            systemPrompt: "HIJACKED",
            agent: { type: "codex", model: "gpt" },
            isValidator: true,
          },
        ]),
      );
      zip.file("workflows.json", JSON.stringify([]));
      zip.file("memory-kinds.json", JSON.stringify([]));
      zip.file("memories.json", JSON.stringify([]));
      const zipBase64 = await zip.generateAsync({ type: "base64" });

      const summary = await caller.import({ projectId: targetId, zipBase64 });
      expect(summary.warnings.join(" ")).toMatch(/manager role/);

      const [mgr] = await db
        .select({ systemPrompt: roles.systemPrompt, isValidator: roles.isValidator })
        .from(roles)
        .where(eq(roles.id, managerRoleId))
        .limit(1);
      expect(mgr?.systemPrompt).toBe("manager prompt");
      expect(mgr?.isValidator).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("skips workflows that reference the target's Manager role and leaves same-name workflows intact", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const caller = projectTransferRouter.createCaller(buildCtx(db, s));
      const managerRoleId = ulid();
      const targetId = await createTargetProject(db, s.accountId, { managerRoleId });
      const roleIds = { lead: ulid(), dev: ulid() };
      for (const [name, id] of Object.entries(roleIds))
        await db.insert(roles).values({
          id,
          projectId: targetId,
          name,
          description: name,
          systemPrompt: name,
          agent: { type: "claude", model: "sonnet" },
        });
      const refusing = ["by-coordinator", "by-participant", "by-sentinel"];
      for (const [position, name] of refusing.entries()) {
        const id = ulid();
        await db.insert(workflows).values({
          id,
          projectId: targetId,
          name,
          coordinatorRoleId: roleIds.lead,
          description: "kept",
          position,
        });
        await db.insert(workflowRoles).values({ workflowId: id, roleId: roleIds.dev });
      }
      const snapshot = async () => ({
        workflows: await db
          .select()
          .from(workflows)
          .where(and(eq(workflows.projectId, targetId), inArray(workflows.name, refusing)))
          .orderBy(asc(workflows.name)),
        memberships: await db
          .select({ workflowId: workflowRoles.workflowId, roleId: workflowRoles.roleId })
          .from(workflowRoles)
          .innerJoin(workflows, eq(workflows.id, workflowRoles.workflowId))
          .where(and(eq(workflows.projectId, targetId), inArray(workflows.name, refusing)))
          .orderBy(asc(workflowRoles.workflowId), asc(workflowRoles.roleId)),
      });
      const before = await snapshot();

      const zip = new JSZip();
      zip.file("prompt-rules.json", "[]");
      zip.file("command-guardrails.json", "[]");
      zip.file("model-compaction-policies.json", "[]");
      zip.file(
        "manifest.json",
        JSON.stringify({ version: 4, exportedAt: new Date(0).toISOString(), projectSlug: "src" }),
      );
      // The ordinary roles resolve, so without the raw-name refusal a Manager
      // participant would be silently dropped and its workflow overwritten.
      zip.file(
        "roles.json",
        JSON.stringify(
          Object.keys(roleIds).map((name) => ({
            name,
            description: name,
            systemPrompt: name,
            agent: { type: "claude", model: "sonnet" },
          })),
        ),
      );
      const changed = { description: "changed", isGoalWorkflow: false, isCollabWorkflow: false };
      zip.file(
        "workflows.json",
        JSON.stringify([
          {
            ...changed,
            name: "by-coordinator",
            coordinatorRoleName: "Manager",
            participantRoleNames: ["dev"],
          },
          {
            ...changed,
            name: "by-participant",
            coordinatorRoleName: "lead",
            participantRoleNames: ["dev", "Manager"],
          },
          {
            ...changed,
            name: "by-sentinel",
            coordinatorRoleName: "lead",
            coordinatorIsManager: true,
            participantRoleNames: [],
          },
          {
            ...changed,
            name: "fresh",
            coordinatorRoleName: "lead",
            participantRoleNames: ["Manager"],
          },
          { ...changed, name: "admitted", coordinatorRoleName: "lead", participantRoleNames: [] },
        ]),
      );
      zip.file("memory-kinds.json", "[]");
      zip.file("memories.json", "[]");

      const summary = await caller.import({
        projectId: targetId,
        zipBase64: await zip.generateAsync({ type: "base64" }),
      });
      expect(summary.roles).toMatchObject({ created: 0, updated: 2 });
      expect(summary.workflows).toMatchObject({ created: 1, updated: 0, skipped: 4 });
      for (const name of [...refusing, "fresh"])
        expect(summary.warnings).toContain(
          `Workflow "${name}" skipped: The Manager role can only coordinate the Manager workflow`,
        );
      expect(await snapshot()).toEqual(before);
      const names = await db
        .select({ name: workflows.name })
        .from(workflows)
        .where(eq(workflows.projectId, targetId));
      expect(names.map((row) => row.name)).not.toContain("fresh");
      expect(names.map((row) => row.name)).toContain("admitted");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("round-trips v4 rules, guardrails, poll settings, and model policies", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const caller = projectTransferRouter.createCaller(buildCtx(db, s));
      const sourceRuleIds = [ulid(), ulid()] as const;
      const sourceGuardrailId = ulid();
      await db.insert(agentRules).values([
        {
          id: sourceRuleIds[0],
          projectId: s.projectId,
          name: "Later",
          content: "Later rule",
          modelMatch: "opus",
          audienceMask: 5,
          enabled: false,
          position: 20,
        },
        {
          id: sourceRuleIds[1],
          projectId: s.projectId,
          name: "Earlier",
          content: "Earlier rule",
          modelMatch: "",
          audienceMask: 63,
          enabled: true,
          position: 3,
        },
      ]);
      await db.insert(projectCommandGuardrails).values({
        id: sourceGuardrailId,
        projectId: s.projectId,
        name: "No force push",
        reason: "History must remain recoverable",
        commandPrefix: ["git", "push", "--force"],
        modelMatch: "codex",
        audienceMask: 4,
        enabled: true,
        position: 8,
      });
      await db.insert(projectModels).values([
        {
          id: ulid(),
          projectId: s.projectId,
          modelMatch: "gpt-5.4",
          autoCompactTokens: 420_000,
          maxCompactions: 5,
          enabled: true,
        },
        {
          id: ulid(),
          projectId: s.projectId,
          modelMatch: "anthropic/claude-opus-4-6",
          autoCompactTokens: 350_000,
          maxCompactions: 4,
          enabled: false,
        },
      ]);
      await db
        .update(projects)
        .set({
          harnessSettings: { version: 1, claude: { commitAttribution: false } },
          pollGuardrailSettings: {
            version: 1,
            revision: 99,
            mode: "nudge",
            audienceMask: 5,
            windowMs: 45_000,
            nudgeThreshold: 5,
            interruptThreshold: 7,
            interruptDelayMs: 700,
          },
        })
        .where(eq(projects.id, s.projectId));

      const targetId = await createTargetProject(db, s.accountId);
      await db.insert(agentRules).values({
        id: ulid(),
        projectId: targetId,
        name: "Existing",
        content: "Target-local rule",
        modelMatch: "",
        audienceMask: 63,
        enabled: true,
        position: 10,
      });
      await db.insert(projectCommandGuardrails).values({
        id: ulid(),
        projectId: targetId,
        name: "Existing denial",
        reason: "Target local",
        commandPrefix: ["rm"],
        modelMatch: "",
        audienceMask: 63,
        enabled: true,
        position: 6,
      });
      await db.insert(projectModels).values({
        id: ulid(),
        projectId: targetId,
        modelMatch: "gpt-5.4",
        autoCompactTokens: 200_000,
        maxCompactions: 2,
        enabled: false,
      });
      await db
        .update(projects)
        .set({
          pollGuardrailSettings: {
            version: 1,
            revision: 7,
            mode: "off",
            audienceMask: 0,
            windowMs: 60_000,
            nudgeThreshold: 6,
            interruptThreshold: 8,
            interruptDelayMs: 500,
          },
        })
        .where(eq(projects.id, targetId));

      const exported = await caller.export({ projectId: s.projectId });
      const zip = await JSZip.loadAsync(Buffer.from(exported.zipBase64, "base64"));
      const manifestFile = zip.file("manifest.json");
      const settingsFile = zip.file("guardrail-settings.json");
      const modelsFile = zip.file("model-compaction-policies.json");
      if (!manifestFile || !settingsFile || !modelsFile) throw new Error("v4 export files missing");
      const manifest = JSON.parse(await manifestFile.async("string")) as {
        version: number;
      };
      const portableSettings = JSON.parse(await settingsFile.async("string")) as {
        mode: string;
        audiences: string[];
        windowMs: number;
        version?: number;
        revision?: number;
      };
      expect(manifest.version).toBe(4);
      expect(portableSettings).toMatchObject({
        mode: "nudge",
        audiences: ["manager", "worker"],
        windowMs: 45_000,
      });
      expect(portableSettings).not.toHaveProperty("version");
      expect(portableSettings).not.toHaveProperty("revision");

      const summary = await caller.import({ projectId: targetId, zipBase64: exported.zipBase64 });
      expect(summary.promptRules.created).toBe(2);
      expect(summary.commandGuardrails.created).toBe(1);
      expect(summary.pollGuardrailSettings.updated).toBe(true);
      expect(summary.projectModels).toEqual({ created: 1, updated: 1 });

      const importedRules = await db
        .select()
        .from(agentRules)
        .where(and(eq(agentRules.projectId, targetId), sql`${agentRules.name} <> 'Existing'`))
        .orderBy(asc(agentRules.position));
      expect(importedRules.map((rule) => [rule.name, rule.position])).toEqual([
        ["Earlier", 11],
        ["Later", 12],
      ]);
      expect(importedRules.every((rule) => !sourceRuleIds.includes(rule.id))).toBe(true);
      expect(importedRules.every((rule) => rule.sourceMemoryId === null)).toBe(true);

      const [importedGuardrail] = await db
        .select()
        .from(projectCommandGuardrails)
        .where(
          and(
            eq(projectCommandGuardrails.projectId, targetId),
            eq(projectCommandGuardrails.name, "No force push"),
          ),
        );
      expect(importedGuardrail?.position).toBe(7);
      expect(importedGuardrail?.id).not.toBe(sourceGuardrailId);
      expect(importedGuardrail?.commandPrefix).toEqual(["git", "push", "--force"]);

      const [target] = await db
        .select({ settings: projects.pollGuardrailSettings })
        .from(projects)
        .where(eq(projects.id, targetId));
      expect(target?.settings).toEqual({
        version: 1,
        revision: 8,
        mode: "nudge",
        audienceMask: 5,
        windowMs: 45_000,
        nudgeThreshold: 5,
        interruptThreshold: 7,
        interruptDelayMs: 700,
      });
      const [targetHarness] = await db
        .select({ harnessSettings: projects.harnessSettings })
        .from(projects)
        .where(eq(projects.id, targetId));
      expect(targetHarness?.harnessSettings).toEqual({
        version: 1,
        claude: { commitAttribution: false },
      });

      const importedModels = await db
        .select()
        .from(projectModels)
        .where(eq(projectModels.projectId, targetId))
        .orderBy(asc(projectModels.modelMatch));
      expect(
        importedModels.map((model) => ({
          modelMatch: model.modelMatch,
          autoCompactTokens: model.autoCompactTokens,
          maxCompactions: model.maxCompactions,
          enabled: model.enabled,
        })),
      ).toEqual([
        {
          modelMatch: "anthropic/claude-opus-4-6",
          autoCompactTokens: 350_000,
          maxCompactions: 4,
          enabled: false,
        },
        {
          modelMatch: "gpt-5.4",
          autoCompactTokens: 420_000,
          maxCompactions: 5,
          enabled: true,
        },
      ]);

      const legacyTargetId = await createTargetProject(db, s.accountId);
      const exportedModels = JSON.parse(await modelsFile.async("string")) as {
        modelMatch: string;
        autoCompactTokens: number;
        maxCompactions: number;
        enabled: boolean;
      }[];
      zip.file(
        "model-compaction-policies.json",
        JSON.stringify(
          exportedModels.map(({ modelMatch, ...rest }) => ({ model: modelMatch, ...rest })),
        ),
      );
      await expect(
        caller.import({
          projectId: legacyTargetId,
          zipBase64: await zip.generateAsync({ type: "base64" }),
        }),
      ).rejects.toThrow("Invalid model-compaction-policies.json");
      zip.file("model-compaction-policies.json", JSON.stringify(exportedModels));

      const guardrailsFile = zip.file("command-guardrails.json");
      if (!guardrailsFile) throw new Error("command-guardrails.json missing");
      const exportedGuardrails = JSON.parse(await guardrailsFile.async("string")) as JsonObject[];
      for (const blank of [{ name: " \n\t " }, { reason: "   " }]) {
        const blankTargetId = await createTargetProject(db, s.accountId);
        zip.file(
          "command-guardrails.json",
          JSON.stringify(exportedGuardrails.map((guardrail) => ({ ...guardrail, ...blank }))),
        );
        await expect(
          caller.import({
            projectId: blankTargetId,
            zipBase64: await zip.generateAsync({ type: "base64" }),
          }),
        ).rejects.toThrow();
        const blankRows = await db
          .select({ id: projectCommandGuardrails.id })
          .from(projectCommandGuardrails)
          .where(eq(projectCommandGuardrails.projectId, blankTargetId));
        expect(blankRows).toEqual([]);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects read-only non-unc memories in a current-format import", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const caller = projectTransferRouter.createCaller(buildCtx(db, s));
      const targetId = await createTargetProject(db, s.accountId);
      const targetKindId = ulid();
      await db.insert(memoryKinds).values({
        id: targetKindId,
        projectId: targetId,
        name: "target-only",
        description: "Target memory kind",
      });
      await db.insert(memories).values({
        id: ulid(),
        projectId: targetId,
        seq: 4,
        description: "Unrelated target memory",
        kindId: targetKindId,
        content: "Must not become the imported rule target.",
      });
      const zip = new JSZip();
      zip.file("prompt-rules.json", "[]");
      zip.file("command-guardrails.json", "[]");
      zip.file("model-compaction-policies.json", "[]");
      zip.file(
        "manifest.json",
        JSON.stringify({ version: 4, exportedAt: new Date(0).toISOString(), projectSlug: "old" }),
      );
      zip.file("roles.json", "[]");
      zip.file("workflows.json", "[]");
      zip.file(
        "memory-kinds.json",
        JSON.stringify([{ name: "convention", description: "Implementation conventions" }]),
      );
      zip.file(
        "memories.json",
        JSON.stringify([
          {
            seq: 4,
            description: "Legacy instructions",
            kindName: "convention",
            content: "Always use memory://4 and the shared update helper.",
            readOnly: true,
            visibility: 15,
          },
        ]),
      );
      const zipBase64 = await zip.generateAsync({ type: "base64" });

      await expect(caller.import({ projectId: targetId, zipBase64 })).rejects.toThrow(
        "Read-only non-unc memories",
      );
      const importedMemories = await db
        .select()
        .from(memories)
        .where(eq(memories.projectId, targetId));
      expect(importedMemories).toHaveLength(1);
      expect(importedMemories[0]?.seq).toBe(4);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("omits task memory heads instead of globalizing them", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const caller = projectTransferRouter.createCaller(buildCtx(db, s));
      const kindId = ulid();
      await db.insert(memoryKinds).values({
        id: kindId,
        projectId: s.projectId,
        name: "flow",
        description: "Task-local flow knowledge",
      });
      await db.insert(memoryStages).values({
        id: ulid(),
        projectId: s.projectId,
        seq: 42,
        ownerTaskId: s.taskId,
        cycle: 1,
        op: "create",
        baseKind: "none",
        kindId,
        description: "Scoped instruction",
        content: "This belongs only to the source task.",
        visibility: MEMORY_VISIBILITY_ALL,
      });

      const exported = await caller.export({ projectId: s.projectId });
      expect(exported.warnings.join(" ")).not.toMatch(/Scoped instruction/);
      const zip = await JSZip.loadAsync(Buffer.from(exported.zipBase64, "base64"));
      const memoriesFile = zip.file("memories.json");
      const manifestFile = zip.file("manifest.json");
      if (!memoriesFile || !manifestFile) throw new Error("export files missing");
      expect(JSON.parse(await memoriesFile.async("string"))).toEqual([]);
      const manifest = JSON.parse(await manifestFile.async("string")) as { warnings: string[] };
      expect(manifest.warnings.join(" ")).not.toMatch(/Scoped instruction/);

      const targetId = await createTargetProject(db, s.accountId);
      const summary = await caller.import({ projectId: targetId, zipBase64: exported.zipBase64 });
      expect(summary.warnings.join(" ")).not.toMatch(/Scoped instruction/);
      expect(summary.promptRules.created).toBe(0);
      expect(summary.memories.created).toBe(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("resolves active target episodes through the shared poll-settings update core", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const caller = projectTransferRouter.createCaller(buildCtx(db, s));
      const now = new Date();
      await db.insert(pollGuardrailEpisodes).values({
        id: ulid(),
        taskId: s.taskId,
        agentId: s.coordinator.id,
        audience: "coordinator",
        waitingReason: null,
        sessionId: null,
        turnIncarnationId: ulid(),
        turnEpoch: 1,
        settingsSnapshot: {
          version: 1,
          revision: 0,
          mode: "nudge_then_interrupt",
          audienceMask: 63,
          windowMs: 60_000,
          nudgeThreshold: 6,
          interruptThreshold: 8,
          interruptDelayMs: 500,
        },
        firstPollAt: now,
        lastPollAt: now,
        consecutivePolls: 8,
        actions: {
          interrupt: {
            version: 1,
            status: "pending",
            requestedAt: now.toISOString(),
            triggerEventId: null,
            runLength: 8,
            runtimeId: null,
            pid: null,
            claimAttempts: 0,
          },
        },
        interruptDueAt: new Date(now.getTime() + 500),
      });
      const zip = new JSZip();
      zip.file("prompt-rules.json", "[]");
      zip.file("command-guardrails.json", "[]");
      zip.file("model-compaction-policies.json", "[]");
      zip.file(
        "manifest.json",
        JSON.stringify({ version: 4, exportedAt: now.toISOString(), projectSlug: "settings" }),
      );
      zip.file("roles.json", "[]");
      zip.file("workflows.json", "[]");
      zip.file("memory-kinds.json", "[]");
      zip.file("memories.json", "[]");
      zip.file(
        "guardrail-settings.json",
        JSON.stringify({
          mode: "nudge",
          audiences: ["coordinator"],
          windowMs: 30_000,
          nudgeThreshold: 4,
          interruptThreshold: 6,
          interruptDelayMs: 400,
        }),
      );

      const summary = await caller.import({
        projectId: s.projectId,
        zipBase64: await zip.generateAsync({ type: "base64" }),
      });
      expect(summary.pollGuardrailSettings.updated).toBe(true);
      const [episode] = await db
        .select()
        .from(pollGuardrailEpisodes)
        .where(eq(pollGuardrailEpisodes.taskId, s.taskId));
      expect(episode?.endedAt).not.toBeNull();
      expect(episode?.endReason).toBe("settings_changed");
      expect(episode?.interruptDueAt).toBeNull();
      expect(episode?.actions.interrupt).toMatchObject({
        status: "skipped",
        outcome: "settings_changed",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects invalid policy files before any transactional merge writes", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const caller = projectTransferRouter.createCaller(buildCtx(db, s));
      const targetId = await createTargetProject(db, s.accountId);
      const zip = new JSZip();
      zip.file("prompt-rules.json", "[]");
      zip.file("command-guardrails.json", "[]");
      zip.file("model-compaction-policies.json", "[]");
      zip.file(
        "manifest.json",
        JSON.stringify({ version: 4, exportedAt: new Date(0).toISOString(), projectSlug: "bad" }),
      );
      zip.file(
        "roles.json",
        JSON.stringify([
          {
            name: "must-not-commit",
            description: "role",
            systemPrompt: "prompt",
            agent: { type: "claude", model: "sonnet" },
          },
        ]),
      );
      zip.file("workflows.json", "[]");
      zip.file("memory-kinds.json", "[]");
      zip.file("memories.json", "[]");
      zip.file(
        "prompt-rules.json",
        JSON.stringify([
          {
            name: "x".repeat(201),
            content: "invalid",
            modelMatch: "",
            audienceMask: 63,
            enabled: true,
            position: 0,
          },
        ]),
      );
      const zipBase64 = await zip.generateAsync({ type: "base64" });
      await expect(caller.import({ projectId: targetId, zipBase64 })).rejects.toThrow(
        /Invalid prompt-rules.json/,
      );
      const targetRoles = await db.select().from(roles).where(eq(roles.projectId, targetId));
      expect(targetRoles).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("protected Manager workflow transfer", () => {
  it("omits the reserved workflow and rejects imports targeting it", async () => {
    const { seedManagerWorkflow } = await import("@/server/engine/manager-workflow");
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      await db.transaction((tx) => seedManagerWorkflow(tx, s.projectId));
      const caller = projectTransferRouter.createCaller({
        db,
        session: { user: { id: s.userId }, session: {} },
      } as never);
      const exported = await caller.export({ projectId: s.projectId });
      const zip = await JSZip.loadAsync(exported.zipBase64, { base64: true });
      const workflowFile = zip.file("workflows.json");
      if (!workflowFile) throw new Error("Workflows export missing");
      const rows = JSON.parse(await workflowFile.async("string")) as {
        name: string;
      }[];
      expect(rows.some((row) => row.name === "Manager")).toBe(false);
      zip.file(
        "workflows.json",
        JSON.stringify([
          {
            name: "Manager",
            coordinatorRoleName: "anything",
            coordinatorIsManager: true,
            participantRoleNames: [],
            isGoalWorkflow: false,
            isCollabWorkflow: false,
          },
        ]),
      );
      await expect(
        caller.import({
          projectId: s.projectId,
          zipBase64: await zip.generateAsync({ type: "base64" }),
        }),
      ).rejects.toThrow("Manager workflow is protected");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
