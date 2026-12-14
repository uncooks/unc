import { describe, expect, it } from "vitest";
import JSZip from "jszip";
import { wireframeRevisions, wireframes } from "@/server/db/schema";
import { projectTransferRouter } from "@/server/trpc/routers/project-transfer";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";

function buildCtx(db: TestDb, scaffold: Awaited<ReturnType<typeof scaffoldTask>>) {
  return {
    db,
    session: {
      session: {
        id: "wireframe-transfer-session",
        userId: scaffold.userId,
        expiresAt: new Date(Date.now() + 86_400_000),
        token: "test",
        createdAt: new Date(),
        updatedAt: new Date(),
        activeOrganizationId: scaffold.accountId,
      },
      user: {
        id: scaffold.userId,
        name: "test",
        email: "wireframe-transfer@test.local",
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
  };
}

describe("project transfer wireframe omission", () => {
  it("counts the full wireframe quota without copying revision JSON into the bundle", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      const marker = "WIRE_FRAME_REVISION_JSON_MUST_NOT_EXPORT";
      const identities = Array.from({ length: 500 }, (_, index) => ({
        id: `wireframe-transfer-${String(index)}`,
        projectId: scaffold.projectId,
        seq: index + 1,
        title: `Wireframe ${String(index + 1)}`,
        currentRevisionId: `wireframe-transfer-revision-${String(index)}`,
        currentVersion: 1,
        sourceTaskId: scaffold.taskId,
        createdByUserId: scaffold.userId,
      }));
      await db.insert(wireframes).values(identities);
      await db.insert(wireframeRevisions).values(
        identities.map((identity, index) => ({
          id: identity.currentRevisionId,
          projectId: scaffold.projectId,
          wireframeId: identity.id,
          version: 1,
          canonicalJson: JSON.stringify({ marker, index, body: "x".repeat(2048) }),
          contentHash: index.toString(16).padStart(64, "0"),
          appearanceState: "neutral" as const,
          actorUserId: scaffold.userId,
          baseRevisionId: null,
          rationale: "Fixture",
          commandScope: `user:${scaffold.userId}`,
          commandId: `transfer-${String(index)}`,
          commandRequestHash: (index + 500).toString(16).padStart(64, "0"),
        })),
      );

      const caller = projectTransferRouter.createCaller(buildCtx(db, scaffold));
      const exported = await caller.export({ projectId: scaffold.projectId });
      expect(exported.warnings.join(" ")).toMatch(/500 wireframes skipped/);
      const zip = await JSZip.loadAsync(Buffer.from(exported.zipBase64, "base64"));
      expect(zip.file("wireframes.json")).toBeNull();
      const contents = await Promise.all(
        Object.values(zip.files)
          .filter((file) => !file.dir)
          .map((file) => file.async("string")),
      );
      expect(contents.join("\n")).not.toContain(marker);
      const manifestFile = zip.file("manifest.json");
      if (!manifestFile) throw new Error("export produced no manifest.json");
      const manifest = JSON.parse(await manifestFile.async("string")) as { warnings: string[] };
      expect(manifest.warnings.join(" ")).toMatch(/500 wireframes skipped/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
