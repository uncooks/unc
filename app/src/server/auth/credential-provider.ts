/**
 * The provider id Better Auth uses for email+password accounts.
 */
export const CREDENTIAL_PROVIDER_ID = "credential";

/**
 * Column values every `credential_accounts` row must carry to be resolvable by
 * Better Auth, which identifies an account by `(providerId, accountId)`.
 * `accountId` is the linked user's id. That is what Better Auth's own
 * `linkAccount` writes for the `credential` provider.
 */
export function credentialAccountIdentity(userId: string): {
  accountId: string;
  providerId: string;
} {
  return {
    accountId: userId,
    providerId: CREDENTIAL_PROVIDER_ID,
  };
}
