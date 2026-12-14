import { isPublicHttpUrl } from "@/server/network/public-fetch";
import { encryptPushAuth } from "@/server/app-secrets";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { userPushSubscriptions, users } from "@/server/db/schema";
import { serverEnv } from "@/env/server";
import { DEFAULT_NOTIFICATION_PREFS, type NotificationPrefs } from "@/lib/notification-categories";
import { isPushConfigured } from "@/server/notifications/web-push";
import { isAdmittedBrowserOrigin, normalizePublicOrigin } from "@/server/lib/public-origin";
import { getUrlPolicy } from "@/server/routing/url-policy";
import { protectedProcedure, router } from "@/server/trpc/init";

const notificationPrefsSchema = z
  .object({
    mentioned: z.boolean(),
    question: z.boolean(),
    planApproval: z.boolean(),
    taskReview: z.boolean(),
    taskErrored: z.boolean(),
    goalReached: z.boolean(),
    goalInput: z.boolean(),
    goalMilestone: z.boolean(),
  })
  .partial();

export const pushSubscriptionsRouter = router({
  /** Return the VAPID public key so the client can subscribe. Null when push is not configured. */
  getPublicKey: protectedProcedure.query(() => {
    if (!isPushConfigured()) return null;
    return serverEnv().VAPID_PUBLIC_KEY ?? null;
  }),

  /** Return the caller's notification preferences, falling back to defaults. */
  getPrefs: protectedProcedure.query(async ({ ctx }) => {
    const rows = await ctx.db
      .select({ notificationPrefs: users.notificationPrefs })
      .from(users)
      .where(eq(users.id, ctx.session.user.id))
      .limit(1);
    const stored = rows[0]?.notificationPrefs;
    // Merge with defaults so new categories are always present
    return { ...DEFAULT_NOTIFICATION_PREFS, ...stored } satisfies NotificationPrefs;
  }),

  /** Merge a partial preference update into the caller's stored prefs. */
  updatePrefs: protectedProcedure
    .input(notificationPrefsSchema)
    .mutation(async ({ ctx, input }) => {
      const [updated] = await ctx.db
        .update(users)
        .set({
          notificationPrefs: sql`${users.notificationPrefs} || ${JSON.stringify(input)}::jsonb`,
          updatedAt: new Date(),
        })
        .where(eq(users.id, ctx.session.user.id))
        .returning({ notificationPrefs: users.notificationPrefs });
      return { ...DEFAULT_NOTIFICATION_PREFS, ...updated?.notificationPrefs };
    }),

  /**
   * Register (or refresh) a push subscription for the calling user.
   * Scopes each endpoint to its owner and records the browser origin that owns it.
   */
  subscribe: protectedProcedure
    .input(
      z.object({
        endpoint: z
          .url()
          .refine(
            (value) => isPublicHttpUrl(value, { httpsOnly: true }),
            "Expected a public HTTPS endpoint",
          ),
        keys: z.object({
          p256dh: z.string().min(1),
          auth: z.string().min(1),
        }),
        userAgent: z.string().max(512).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const id = crypto.randomUUID();
      const auth = encryptPushAuth(input.endpoint, input.keys.auth);
      const policy = getUrlPolicy();
      const requestOrigin = ctx.requestHeaders?.get("origin");
      const origin =
        requestOrigin && isAdmittedBrowserOrigin(requestOrigin, policy)
          ? normalizePublicOrigin(requestOrigin)
          : null;
      const tenantOrigin = origin !== policy.canonicalOrigin ? origin : null;
      await ctx.db
        .insert(userPushSubscriptions)
        .values({
          id,
          userId: ctx.session.user.id,
          endpoint: input.endpoint,
          p256dh: input.keys.p256dh,
          auth,
          origin: tenantOrigin,
          userAgent: input.userAgent ?? null,
          lastUsedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: [userPushSubscriptions.userId, userPushSubscriptions.endpoint],
          set: {
            p256dh: input.keys.p256dh,
            auth,
            origin: tenantOrigin,
            userAgent: input.userAgent ?? null,
            lastUsedAt: new Date(),
          },
        });
      return { ok: true as const };
    }),

  /** Remove a push subscription for the calling user by endpoint. No-op if not found. */
  unsubscribe: protectedProcedure
    .input(z.object({ endpoint: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      await ctx.db
        .delete(userPushSubscriptions)
        .where(
          and(
            eq(userPushSubscriptions.endpoint, input.endpoint),
            eq(userPushSubscriptions.userId, ctx.session.user.id),
          ),
        );
      return { ok: true as const };
    }),

  /** List the calling user's registered push subscription devices. */
  listDevices: protectedProcedure.query(async ({ ctx }) => {
    const rows = await ctx.db
      .select({
        id: userPushSubscriptions.id,
        userAgent: userPushSubscriptions.userAgent,
        createdAt: userPushSubscriptions.createdAt,
      })
      .from(userPushSubscriptions)
      .where(eq(userPushSubscriptions.userId, ctx.session.user.id));
    return rows;
  }),

  /**
   * Remove a specific subscription by id — allows the UI to revoke a device
   * even without knowing the endpoint.
   */
  removeDevice: protectedProcedure
    .input(z.object({ id: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const rows = await ctx.db
        .select({ id: userPushSubscriptions.id })
        .from(userPushSubscriptions)
        .where(
          and(
            eq(userPushSubscriptions.id, input.id),
            eq(userPushSubscriptions.userId, ctx.session.user.id),
          ),
        )
        .limit(1);
      if (!rows[0]) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Subscription not found" });
      }
      await ctx.db.delete(userPushSubscriptions).where(eq(userPushSubscriptions.id, input.id));
      return { ok: true as const };
    }),
});
