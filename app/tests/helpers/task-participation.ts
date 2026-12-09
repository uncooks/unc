import { ulid } from "ulid";
import { eq } from "drizzle-orm";
import { expect } from "vitest";
import { members, taskParticipants, users } from "@/server/db/schema";
import type { TestDb } from "./db";

/** A real account member distinct from a task's creator. */
export async function createParticipationPeer(db: TestDb, accountId: string): Promise<string> {
  const userId = ulid();
  await db.insert(users).values({ id: userId, name: "Peer", email: `${userId}@example.com` });
  await db.insert(members).values({
    id: ulid(),
    organizationId: accountId,
    userId,
    role: "member",
    createdAt: new Date(),
  });
  return userId;
}

export async function expectTaskParticipation(
  db: TestDb,
  taskId: string,
  ownerId: string,
  participantIds: string[] = [],
): Promise<void> {
  const byUserId = (a: { userId: string }, b: { userId: string }) =>
    a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0;
  const rows = await db
    .select({ userId: taskParticipants.userId, role: taskParticipants.role })
    .from(taskParticipants)
    .where(eq(taskParticipants.taskId, taskId));
  expect(rows.sort(byUserId)).toEqual(
    [
      { userId: ownerId, role: "owner" },
      ...participantIds.map((userId) => ({ userId, role: "participant" })),
    ].sort(byUserId),
  );
}

export function participationContext(db: TestDb, userId: string, accountId: string) {
  const now = new Date();
  return {
    db,
    session: {
      session: {
        id: `participant-${userId}`,
        userId,
        expiresAt: new Date(now.getTime() + 86400000),
        token: "test",
        createdAt: now,
        updatedAt: now,
        activeOrganizationId: accountId,
      },
      user: {
        id: userId,
        name: "Peer",
        email: `${userId}@example.com`,
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
    },
  };
}
