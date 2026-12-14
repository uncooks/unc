import { eq } from "drizzle-orm";
import { users } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { authExtensionAccessGate, type AccessGateSurface } from "./extensions";
import { decideAccess } from "./access-gate";
import { readVerifiedForgeOAuth } from "./forge-oauth-context";

type AuthOperation = Extract<AccessGateSurface, { kind: "auth-operation" }>["operation"];

interface CredentialEvidence {
  providerId: string;
  providerAccountId: string;
}

/** The target comes from Better Auth's validated account, session or token, never the request body. */
export async function allowAuthOperation(
  db: AppDbOrTx,
  userId: string,
  operation: AuthOperation,
  credential?: CredentialEvidence,
): Promise<boolean> {
  if (!authExtensionAccessGate()) return true;
  const [target] = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!target) return false;
  const verified = readVerifiedForgeOAuth();
  const oauth =
    verified?.userId === userId &&
    (!credential ||
      (verified.providerId === credential.providerId &&
        verified.providerAccountId === credential.providerAccountId))
      ? verified
      : undefined;
  return (
    (
      await decideAccess({
        db,
        userId,
        surface: {
          kind: "auth-operation",
          operation,
          ...credential,
          ...(oauth ? { oauth } : {}),
        },
      })
    ).kind === "allow"
  );
}
