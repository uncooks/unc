import { describe, expect, it, vi } from "vitest";
import { memoryKinds, memories } from "@/server/db/schema";
import { memoryRouter } from "@/server/trpc/routers/memory";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";

// `memory.list` ranks through RRF, whose embedding leg would otherwise pull the
// real ONNX model into this suite. The corpus here has no chunks and no stored
// vectors, so the leg contributes nothing either way. The mock just keeps the
// model out of a lexical-semantics test.
vi.mock("@/server/engine/memory/embedding/embed", () => ({
  embed: vi.fn((texts: string[]) =>
    Promise.resolve(texts.map(() => Array.from({ length: 384 }, () => 0))),
  ),
  embedOne: vi.fn(() => Promise.resolve(Array.from({ length: 384 }, () => 0))),
  resetExtractor: vi.fn(),
}));

describe("memory.list OR semantics", () => {
  it("returns memories matching either term when query has multiple space-separated words", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);

      // Create a memory kind
      const kindId = crypto.randomUUID();
      await db.insert(memoryKinds).values({
        id: kindId,
        projectId: scaffold.projectId,
        name: "general",
        description: "General knowledge",
      });

      // Memory A: contains "audit" but not "log"
      await db.insert(memories).values({
        id: crypto.randomUUID(),
        projectId: scaffold.projectId,
        seq: 1,
        description: "audit trail overview",
        kindId,
        content: "Describes the audit system.",
      });

      // Memory B: contains "log" but not "audit"
      await db.insert(memories).values({
        id: crypto.randomUUID(),
        projectId: scaffold.projectId,
        seq: 2,
        description: "log rotation policy",
        kindId,
        content: "Describes the log rotation policy.",
      });

      // Memory C: unrelated — should not appear
      await db.insert(memories).values({
        id: crypto.randomUUID(),
        projectId: scaffold.projectId,
        seq: 3,
        description: "deployment workflow",
        kindId,
        content: "Describes the deployment process.",
      });

      // Build a minimal tRPC session context
      const ctx = {
        db,
        session: {
          session: {
            id: "sess-test",
            userId: scaffold.userId,
            expiresAt: new Date(Date.now() + 86400_000),
            token: "test",
            createdAt: new Date(),
            updatedAt: new Date(),
            activeOrganizationId: scaffold.accountId,
          },
          user: {
            id: scaffold.userId,
            name: "test",
            email: "test@test.local",
            emailVerified: true,
            image: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        },
      };

      const caller = memoryRouter.createCaller(ctx);

      // Query "audit log" — with OR logic both memories A and B should match,
      // but NOT memory C ("deployment workflow").
      const results = await caller.list({
        projectId: scaffold.projectId,
        query: "audit log",
      });

      const descriptions = results.items.map((r) => r.description).sort();
      expect(descriptions).toContain("audit trail overview");
      expect(descriptions).toContain("log rotation policy");
      expect(descriptions).not.toContain("deployment workflow");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("still supports AND semantics when uppercase AND is used explicitly", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);

      const kindId = crypto.randomUUID();
      await db.insert(memoryKinds).values({
        id: kindId,
        projectId: scaffold.projectId,
        name: "general",
        description: "General knowledge",
      });

      // Memory with both terms
      await db.insert(memories).values({
        id: crypto.randomUUID(),
        projectId: scaffold.projectId,
        seq: 1,
        description: "audit log configuration",
        kindId,
        content: "Contains both audit and log.",
      });

      // Memory with only "audit"
      await db.insert(memories).values({
        id: crypto.randomUUID(),
        projectId: scaffold.projectId,
        seq: 2,
        description: "audit trail overview",
        kindId,
        content: "Only audit.",
      });

      const ctx = {
        db,
        session: {
          session: {
            id: "sess-test",
            userId: scaffold.userId,
            expiresAt: new Date(Date.now() + 86400_000),
            token: "test",
            createdAt: new Date(),
            updatedAt: new Date(),
            activeOrganizationId: scaffold.accountId,
          },
          user: {
            id: scaffold.userId,
            name: "test",
            email: "test@test.local",
            emailVerified: true,
            image: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        },
      };

      const caller = memoryRouter.createCaller(ctx);

      // "audit AND log" — must match both terms; only seq=1 qualifies
      const results = await caller.list({
        projectId: scaffold.projectId,
        query: "audit AND log",
      });

      const descriptions = results.items.map((r) => r.description);
      expect(descriptions).toContain("audit log configuration");
      expect(descriptions).not.toContain("audit trail overview");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
