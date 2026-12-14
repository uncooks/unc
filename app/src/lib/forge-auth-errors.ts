/** Callback query parameters select fixed copy; provider descriptions stay private. */
export function forgeSignInErrorMessage(
  code: string | null,
  provider: string | null,
): string | null {
  if (!code) return null;
  if (["signup_disabled", "no_linked_user", "account_not_linked"].includes(code)) {
    if (provider === "github")
      return "No unc user is linked to this GitHub account. Sign in to unc and link it in Profile settings. If you don’t have an account, ask an admin for an invitation.";
    if (provider === "gitlab" || provider === "gitlab-self-hosted")
      return "No unc user is linked to this GitLab account. Sign in to unc and link it in Profile settings. If you don’t have an account, ask an admin for an invitation.";
  }
  return "Sign-in could not be completed. Try again.";
}

/** Copy for the session refusals shared by every `linkedAccounts` mutation, or null for other codes. */
export function linkedAccountSessionErrorMessage(code: string): string | null {
  if (code === "missing_session_cookie")
    return "This request carried no session cookie. Sign in again.";
  if (code === "invalid_session") return "Your session is no longer valid. Sign in again.";
  if (code === "auth_refused") return "The auth service refused this change for your session.";
  return null;
}

export function linkedAccountErrorMessage(code: string, providerId?: string): string {
  if (code === "last_sign_in_method")
    return "This is your only way to sign in. Link another account or set a password first.";
  if (code === "SESSION_NOT_FRESH") return "Sign in again to unlink this account.";
  if (code === "linked_account_not_found")
    return `${providerId ?? "This provider"} is not linked to your account.`;
  return (
    linkedAccountSessionErrorMessage(code) ?? "The linked account could not be changed. Try again."
  );
}
