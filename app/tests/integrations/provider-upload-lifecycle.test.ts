import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { integrationDeliveryAttachments, uploads, artifacts } from "@/server/db/schema";
import { uploadRouter } from "@/server/trpc/routers/upload";
import { deleteTaskUploads } from "@/server/engine/upload-detach";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { seedCoreProviderUpload } from "../helpers/slack";
import { readUploadText, reclaimStoredFiles } from "../helpers/upload-storage";

describe("core provider-owned upload lifecycle", () => {
  it("refuses generic deletion and bulk purge while a durable delivery checkpoint owns the bytes", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const provider = await seedCoreProviderUpload(db, s);
      const now = new Date();
      const caller = uploadRouter.createCaller({
        db,
        session: {
          session: {
            id: "upload-session",
            userId: s.userId,
            token: "token",
            expiresAt: new Date(Date.now() + 86400000),
            createdAt: now,
            updatedAt: now,
            activeOrganizationId: s.accountId,
          },
          user: {
            id: s.userId,
            name: "testuser",
            email: "test@example.test",
            emailVerified: true,
            image: null,
            createdAt: now,
            updatedAt: now,
          },
        },
      });
      await expect(caller.delete({ id: provider.upload.id })).rejects.toMatchObject({
        code: "CONFLICT",
      });
      await db.transaction((tx) => deleteTaskUploads(tx, [s.taskId]));
      await db.transaction((tx) => deleteTaskUploads(tx, [s.taskId]));
      await reclaimStoredFiles(db);
      expect(
        await db.select().from(uploads).where(eq(uploads.id, provider.upload.id)),
      ).toHaveLength(1);
      expect(
        await db.select().from(artifacts).where(eq(artifacts.id, provider.artifact.id)),
      ).toHaveLength(1);
      expect(
        await db
          .select()
          .from(integrationDeliveryAttachments)
          .where(eq(integrationDeliveryAttachments.id, provider.checkpoint.id)),
      ).toHaveLength(1);
      expect(await readUploadText(db, provider.upload)).toBe("provider bytes");
      await expect(
        db.insert(integrationDeliveryAttachments).values({
          deliveryId: provider.delivery.id,
          index: 0,
          descriptor: provider.checkpoint.descriptor,
        }),
      ).rejects.toMatchObject({
        cause: { constraint: "integration_delivery_attachments_index_uidx" },
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
