import { eq } from "drizzle-orm";
import { decryptAppSecret, encryptAppSecret } from "@/server/app-secrets/aead";
import {
  instanceSettingSecretRef,
  UNC_CLOUD_SECRET_FIELDS,
} from "@/server/app-secrets/instance-settings";
import {
  uncCloudSettingSchema,
  type InstanceSettingValue,
  type UncCloudSettingValue,
} from "@/server/db/json-types";
import { instanceSettings } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { Tx } from "@/server/task-state/tx";

const settingKey = eq(instanceSettings.key, "unc_cloud");

async function selectSettingsRow(db: AppDbOrTx, lock?: "share" | "update") {
  const query = db
    .select({ value: instanceSettings.value })
    .from(instanceSettings)
    .where(settingKey);
  const [row] = await (lock ? query.for(lock) : query);
  return row;
}

async function selectSettings(db: AppDbOrTx, lock?: "share" | "update") {
  const row = await selectSettingsRow(db, lock);
  return row ? uncCloudSettingSchema.parse(row.value) : null;
}

/** Decode stored settings for callers that tolerate an unavailable cloud client. */
export function parseUncCloudSettingsTolerant(value: InstanceSettingValue | undefined): {
  settings: UncCloudSettingValue | null;
  malformed: boolean;
} {
  if (value === undefined) return { settings: null, malformed: false };
  const parsed = uncCloudSettingSchema.safeParse(value);
  return parsed.success
    ? { settings: parsed.data, malformed: false }
    : { settings: null, malformed: true };
}

/** Malformed settings fail closed; query errors propagate. */
export async function readUncCloudSettingsTolerant(db: AppDbOrTx) {
  return parseUncCloudSettingsTolerant((await selectSettingsRow(db))?.value);
}

export function readUncCloudSettings(db: AppDbOrTx): Promise<UncCloudSettingValue | null> {
  return selectSettings(db);
}

/** @public Fences dependent credential operations; obtain before any credential row lock. */
export function lockUncCloudSettingsForShare(tx: Tx): Promise<UncCloudSettingValue | null> {
  return selectSettings(tx, "share");
}

export async function lockUncCloudSettingsForUpdate(tx: Tx): Promise<UncCloudSettingValue> {
  await tx.insert(instanceSettings).values({ key: "unc_cloud", value: {} }).onConflictDoNothing();
  const settings = await selectSettings(tx, "update");
  if (!settings) throw new Error("unc cloud settings are missing");
  return settings;
}

/** Caller holds the settings row FOR UPDATE. */
export async function writeUncCloudSettings(tx: Tx, value: UncCloudSettingValue): Promise<void> {
  await tx
    .update(instanceSettings)
    .set({
      value: uncCloudSettingSchema.parse(value),
      updatedAt: new Date(),
    })
    .where(settingKey);
}

type SecretField = keyof typeof UNC_CLOUD_SECRET_FIELDS;

export function encryptUncCloudSettingSecret(field: SecretField, value: string): string {
  return encryptAppSecret(instanceSettingSecretRef("unc_cloud", field), value);
}

export function decryptUncCloudSettingSecret(field: SecretField, value: string): string {
  return decryptAppSecret(instanceSettingSecretRef("unc_cloud", field), value);
}

type BundleFields =
  | "registration_state"
  | "client_id"
  | SecretField
  | "registration_client_uri"
  | "registered_url"
  | "registered_at";

/** @public The required fields of a committed registration, with optional state metadata. */
export type UncCloudRegistrationBundle = UncCloudSettingValue &
  Required<Pick<UncCloudSettingValue, BundleFields>>;

export function uncCloudRegistrationBundle(
  settings: UncCloudSettingValue | null,
): UncCloudRegistrationBundle | null {
  if (
    !settings?.registration_state ||
    !settings.client_id ||
    !settings.client_secret_enc ||
    !settings.registration_access_token_enc ||
    !settings.registration_client_uri ||
    !settings.registered_url ||
    !settings.registered_at
  )
    return null;
  return {
    ...settings,
    registration_state: settings.registration_state,
    client_id: settings.client_id,
    client_secret_enc: settings.client_secret_enc,
    registration_access_token_enc: settings.registration_access_token_enc,
    registration_client_uri: settings.registration_client_uri,
    registered_url: settings.registered_url,
    registered_at: settings.registered_at,
  };
}
