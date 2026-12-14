import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { uncCloudClientEnabled } from "@/server/auth/extensions";
import { assertInstanceAdmin, isInstanceAdmin } from "@/server/auth/instance-admin";
import type { AppDb } from "@/server/db/client";
import { credentialAccounts } from "@/server/db/schema";
import { assertAdminOfAccount, assertMemberOfAccount } from "@/server/trpc/access";
import { protectedProcedure, router } from "@/server/trpc/init";
import { dialOutDecision, uncCloudPublicOrigin } from "@/server/unc-cloud/access";
import { requestCapabilitiesRefresh } from "@/server/unc-cloud/capabilities";
import {
  assertUncCloudClientEnabled,
  uncCloudClientFetch,
  UncCloudClientDisabledError,
} from "@/server/unc-cloud/client-fetch";
import { cloudCredentialByUser } from "@/server/unc-cloud/credential";
import { DialOutDeniedError } from "@/server/unc-cloud/fetch";
import { UncCloudUnavailableError } from "@/server/unc-cloud/grants";
import { UNC_CLOUD_PATHS, uncCloudBillingResponseSchema } from "@/server/unc-cloud/protocol";
import {
  ensureRegistration,
  reregister,
  UncCloudRegistrationInProgressError,
} from "@/server/unc-cloud/registration";
import {
  readUncCloudSettings,
  readUncCloudSettingsTolerant,
  uncCloudRegistrationBundle,
} from "@/server/unc-cloud/settings";
import { resolveUncoverAvailability } from "@/server/uncover/availability";
import { computeUncCloudVisibility, type UncCloudVisibility } from "@/server/unc-cloud/visibility";
import {
  getUncCloudAccessToken,
  unlinkUncCloud,
  UncCloudLinkMissingError,
  UncCloudReauthRequiredError,
} from "@/server/unc-cloud/user-token";

const accountIdSchema = z.string().min(1);
const prepareLinkInput = z
  .strictObject({
    reason: z.enum(["account", "runtimes", "uncover"]),
    accountId: accountIdSchema.optional(),
  })
  .refine((input) => input.reason !== "runtimes" || input.accountId !== undefined, {
    path: ["accountId"],
    message: "An organization is required for cloud runtimes",
  });

const hidden: UncCloudVisibility = { state: "hidden" };

async function readLinkSummary(db: AppDb, userId: string) {
  const [link] = await db
    .select({
      orgSlug: credentialAccounts.cloudOrgSlug,
      scopes: credentialAccounts.cloudScopes,
      reauthAt: credentialAccounts.cloudReauthRequiredAt,
    })
    .from(credentialAccounts)
    .where(cloudCredentialByUser(userId));
  return link?.orgSlug
    ? {
        orgSlug: link.orgSlug,
        scopes: link.scopes ?? [],
        reauthRequired: link.reauthAt !== null,
      }
    : null;
}

const cloudProcedure = protectedProcedure.use(async ({ next }) => {
  try {
    assertUncCloudClientEnabled();
    const result = await next();
    if (!result.ok && result.error.cause instanceof UncCloudClientDisabledError)
      throw new TRPCError({ code: "NOT_FOUND" });
    return result;
  } catch (error) {
    if (error instanceof UncCloudClientDisabledError) throw new TRPCError({ code: "NOT_FOUND" });
    throw error;
  }
});

const cloudAdminProcedure = cloudProcedure.use(async ({ ctx, next }) => {
  await assertInstanceAdmin(ctx.db, ctx.session.user);
  return next();
});

