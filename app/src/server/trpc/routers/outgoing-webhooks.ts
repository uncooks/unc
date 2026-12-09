import { randomUUID } from "node:crypto";
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { encryptAppSecret } from "@/server/app-secrets/aead";
import { appSecretColumnRef, WEBHOOK_DESTINATION_AUTH_COLUMN } from "@/server/app-secrets/columns";
import type { AppDb } from "@/server/db/client";
import { projectWebhookDestinations, taskChannels } from "@/server/db/schema";
import { publishTaskEntitySources } from "@/server/engine/user-signals";
import {
  loadWebhookDispatchDestination,
  validateOutgoingWebhookUrl,
  isValidOutgoingWebhookAuthPair,
} from "@/server/integrations/outgoing-webhook/destination";
import {
  classifyWebhookResponse,
  OUTGOING_WEBHOOK_PROVIDER,
  WEBHOOK_RECEIVER_CONTRACT,
  webhookFailure,
} from "@/server/integrations/outgoing-webhook/provider";
import { channelLogicalKey } from "@/server/integrations/routing/channel-identity";
import { postPinnedWebhook } from "@/server/network/webhook-transport";
import {
  assertAdminOfAccount,
  assertMemberOfAccount,
  getProjectForUser,
} from "@/server/trpc/access";
import { protectedProcedure, router } from "@/server/trpc/init";

const authHeader = z.union([
  z.strictObject({ name: z.string().max(256), value: z.string().max(16_384) }),
  z.null(),
  z.literal("keep"),
]);
const fields = z.strictObject({
  name: z.string().trim().min(1).max(200),
  url: z.string().max(8192),
  enabled: z.boolean(),
  authHeader: authHeader.optional(),
});
const idInput = z.strictObject({ id: z.uuid() });
function notFound(): never {
  throw new TRPCError({ code: "NOT_FOUND", message: "Destination not found" });
}
function publicDestination(row: typeof projectWebhookDestinations.$inferSelect, admin: boolean) {
  return {
    id: row.id,
    name: row.name,
    host: new URL(row.url).host,
    enabled: row.enabled,
    ...(admin
      ? {
          url: row.url,
          authHeaderName: row.authHeaderName,
          hasAuthHeader: row.authHeaderValueEncrypted !== null,
          revision: row.revision,
        }
      : {}),
  };
}
async function authorize(db: AppDb, userId: string, projectId: string) {
  const project = await getProjectForUser(db, userId, projectId);
  await assertAdminOfAccount(db, userId, project.accountId);
  return project;
}
async function findDestination(db: AppDb, userId: string, id: string) {
  const [row] = await db
    .select()
    .from(projectWebhookDestinations)
    .where(and(eq(projectWebhookDestinations.id, id), isNull(projectWebhookDestinations.deletedAt)))
    .limit(1);
  if (!row) notFound();
  const project = await authorize(db, userId, row.projectId);
  if (project.accountId !== row.accountId) notFound();
  return row;
}
function authUpdate(id: string, input: z.infer<typeof authHeader> | undefined) {
  if (input === undefined || input === "keep") return {};
  if (input === null) return { authHeaderName: null, authHeaderValueEncrypted: null };
  if (!isValidOutgoingWebhookAuthPair(input.name, input.value))
    throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid authentication header" });
  return {
    authHeaderName: input.name,
    authHeaderValueEncrypted: encryptAppSecret(
      appSecretColumnRef(WEBHOOK_DESTINATION_AUTH_COLUMN, id),
      input.value,
    ),
  };
}
/**
 * Task Channels rosters label webhook rows with the destination name. Every committed
 * update republishes: comparing against a name read before the write would miss a
 * concurrent rename it overwrote. Best effort: the update already committed.
 */
