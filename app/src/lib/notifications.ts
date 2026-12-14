import { z } from "zod";
import { NOTIFICATION_CATEGORIES } from "@/lib/notification-categories";

export const notificationCardSchema = z
  .object({
    id: z.string(),
    taskId: z.string(),
    accountSlug: z.string(),
    taskNumber: z.number().int(),
    taskTitle: z.string(),
    category: z.enum(NOTIFICATION_CATEGORIES),
    severity: z.enum(["amber", "green", "red"]),
    title: z.string(),
    body: z.string(),
    url: z.string(),
    createdAt: z.coerce.date(),
  })
  .strict();
export type NotificationCard = z.infer<typeof notificationCardSchema>;
export const notificationSnapshotSchema = z
  .object({
    accountId: z.string(),
    issuedAt: z.coerce.date(),
    cards: z.array(notificationCardSchema),
  })
  .strict();
export type NotificationSnapshot = z.infer<typeof notificationSnapshotSchema>;

export const notificationListSchema = z
  .object({
    issuedAt: z.coerce.date(),
    accounts: z.array(notificationSnapshotSchema),
    accountIds: z.array(z.string()),
  })
  .strict();
export type NotificationList = z.infer<typeof notificationListSchema>;

/** The parent owner's push for a failed child no coordinator could take. */
export function childFailedSubjectRef(childTaskId: string): string {
  return `child-status:${childTaskId}:failed`;
}

export function parseChildFailedSubjectRef(subjectRef: string): string | null {
  const match = /^child-status:([^:]+):failed$/.exec(subjectRef);
  return match?.[1] ?? null;
}
