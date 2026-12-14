import { eq } from "drizzle-orm";
import { validateWebhookUrl, isValidCallbackAuthPair } from "@/server/api/webhook-validate";
import { decryptAppSecret } from "@/server/app-secrets/aead";
import { appSecretColumnRef, WEBHOOK_DESTINATION_AUTH_COLUMN } from "@/server/app-secrets/columns";
import { projectWebhookDestinations, projects } from "@/server/db/schema";
import {
  resolveWebhookAddress,
  WebhookTransportError,
  type WebhookAddress,
} from "@/server/network/webhook-transport";
import type { AuthorityRefusal } from "../routing/registry";
import type { Tx } from "@/server/task-state/tx";

export function isValidOutgoingWebhookAuthPair(
  name: string | null | undefined,
  value: string | null | undefined,
): boolean {
  return isValidCallbackAuthPair(name, value) && name?.toLowerCase() !== "content-type";
}

export async function validateOutgoingWebhookUrl(
  raw: string,
): Promise<{ url: URL; address: WebhookAddress }> {
  if (!validateWebhookUrl(raw).ok) throw new WebhookTransportError("ssrf_refused");
  const url = new URL(raw);
  return { url, address: await resolveWebhookAddress(url) };
}

/** Locking this row precedes task/key/channel/outbox locks. Edits take its UPDATE lock. */
export async function readWebhookDestination(
  tx: Tx,
  input: {
    destinationId: string;
    accountId: string;
    projectId: string;
  },
  lock: boolean,
): Promise<AuthorityRefusal | { row: typeof projectWebhookDestinations.$inferSelect }> {
  const query = tx
    .select({ row: projectWebhookDestinations, projectAccountId: projects.accountId })
    .from(projectWebhookDestinations)
    .innerJoin(projects, eq(projects.id, projectWebhookDestinations.projectId))
    .where(eq(projectWebhookDestinations.id, input.destinationId))
    .limit(1);
  const [loaded] = await (lock ? query.for("share", { of: projectWebhookDestinations }) : query);
  if (!loaded || loaded.row.deletedAt) return { refused: "destination_deleted" };
  const { row, projectAccountId } = loaded;
  if (
    row.projectId !== input.projectId ||
    row.accountId !== input.accountId ||
    projectAccountId !== input.accountId
  )
    return { refused: "destination_project_mismatch" };
  if (!row.enabled) return { refused: "destination_disabled" } as const;
  return { row };
}

/** The authoritative FOR SHARE snapshot is the send's linearization point. No cached URL/auth. */
export async function loadWebhookDispatchDestination(
  tx: Tx,
  input: {
    destinationId: string;
    accountId: string;
    projectId: string;
  },
): Promise<
  | AuthorityRefusal
  | {
      url: URL;
      address: WebhookAddress;
      revision: number;
      authHeaderName: string | null;
      authValue: string | null;
    }
> {
  const checked = await readWebhookDestination(tx, input, true);
  if ("refused" in checked) return checked;
  const { row } = checked;
  const endpoint = await validateOutgoingWebhookUrl(row.url);
  let authValue: string | null = null;
  if (row.authHeaderValueEncrypted !== null) {
    try {
      authValue = decryptAppSecret(
        appSecretColumnRef(WEBHOOK_DESTINATION_AUTH_COLUMN, row.id),
        row.authHeaderValueEncrypted,
      );
    } catch {
      return { refused: "invalid_configuration" };
    }
  }
  if (!isValidOutgoingWebhookAuthPair(row.authHeaderName, authValue))
    return { refused: "invalid_configuration" } as const;
  return { ...endpoint, revision: row.revision, authHeaderName: row.authHeaderName, authValue };
}
