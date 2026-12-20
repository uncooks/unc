/**
 * UI labels for git providers. Values must stay aligned with `gitProviderEnum` in
 * `@/server/db/schema`.
 */
export const GIT_PROVIDER_VALUES = ["github", "gitlab"] as const;

export type GitProviderValue = (typeof GIT_PROVIDER_VALUES)[number];

export const GIT_PROVIDER_LABELS = {
  github: "GitHub",
  gitlab: "GitLab",
} as const satisfies Record<GitProviderValue, string>;