async function publishDestinationChanged(db: AppDb, destinationId: string): Promise<void> {
  try {
    const rows = await db
      .selectDistinct({ taskId: taskChannels.taskId })
      .from(taskChannels)
      .where(
        and(
          eq(taskChannels.provider, OUTGOING_WEBHOOK_PROVIDER),
          ne(taskChannels.status, "closed"),
          sql`${taskChannels.coordinates}->>'destinationId' = ${destinationId}`,
        ),
      );
    await publishTaskEntitySources(
      db,
      rows.map(({ taskId }) => ({ taskId, sources: ["project_webhook_destinations.name"] })),
    );
  } catch (error) {
    console.warn(
      `[outgoing-webhooks] could not publish a destination change (${
        error instanceof Error ? error.name : "unknown error"
      })`,
    );
  }
}
async function validateUrl(url: string) {
  try {
    await validateOutgoingWebhookUrl(url);
  } catch {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Webhook destination must resolve to public HTTP(S) addresses",
    });
  }
}
/** Never let driver errors containing bound auth/body values escape the write boundary. */
async function writeBoundary<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "webhook_write_failed" });
  }
}
export const outgoingWebhooksRouter = router({
  list: protectedProcedure
    .input(z.strictObject({ projectId: z.string() }))
    .query(async ({ ctx, input }) => {
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const { role } = await assertMemberOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      const admin = role === "owner" || role === "admin";
      const rows = await ctx.db
        .select()
        .from(projectWebhookDestinations)
        .where(
          and(
            eq(projectWebhookDestinations.projectId, project.id),
            eq(projectWebhookDestinations.accountId, project.accountId),
            isNull(projectWebhookDestinations.deletedAt),
          ),
        );
      return {
        destinations: await (async () => {
          if (rows.length === 0) return [];
          const targets = sql.join(
            rows.map(
              (row) =>
                sql`(${row.id}::uuid, ${channelLogicalKey({
                  provider: "outgoing_webhook",
                  kind: "http_webhook",
                  destination: { destinationId: row.id },
                  result: true,
                  triggerOrigin: false,
                })}::text)`,
            ),
            sql`, `,
          );
          const latest = await ctx.db.execute<{
            id: string;
            status: string | null;
            at: string | null;
          }>(sql`
            SELECT targets.id, latest.status,
              CASE latest.status
                WHEN 'sent' THEN COALESCE(latest.sent_at, latest.created_at)
                WHEN 'failed' THEN latest.updated_at
                ELSE latest.created_at
              END AS at
            FROM (VALUES ${targets}) AS targets(id, logical_key)
            LEFT JOIN LATERAL (
              SELECT status, created_at, sent_at, updated_at FROM integration_outbox
              WHERE project_id = ${project.id} AND account_id = ${project.accountId}
                AND destination->>'logicalKey' = targets.logical_key
              ORDER BY created_at DESC, id DESC LIMIT 1
            ) latest ON true
          `);
          const byId = new Map(latest.rows.map((row) => [row.id, row]));
          return rows.map((row) => {
            const last = byId.get(row.id);
            return {
              ...publicDestination(row, admin),
              lastDelivery:
                last?.status && last.at ? { status: last.status, at: new Date(last.at) } : null,
            };
          });
        })(),
        receiverContract: WEBHOOK_RECEIVER_CONTRACT,
      };
    }),
  create: protectedProcedure
    .input(fields.extend({ projectId: z.string() }))
    .mutation(async ({ ctx, input }) =>
      writeBoundary(async () => {
        const project = await authorize(ctx.db, ctx.session.user.id, input.projectId);
        await validateUrl(input.url);
        const id = randomUUID();
        const [row] = await ctx.db
          .insert(projectWebhookDestinations)
          .values({
            id,
            projectId: project.id,
            accountId: project.accountId,
            name: input.name,
            url: input.url,
            enabled: input.enabled,
            createdByUserId: ctx.session.user.id,
            ...authUpdate(id, input.authHeader),
          })
          .returning();
        if (!row) throw new Error("webhook_write_failed");
        return publicDestination(row, true);
      }),
    ),
  update: protectedProcedure
    .input(fields.extend({ id: z.uuid() }))
    .mutation(async ({ ctx, input }) =>
      writeBoundary(async () => {
        const existing = await findDestination(ctx.db, ctx.session.user.id, input.id);
        await validateUrl(input.url);
        const [row] = await ctx.db
          .update(projectWebhookDestinations)
          .set({
            name: input.name,
            url: input.url,
            enabled: input.enabled,
            revision: sql`${projectWebhookDestinations.revision} + 1`,
            updatedAt: new Date(),
            ...authUpdate(input.id, input.authHeader),
          })
          .where(
            and(
              eq(projectWebhookDestinations.id, existing.id),
              isNull(projectWebhookDestinations.deletedAt),
            ),
          )
          .returning();
        if (!row) notFound();
        await publishDestinationChanged(ctx.db, row.id);
        return publicDestination(row, true);
      }),
    ),
  delete: protectedProcedure.input(idInput).mutation(async ({ ctx, input }) =>
    writeBoundary(async () => {
      const row = await findDestination(ctx.db, ctx.session.user.id, input.id);
      await ctx.db
        .update(projectWebhookDestinations)
        .set({
          deletedAt: new Date(),
          updatedAt: new Date(),
          revision: sql`${projectWebhookDestinations.revision} + 1`,
        })
        .where(
          and(
            eq(projectWebhookDestinations.id, row.id),
            isNull(projectWebhookDestinations.deletedAt),
          ),
        );
      return { ok: true };
    }),
  ),
  testSend: protectedProcedure
    .input(
      z.union([
        idInput.extend({ text: z.string().max(16_384).default("unc webhook test") }),
        z.strictObject({
          projectId: z.string(),
          url: z.string().max(8192),
          authHeader: z
            .strictObject({ name: z.string().max(256), value: z.string().max(16_384) })
            .nullable()
            .optional(),
          text: z.string().max(16_384).default("unc webhook test"),
        }),
      ]),
    )
    .mutation(async ({ ctx, input }) => {
      const row =
        "id" in input ? await findDestination(ctx.db, ctx.session.user.id, input.id) : null;
      if ("projectId" in input) await authorize(ctx.db, ctx.session.user.id, input.projectId);
      try {
        const endpoint = row
          ? await ctx.db.transaction((tx) =>
              loadWebhookDispatchDestination(tx, {
                destinationId: row.id,
                projectId: row.projectId,
                accountId: row.accountId,
              }),
            )
          : "url" in input
            ? {
                ...(await validateOutgoingWebhookUrl(input.url)),
                authHeaderName: input.authHeader?.name ?? null,
                authValue: input.authHeader?.value ?? null,
              }
            : null;
        if (!endpoint) notFound();
        if (
          !("refused" in endpoint) &&
          !isValidOutgoingWebhookAuthPair(endpoint.authHeaderName, endpoint.authValue)
        )
          return { ok: false, errorCode: "invalid_configuration" };
        if ("refused" in endpoint) return { ok: false, errorCode: endpoint.refused };
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
          "Idempotency-Key": randomUUID(),
        };
        if (endpoint.authHeaderName && endpoint.authValue)
          headers[endpoint.authHeaderName] = endpoint.authValue;
        const response = await postPinnedWebhook({
          ...endpoint,
          headers,
          body: JSON.stringify({
            event: "message",
            test: true,
            task: null,
            text: input.text,
            idempotencyKey: headers["Idempotency-Key"],
          }),
          signal: AbortSignal.timeout(10_000),
          sensitive: true,
        });
        const outcome = classifyWebhookResponse(response.status, response.retryAfter);
        return "sent" in outcome
          ? { ok: true, status: response.status }
          : {
              ok: false,
              status: response.status,
              errorCode:
                "rejected" in outcome
                  ? outcome.code
                  : "rate_limited" in outcome
                    ? "rate_limited"
                    : "ambiguous",
            };
      } catch (error) {
        const outcome = webhookFailure(error instanceof Error ? error : null);
        return {
          ok: false,
          errorCode:
            "rejected" in outcome ? outcome.code : "not_sent" in outcome ? "not_sent" : "ambiguous",
        };
      }
    }),
});
