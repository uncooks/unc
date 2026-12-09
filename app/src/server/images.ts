import { randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { accounts, images, roles, users } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { TRPCError } from "@trpc/server";
import { IMAGE_MAX_BYTES, IMAGE_SIZE_PX, imagePath, type ImageKind } from "@/lib/images";
import {
  abandonBlob,
  lockPendingBlob,
  publishBlob,
  releaseBlob,
  reserveBlob,
} from "@/server/storage/blobs";
import { getFileStorage } from "@/server/storage";
import { storedObjectHeaders } from "@/server/storage/serve";
import { assertAdminOfAccount, getProjectForUser } from "@/server/trpc/access";

/** The single owner of an uploaded image. */
export type ImageOwner =
  | { kind: "user"; userId: string }
  | { kind: "account"; accountId: string }
  | { kind: "role"; roleId: string };

/** The owner row vanished (or the role was archived) between authorization and write. */
export class ImageOwnerGoneError extends Error {
  constructor() {
    super("Image owner not found");
  }
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export type PngCheck = "ok" | "too_large" | "not_png" | "bad_dimensions";

/**
 * Accept only a PNG whose IHDR declares a non-empty image no larger than
 * `IMAGE_SIZE_PX` square. The browser re-encodes every upload to that shape, so
 * anything else did not come from our picker. The stored type is always
 * `image/png`, whatever the client claimed.
 */
export function checkPng(body: Buffer): PngCheck {
  if (body.length > IMAGE_MAX_BYTES) return "too_large";
  if (body.length < 24 || !body.subarray(0, 8).equals(PNG_SIGNATURE)) return "not_png";
  if (body.readUInt32BE(8) !== 13 || body.toString("latin1", 12, 16) !== "IHDR") return "not_png";
  const width = body.readUInt32BE(16);
  const height = body.readUInt32BE(20);
  if (width < 1 || height < 1 || width > IMAGE_SIZE_PX || height > IMAGE_SIZE_PX)
    return "bad_dimensions";
  return "ok";
}

function ownerColumns(owner: ImageOwner) {
  switch (owner.kind) {
    case "user":
      return { userId: owner.userId };
    case "account":
      return { accountId: owner.accountId };
    case "role":
      return { roleId: owner.roleId };
  }
}

function ownerImagePredicate(owner: ImageOwner) {
  switch (owner.kind) {
    case "user":
      return eq(images.userId, owner.userId);
    case "account":
      return eq(images.accountId, owner.accountId);
    case "role":
      return eq(images.roleId, owner.roleId);
  }
}

/** Lock the owner row and point its display column at `path`. Throws when the owner is gone. */
async function setOwnerPath(tx: Tx, owner: ImageOwner, path: string | null): Promise<void> {
  let updated: { id: string }[];
  switch (owner.kind) {
    case "user":
      updated = await tx
        .update(users)
        .set({ image: path, updatedAt: new Date() })
        .where(eq(users.id, owner.userId))
        .returning({ id: users.id });
      break;
    case "account":
      updated = await tx
        .update(accounts)
        .set({ logo: path })
        .where(eq(accounts.id, owner.accountId))
        .returning({ id: accounts.id });
      break;
    case "role":
      updated = await tx
        .update(roles)
        .set({ avatarImage: path })
        .where(and(eq(roles.id, owner.roleId), isNull(roles.deletedAt)))
        .returning({ id: roles.id });
      break;
  }
  if (updated.length === 0) throw new ImageOwnerGoneError();
}

/** Drop the owner's current image row, if any, and release its blob. Caller holds the owner row lock. */
async function dropCurrentImage(tx: Tx, owner: ImageOwner): Promise<boolean> {
  const [current] = await tx.delete(images).where(ownerImagePredicate(owner)).returning();
  if (!current) return false;
  await releaseBlob(tx, current.blobId);
  return true;
}

/**
 * Store `body` (already validated by `checkPng`) as the owner's image,
 * replacing any previous one. Follows the FileStorage publication contract:
 * reserve through the root handle, write the object, then lock + reference +
 * publish in one transaction; the reservation is abandoned on any failure.
 */
export async function writeOwnerImage(
  db: AppDb,
  input: { owner: ImageOwner; body: Buffer; createdBy: string | null },
): Promise<{ id: string; path: string }> {
  const id = randomUUID();
  const path = imagePath(id);
  const storage = getFileStorage();
  const blob = await reserveBlob(db, {
    backend: storage.backend,
    kind: "image",
    key: `images/${randomUUID()}`,
  });
  try {
    const result = await storage.put(blob.objectKey, input.body, {
      contentLength: input.body.length,
      headers: storedObjectHeaders("upload", { filename: `${id}.png`, mimeType: "image/png" }),
    });
    await db.transaction(async (tx) => {
      await lockPendingBlob(tx, blob.id);
      // The owner UPDATE takes the row lock that serializes concurrent
      // replacements of the same owner's image.
      await setOwnerPath(tx, input.owner, path);
      await dropCurrentImage(tx, input.owner);
      await tx.insert(images).values({
        id,
        blobId: blob.id,
        ...ownerColumns(input.owner),
        mimeType: "image/png",
        sizeBytes: result.size,
        createdBy: input.createdBy,
      });
      await publishBlob(tx, blob.id, result);
    });
    return { id, path };
  } finally {
    await abandonBlob(db, blob.id).catch(() => undefined);
  }
}

/** Clear the owner's image: display column to null, image row gone, blob released. */
export async function removeOwnerImage(db: AppDb, owner: ImageOwner): Promise<boolean> {
  return db.transaction(async (tx) => {
    await setOwnerPath(tx, owner, null);
    return dropCurrentImage(tx, owner);
  });
}

export interface ImageTarget {
  kind: ImageKind;
  targetId: string;
  /** Required for `role`: the project the role belongs to. */
  projectId?: string | null;
}

/**
 * Resolve which owner `userId` may set an image for, or null. A user may set
 * only their own avatar; an organization logo needs owner/admin; a role image
 * needs project membership and a live, non-manager role of that project. Every
 * refusal is the same null so callers answer one 404 for absent and foreign
 * targets alike.
 */
export async function authorizeImageOwner(
  db: AppDb,
  userId: string,
  target: ImageTarget,
): Promise<ImageOwner | null> {
  try {
    switch (target.kind) {
      case "user":
        return target.targetId === userId ? { kind: "user", userId } : null;
      case "account":
        await assertAdminOfAccount(db, userId, target.targetId);
        return { kind: "account", accountId: target.targetId };
      case "role": {
        if (!target.projectId) return null;
        const project = await getProjectForUser(db, userId, target.projectId);
        if (project.managerRoleId === target.targetId) return null;
        const [role] = await db
          .select({ id: roles.id })
          .from(roles)
          .where(
            and(
              eq(roles.id, target.targetId),
              eq(roles.projectId, target.projectId),
              isNull(roles.deletedAt),
            ),
          )
          .limit(1);
        return role ? { kind: "role", roleId: role.id } : null;
      }
    }
  } catch (error) {
    if (error instanceof TRPCError) return null;
    throw error;
  }
}
