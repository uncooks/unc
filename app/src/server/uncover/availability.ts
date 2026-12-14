import { uncCloudClientEnabled } from "@/server/auth/extensions";
import type { UncCloudSettingValue } from "@/server/db/json-types";
import { credentialAccounts } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { dialOutDecision, uncCloudPublicOrigin } from "@/server/unc-cloud/access";
import { cloudCredentialByUser } from "@/server/unc-cloud/credential";
import { isUsableCloudRegistration } from "@/server/unc-cloud/grants";
import {
  readUncCloudSettingsTolerant,
  uncCloudRegistrationBundle,
} from "@/server/unc-cloud/settings";
import { computeUncCloudVisibility, type UncCloudVisibility } from "@/server/unc-cloud/visibility";
import { uncoverTransport } from "./transport";

/** @public Availability before the user's opt-out or the task's read-only policy. */
export type UncoverAvailability = UncCloudVisibility<
  "feature_off" | "not_linked" | "missing_scope" | "reauth_required"
>;

export async function resolveCloudUncoverAvailability({
  db,
  userId,
  settings: suppliedSettings,
}: {
  db: AppDbOrTx;
  userId: string;
  /** Pass a snapshot if the caller also projects instance status from the same row. */
  settings?: UncCloudSettingValue | null;
}): Promise<UncoverAvailability> {
  const publicOrigin = uncCloudPublicOrigin();
  if (!publicOrigin) return { state: "disabled", reason: "public_url" };
  const settings =
    suppliedSettings === undefined
      ? (await readUncCloudSettingsTolerant(db)).settings
      : suppliedSettings;
  const visibility = computeUncCloudVisibility("uncover", {
    clientEnabled: true,
    settings,
    now: new Date(),
    decision: dialOutDecision,
    publicOrigin,
    canCreateRuntime: false,
  });
  if (visibility.state !== "enabled") return visibility;

  const bundle = uncCloudRegistrationBundle(settings);
  if (!isUsableCloudRegistration(bundle)) return { state: "disabled", reason: "not_linked" };
  const [link] = await db
    .select({
      clientId: credentialAccounts.cloudClientId,
      grantId: credentialAccounts.cloudGrantId,
      scopes: credentialAccounts.cloudScopes,
      reauthAt: credentialAccounts.cloudReauthRequiredAt,
    })
    .from(credentialAccounts)
    .where(cloudCredentialByUser(userId))
    .limit(1);
  if (!link || link.clientId !== bundle.client_id || !link.grantId)
    return { state: "disabled", reason: "not_linked" };
  if (!link.scopes?.includes("unc.uncover")) return { state: "disabled", reason: "missing_scope" };
  if (link.reauthAt !== null) return { state: "disabled", reason: "reauth_required" };
  return { state: "enabled" };
}

/** Evaluate the default cloud or in-cluster transport with the same instance dial-out gate. */
export async function resolveUncoverAvailability(
  db: AppDbOrTx,
  userId: string,
  settings?: UncCloudSettingValue | null,
): Promise<UncoverAvailability> {
  const transport = uncoverTransport();
  if (transport.isDefault && !uncCloudClientEnabled()) return { state: "hidden" };
  if (!dialOutDecision("uncover").allowed) return { state: "disabled", reason: "access" };
  if (transport.isDefault && settings !== undefined)
    return resolveCloudUncoverAvailability({ db, userId, settings });
  return transport.availability({ db, userId });
}
