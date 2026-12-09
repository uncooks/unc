/** gitlab.com is operator-managed; an incomplete pair never enables a provider. */
export function readGitlabComOAuthCredentials(
  env: Readonly<Record<string, string | undefined>> = process.env,
): { clientId: string; clientSecret: string } | null {
  const clientId = env.GITLAB_COM_OAUTH_CLIENT_ID?.trim();
  const clientSecret = env.GITLAB_COM_OAUTH_CLIENT_SECRET?.trim();
  if (!clientId && !clientSecret) return null;
  if (!clientId || !clientSecret)
    throw new Error(
      "GITLAB_COM_OAUTH_CLIENT_ID and GITLAB_COM_OAUTH_CLIENT_SECRET must be set together",
    );
  return { clientId, clientSecret };
}
