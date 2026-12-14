import { describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { GENERAL_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";
import { accounts, documents } from "@/server/db/schema";
import {
  parseDocumentWireSegment,
  parseTaskNumber,
  resolveAccountRoute,
  resolveDocumentRoute,
  resolveProjectRoute,
  resolveTaskRoute,
} from "@/server/routing/resolve";
import { GET as goTask } from "@/app/api/go/task/[taskId]/route";
import { GET as goProject } from "@/app/api/go/project/[projectId]/route";
import {
  buildDocumentPath,
  buildProjectPath,
  buildTaskPath,
  externalTaskUrl,
} from "@/server/routing/task-url";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { insertDocumentFixtures } from "../helpers/document-fixtures";

async function accountSlug(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  accountId: string,
) {
  const [row] = await db
    .select({ slug: accounts.slug })
    .from(accounts)
    .where(eq(accounts.id, accountId))
    .limit(1);
  return row?.slug ?? "";
}

describe("route resolvers", () => {
  it("uses the external tenant policy without losing apex fallbacks or the usable-origin gate", () => {
    try {
      vi.stubEnv("UNC_PUBLIC_URL", "https://unc.example.com");
      vi.stubEnv("UNC_ACCOUNT_SUBDOMAINS", "true");
      expect(externalTaskUrl("acme", "workspace", 4)).toBe(
        "https://acme.unc.example.com/workspace/4",
      );
      expect(externalTaskUrl("docs", "workspace", 4)).toBe(
        "https://unc.example.com/docs/workspace/4",
      );
      expect(externalTaskUrl("acme", "home", 4)).toBe("https://unc.example.com/acme/home/4");

      vi.stubEnv("UNC_ACCOUNT_SUBDOMAINS", "false");
      expect(externalTaskUrl("acme", "workspace", 4)).toBe(
        "https://unc.example.com/acme/workspace/4",
      );

      vi.stubEnv("UNC_PUBLIC_URL", "http://localhost:3000");
      vi.stubEnv("UNC_ACCOUNT_SUBDOMAINS", "true");
      expect(externalTaskUrl("acme", "workspace", 4)).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("resolves /api/go redirects against the admitted request host and preserves view state", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, { withWorker: false, taskNumber: 7 });
      await db.update(accounts).set({ slug: "acme" }).where(eq(accounts.id, fixture.accountId));
      vi.stubEnv("UNC_PUBLIC_URL", "https://unc.test");
      vi.stubEnv("UNC_ACCOUNT_SUBDOMAINS", "true");
      for (const [host, prefix] of [
        ["unc.test", "/acme"],
        ["acme.unc.test", ""],
        ["beta.unc.test", "https://acme.unc.test"],
        ["foreign.test", "/acme"],
      ] as const) {
        const taskRequest = new Request("http://localhost:3000/api/go/task/id?planId=a%2Bb", {
          headers: { host },
        });
        const task = await goTask(taskRequest, {
          params: Promise.resolve({ taskId: fixture.taskId }),
        });
        expect(task.status).toBe(307);
        expect(task.headers.get("location")).toBe(
          `${prefix}/${fixture.projectSlug}/7?planId=a%2Bb`,
        );

        const projectRequest = new Request("http://localhost:3000/api/go/project/id?tab=a%2Bb", {
          headers: { host },
        });
        const project = await goProject(projectRequest, {
          params: Promise.resolve({ projectId: fixture.projectId }),
        });
        expect(project.status).toBe(307);
        expect(project.headers.get("location")).toBe(`${prefix}/${fixture.projectSlug}?tab=a%2Bb`);
      }
    } finally {
      vi.unstubAllEnvs();
      await destroyTestDatabase(pglite);
    }
  });

  it("resolves account / project / task for a member; misses return null", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, taskNumber: 7, taskSlug: "task-7" });
      const acctSlug = await accountSlug(db, s.accountId);

      // Account
      expect(await resolveAccountRoute(db, s.userId, acctSlug)).toMatchObject({ id: s.accountId });
      expect(await resolveAccountRoute(db, s.userId, "no-such-org")).toBeNull();
      expect(await resolveAccountRoute(db, "someone-else", acctSlug)).toBeNull();

      // Project
      const project = await resolveProjectRoute(db, s.userId, acctSlug, s.projectSlug);
      expect(project?.id).toBe(s.projectId);
      expect(await buildProjectPath(db, s.projectId)).toBe(`/${acctSlug}/${s.projectSlug}`);
      expect(await buildProjectPath(db, "missing-project")).toBeNull();
      expect(await resolveProjectRoute(db, s.userId, acctSlug, "no-such-project")).toBeNull();
      expect(await resolveProjectRoute(db, "someone-else", acctSlug, s.projectSlug)).toBeNull();

      // Task (by project-scoped number)
      const task = await resolveTaskRoute(db, s.projectId, 7);
      expect(task?.id).toBe(s.taskId);
      expect(await buildTaskPath(db, s.taskId)).toBe(`/${acctSlug}/${s.projectSlug}/7`);
      expect(await resolveTaskRoute(db, s.projectId, 999)).toBeNull();

      const [document] = await insertDocumentFixtures(db, {
        id: ulid(),
        projectId: s.projectId,
        taskId: s.taskId,
        sourceTaskId: s.taskId,
        sourceTaskNumber: s.taskNumber,
        sourceTaskTitle: "Route source task",
        seq: 12,
        kind: GENERAL_DOCUMENT_KIND_NAME,
        title: "Route document",
        body: "",
      });
      expect(await resolveDocumentRoute(db, s.projectId, 12)).toMatchObject({ id: document?.id });
      expect(await buildDocumentPath(db, document?.id ?? "missing")).toBe(
        `/${acctSlug}/${s.projectSlug}/documents/doc_12`,
      );
      await db.insert(documents).values({
        id: "reserved-route-document",
        projectId: s.projectId,
        placement: "library",
        state: "reserved",
        seq: 13,
      });
      expect(await resolveDocumentRoute(db, s.projectId, 13)).toBeNull();
      expect(await buildDocumentPath(db, "reserved-route-document")).toBeNull();
      expect(await resolveDocumentRoute(db, s.projectId, 999)).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("parseTaskNumber accepts positive integers only", () => {
    expect(parseTaskNumber("42")).toBe(42);
    expect(parseTaskNumber("1")).toBe(1);
    expect(parseTaskNumber("settings")).toBeNull();
    expect(parseTaskNumber("0")).toBeNull();
    expect(parseTaskNumber("-3")).toBeNull();
    expect(parseTaskNumber("1.5")).toBeNull();
    expect(parseTaskNumber("12abc")).toBeNull();
    // `tasks.number` is a Postgres `integer`: one past its max is malformed,
    // not merely unknown — resolving it raises instead of 404ing.
    expect(parseTaskNumber("2147483647")).toBe(2147483647);
    expect(parseTaskNumber("2147483648")).toBeNull();
  });

  it("parses canonical document wire segments only", () => {
    expect(parseDocumentWireSegment("doc_42")).toBe(42);
    expect(parseDocumentWireSegment("42")).toBeNull();
    expect(parseDocumentWireSegment("doc_0")).toBeNull();
    expect(parseDocumentWireSegment("doc_-1")).toBeNull();
    expect(parseDocumentWireSegment("doc_1x")).toBeNull();
  });
});
