import type { Tx } from "@/server/task-state/tx";
import { accounts, members } from "@/server/db/schema";
import type { KbsTrustAnchor } from "@/server/db/json-types";
import { LocalKbsBroker } from "@/server/kbs/key-broker";

type AccountCustody =
  | { kind: "local" }
  | { kind: "remote"; url: string; trustAnchor: KbsTrustAnchor };

/** Insert an organization in the caller's transaction; null means its slug is taken.
 * Custody configuration, quota and any postcommit remote provisioning are caller-owned.
 */
export async function createAccount(
  tx: Tx,
  { slug, custody, ownerUserId }: { slug: string; custody: AccountCustody; ownerUserId?: string },
): Promise<typeof accounts.$inferSelect | null> {
  const [created] = await tx
    .insert(accounts)
    .values({
      id: crypto.randomUUID(),
      slug,
      createdAt: new Date(),
      ...(custody.kind === "remote"
        ? {
            kbsUrl: custody.url,
            kbsAuthorityType: "trustee" as const,
            kbsTrustAnchor: custody.trustAnchor,
          }
        : {}),
    })
    .onConflictDoNothing({ target: accounts.slug })
    .returning();
  if (!created) return null;

  if (custody.kind === "local") await new LocalKbsBroker(tx).provisionAccount(tx, created.id);
  if (ownerUserId !== undefined) {
    await tx.insert(members).values({
      id: crypto.randomUUID(),
      organizationId: created.id,
      userId: ownerUserId,
      role: "owner",
      createdAt: new Date(),
    });
  }
  return created;
}
