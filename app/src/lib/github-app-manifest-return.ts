const CALLBACK_ERRORS: Record<string, string> = {
  invalid_state:
    "The GitHub round trip expired or started in another session. Start again from GitHub App settings.",
  forbidden: "Only an instance admin can create the GitHub App.",
  env_override: "The GitHub App comes from environment variables; nothing was stored.",
  already_configured: "A GitHub App is already configured. Remove it before creating another.",
  github_exchange_failed:
    "GitHub did not hand over the App credentials. The App may exist on GitHub; delete it there and try again.",
};

/** Callback codes select fixed copy so provider payloads never reach the UI. */
export function githubAppManifestErrorMessage(code: string): string {
  return Object.hasOwn(CALLBACK_ERRORS, code)
    ? (CALLBACK_ERRORS[code] ?? "Creating the GitHub App failed.")
    : "Creating the GitHub App failed.";
}
