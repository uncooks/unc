import { GIT_PROVIDER_LABELS, type GitProviderValue } from "./git-provider-options";

export function providerLabel(provider: GitProviderValue): string {
  return GIT_PROVIDER_LABELS[provider];
}

function senderLinkUnavailable(provider: GitProviderValue) {
  const label = providerLabel(provider);
  return {
    label,
    cause: `this unc instance can't link ${label} accounts (${label} sign-in isn't configured)`,
    fix: `An instance admin can set up ${provider === "github" ? "the GitHub App" : "GitLab sign-in"}`,
  };
}

export function senderLinkUnavailableLoopCopy(provider: GitProviderValue): string {
  const { label, cause, fix } = senderLinkUnavailable(provider);
  return `Unavailable: ${cause}, so unc can't tell who triggered events from people on ${label}. ${fix} to enable this loop.`;
}

export function senderLinkUnavailableEventCopy(provider: GitProviderValue): string {
  const { label, cause, fix } = senderLinkUnavailable(provider);
  return `Ignored: loops triggered by people on ${label} are disabled because ${cause}. ${fix} to enable them.`;
}
