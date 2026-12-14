import { z } from "zod";
import type { NotificationList } from "@/lib/notifications";
import { protectedProcedure, router } from "@/server/trpc/init";
import {
  ackAllNotifications,
  ackNotificationById,
  ackTaskNotifications,
  listNotificationSnapshots,
  publishNotificationSnapshots,
} from "@/server/notifications/notifications";

export const notificationsRouter = router({
  list: protectedProcedure.query(async ({ ctx }): Promise<NotificationList> => {
    // Capture membership ordering before the membership read can wait on I/O.
    const issuedAt = new Date();
    const accounts = await listNotificationSnapshots(ctx.db, ctx.session.user.id);
    return { issuedAt, accounts, accountIds: accounts.map((account) => account.accountId) };
  }),
  ack: protectedProcedure
    .input(z.object({ taskId: z.string().min(1) }).strict())
    .mutation(async ({ ctx, input }) => {
      const keys = await ctx.db.transaction((tx) =>
        ackTaskNotifications(tx, ctx.session.user.id, input.taskId),
      );
      await publishNotificationSnapshots(ctx.db, keys);
      return { ok: true as const };
    }),
  ackById: protectedProcedure
    .input(z.object({ notificationId: z.string().min(1) }).strict())
    .mutation(async ({ ctx, input }) => {
      const keys = await ctx.db.transaction((tx) =>
        ackNotificationById(tx, ctx.session.user.id, input.notificationId),
      );
      await publishNotificationSnapshots(ctx.db, keys);
      return { ok: true as const };
    }),
  ackAll: protectedProcedure.mutation(async ({ ctx }) => {
    const keys = await ctx.db.transaction((tx) => ackAllNotifications(tx, ctx.session.user.id));
    await publishNotificationSnapshots(ctx.db, keys);
    return { ok: true as const };
  }),
});
