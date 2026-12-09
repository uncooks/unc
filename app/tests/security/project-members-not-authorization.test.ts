import fs from "node:fs/promises";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { describe, expect, it } from "vitest";
import { members, projectMembers } from "@/server/db/schema";
import { assertMemberOfAccount, getProjectForUser } from "@/server/trpc/access";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";

/**
 * `project_members` stores directory metadata and git email overrides. It must NEVER become an
 * authorization input.
 *
 * The exact allowlist limits references to the table. Access tests verify that
 * a row cannot expand or narrow the authority granted by account membership.
 */

const SRC_DIR = path.resolve(__dirname, "../../src");

/**
 * Files permitted to reference the table. Deliberately tiny:
 *   - the schema that declares it,
 *   - the spawn-time directory that reads it,
 *   - its admin CRUD router,
 *   - the git identity module that reads and writes overrides,
 *   - routing eligibility, which documents its non-use as an access source.
 */
const ALLOWED = new Set([
  "server/db/schema.ts",
  "server/engine/directory.ts",
  "server/engine/git-identity.ts",
  "server/trpc/routers/directory.ts",
  "server/integrations/routing/eligibility.ts",
]);

async function walk(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const out: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await walk(full)));
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

describe("project_members is never an authorization source", () => {
  it("is referenced only by approved modules", async () => {
    const files = await walk(SRC_DIR);
    const referencing: string[] = [];
    for (const file of files) {
      const contents = await fs.readFile(file, "utf8");
      if (contents.includes("projectMembers") || contents.includes("project_members")) {
        referencing.push(path.relative(SRC_DIR, file));
      }
    }
    expect(new Set(referencing)).toEqual(ALLOWED);
  });

  it("grants nothing: a member with no roster row has identical access", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });

      // No `project_members` row exists at all.
      expect(await db.select().from(projectMembers)).toHaveLength(0);
      await expect(getProjectForUser(db, s.userId, s.projectId)).resolves.toMatchObject({
        id: s.projectId,
      });
      await expect(assertMemberOfAccount(db, s.userId, s.accountId)).resolves.toBeDefined();

      // Adding one changes no decision…
      await db.insert(projectMembers).values({
        id: ulid(),
        accountId: s.accountId,
        projectId: s.projectId,
        userId: s.userId,
        responsibility: "anything at all",
      });
      await expect(getProjectForUser(db, s.userId, s.projectId)).resolves.toMatchObject({
        id: s.projectId,
      });

      // …and neither does removing it.
      await db.delete(projectMembers).where(eq(projectMembers.userId, s.userId));
      await expect(getProjectForUser(db, s.userId, s.projectId)).resolves.toMatchObject({
        id: s.projectId,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("withholds nothing: a non-member cannot gain access via a roster row", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const a = await scaffoldTask(db, { withWorker: false, taskSlug: "a", taskNumber: 1 });
      const b = await scaffoldTask(db, { withWorker: false, taskSlug: "b", taskNumber: 2 });

      // b's user is not a member of a's account, and the composite FK to
      // `members` makes the "roster row without membership" state unreachable —
      // so a roster row can never be a wider grant than the membership it hangs
      // off.
      await expect(
        db.insert(projectMembers).values({
          id: ulid(),
          accountId: a.accountId,
          projectId: a.projectId,
          userId: b.userId,
        }),
      ).rejects.toThrow();

      await expect(getProjectForUser(db, b.userId, a.projectId)).rejects.toThrow();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("cascades away with the membership it annotates", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      await db.insert(projectMembers).values({
        id: ulid(),
        accountId: s.accountId,
        projectId: s.projectId,
        userId: s.userId,
      });

      await db
        .delete(members)
        .where(and(eq(members.organizationId, s.accountId), eq(members.userId, s.userId)));

      expect(await db.select().from(projectMembers)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