export const uncCloudRouter = router({
  status: protectedProcedure
    .input(z.strictObject({ accountId: accountIdSchema.optional() }).optional())
    .query(async ({ ctx, input }) => {
      const user = ctx.session.user;
      if (!uncCloudClientEnabled()) {
        const uncover = await resolveUncoverAvailability(ctx.db, user.id, null);
        return { account: hidden, runtimes: hidden, link: null, uncover, uncoverLink: hidden };
      }
      const membership = input?.accountId
        ? await assertMemberOfAccount(ctx.db, user.id, input.accountId)
        : null;
      const canCreateRuntime = membership?.role === "admin" || membership?.role === "owner";
      if (
        dialOutDecision("any").allowed &&
        (canCreateRuntime || (await isInstanceAdmin(ctx.db, user)))
      )
        await requestCapabilitiesRefresh(ctx.db);
      const { settings } = await readUncCloudSettingsTolerant(ctx.db);
      const facts = {
        clientEnabled: true,
        settings,
        now: new Date(),
        decision: dialOutDecision,
        publicOrigin: uncCloudPublicOrigin(),
        canCreateRuntime,
      };
      const account = computeUncCloudVisibility("account", facts);
      const runtimes = membership ? computeUncCloudVisibility("runtimes", facts) : hidden;
      const uncoverLink = computeUncCloudVisibility("uncover", facts);
      const uncover = await resolveUncoverAvailability(ctx.db, user.id, settings);
      return {
        account,
        runtimes,
        link: await readLinkSummary(ctx.db, user.id),
        uncover,
        uncoverLink,
      };
    }),

  prepareLink: cloudProcedure.input(prepareLinkInput).mutation(async ({ ctx, input }) => {
    const { accountId, reason } = input;
    if (reason === "runtimes") {
      if (!accountId) throw new TRPCError({ code: "BAD_REQUEST" });
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, accountId);
    }
    const settings =
      reason === "uncover"
        ? (await readUncCloudSettingsTolerant(ctx.db)).settings
        : await readUncCloudSettings(ctx.db);
    const facts = {
      clientEnabled: true,
      settings,
      now: new Date(),
      decision: dialOutDecision,
      publicOrigin: uncCloudPublicOrigin(),
      canCreateRuntime: true,
    };
    const visibility =
      reason === "uncover"
        ? computeUncCloudVisibility("uncover", facts)
        : computeUncCloudVisibility(reason, facts);
    if (visibility.state === "hidden") return { ready: false, reason: "unavailable" } as const;
    if (visibility.state === "disabled")
      return { ready: false, reason: visibility.reason } as const;

    const result = await ensureRegistration(ctx.db);
    return result.state === "active"
      ? ({ ready: true } as const)
      : ({ ready: false, reason: result.state } as const);
  }),

  billing: cloudProcedure
    .input(z.strictObject({ accountId: accountIdSchema }))
    .query(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      await assertAdminOfAccount(ctx.db, userId, input.accountId);
      if (!dialOutDecision("runtimes").allowed)
        throw new TRPCError({ code: "FORBIDDEN", message: "Turned off on this instance" });
      const link = await readLinkSummary(ctx.db, userId);
      if (!link?.scopes.includes("unc.runtimes"))
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Link your unc cloud account for cloud runtimes",
        });
      if (link.reauthRequired)
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Reconnect your unc cloud account",
        });
      try {
        const token = await getUncCloudAccessToken(userId, ctx.db);
        const response = await uncCloudClientFetch("runtimes", UNC_CLOUD_PATHS.billing, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (response.status === 403) {
          await response.body?.cancel();
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "You need admin or owner in your unc cloud org",
          });
        }
        if (response.status !== 200) {
          await response.body?.cancel();
          throw new TRPCError({ code: "BAD_GATEWAY", message: "Could not load unc cloud billing" });
        }
        return uncCloudBillingResponseSchema.parse(await response.json());
      } catch (error) {
        if (error instanceof TRPCError || error instanceof UncCloudClientDisabledError) throw error;
        if (
          error instanceof UncCloudReauthRequiredError ||
          error instanceof UncCloudLinkMissingError
        )
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "Reconnect your unc cloud account",
          });
        if (error instanceof DialOutDeniedError)
          throw new TRPCError({ code: "FORBIDDEN", message: "Turned off on this instance" });
        if (error instanceof UncCloudUnavailableError)
          throw new TRPCError({ code: "BAD_GATEWAY", message: error.message });
        throw new TRPCError({ code: "BAD_GATEWAY", message: "Could not load unc cloud billing" });
      }
    }),

  unlink: cloudProcedure.mutation(async ({ ctx }) => {
    try {
      await unlinkUncCloud(ctx.session.user.id, ctx.db);
    } catch (error) {
      if (error instanceof UncCloudUnavailableError)
        throw new TRPCError({ code: "BAD_GATEWAY", message: error.message });
      throw error;
    }
    return { ok: true } as const;
  }),

  admin: router({
    status: cloudAdminProcedure.query(async ({ ctx }) => {
      const settings = await readUncCloudSettings(ctx.db);
      const bundle = uncCloudRegistrationBundle(settings);
      return {
        registrationState: bundle?.registration_state ?? null,
        invalidReason: settings?.registration_invalid_reason ?? null,
        capabilitiesFetchedAt: settings?.capabilities_fetched_at ?? null,
        features: settings?.capabilities?.features ?? null,
        canRefresh: dialOutDecision("any").allowed,
        canReregister: dialOutDecision("account").allowed && uncCloudPublicOrigin() !== null,
      };
    }),
    refreshCapabilities: cloudAdminProcedure.mutation(async ({ ctx }) => ({
      scheduled: await requestCapabilitiesRefresh(ctx.db),
    })),
    reregister: cloudAdminProcedure.mutation(async ({ ctx }) => {
      try {
        const result = await reregister(ctx.db);
        return { state: result.state };
      } catch (error) {
        if (error instanceof UncCloudClientDisabledError) throw error;
        if (error instanceof UncCloudRegistrationInProgressError)
          throw new TRPCError({ code: "CONFLICT", message: "registration in progress" });
        if (error instanceof DialOutDeniedError)
          throw new TRPCError({ code: "FORBIDDEN", message: "Turned off on this instance" });
        throw new TRPCError({
          code: "BAD_GATEWAY",
          message: "Could not re-register with unc cloud",
        });
      }
    }),
  }),
});
