import { z } from "zod";
import type { SealedSecretInput } from "./sealed-secret";
import { PROJECT_DESCRIPTION_MAX } from "./project-description";
import { PROJECT_SLUG_MAX } from "./slug-regex";

/** Only HTTP repository metadata belongs in durable onboarding state. */
export function safeOnboardingRepositoryUrl(value: string): string {
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" && url.protocol !== "http:") return "";
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.href;
  } catch {
    return "";
  }
}

export const onboardingSourcesSchema = z
  .object({
    github: z.boolean(),
    gitlab: z.boolean(),
    pat: z.boolean(),
  })
  .strict();
const onboardingDraftFields = z
  .object({
    substep: z.enum(["repository", "branch"]),
    source: z.enum(["github", "gitlab", "pat"]),
    integrationId: z.string().max(128),
    connectRepository: z.boolean(),
    slug: z.string().max(PROJECT_SLUG_MAX),
    description: z.string().max(PROJECT_DESCRIPTION_MAX),
    repoUrl: z.string().max(2048).transform(safeOnboardingRepositoryUrl),
    defaultBranch: z.string().max(256),
    gitProvider: z.enum(["github", "gitlab"]),
    playbookIds: z.array(z.string().max(64)).max(20),
    defaultKinds: z.boolean(),
    memoryEnabled: z.boolean(),
  })
  .strict();
const fields = onboardingDraftFields.shape;
export const onboardingDraftSchema = onboardingDraftFields.extend({
  substep: fields.substep.default("repository"),
  source: fields.source.default("pat"),
  integrationId: fields.integrationId.default(""),
  connectRepository: fields.connectRepository.default(true),
  slug: fields.slug.default(""),
  description: fields.description.default(""),
  repoUrl: fields.repoUrl.default(""),
  defaultBranch: fields.defaultBranch.default("main"),
  gitProvider: fields.gitProvider.default("github"),
  playbookIds: fields.playbookIds.default([]),
  defaultKinds: fields.defaultKinds.default(true),
  memoryEnabled: fields.memoryEnabled.default(true),
});
/** A patch does not supply defaults for omitted fields. */
export const onboardingDraftPatchSchema = onboardingDraftFields.partial();
export const onboardingIntentSchema = z
  .object({ revision: z.number().int().nonnegative() })
  .strict();
export const githubOutcomeSchema = z
  .object({
    step: z.enum(["create", "link", "install"]),
    linkFailed: z.boolean().optional(),
    code: z.enum([
      "created",
      "invalid_state",
      "forbidden",
      "env_override",
      "already_configured",
      "github_exchange_failed",
      "installed",
      "install_requested",
      "linked",
      "link_failed",
      "not_configured",
      "invalid_installation",
      "link_required",
      "link_reauth",
      "installation_not_accessible",
      "verification_failed",
      "bound_elsewhere",
      "sync_conflict",
    ]),
  })
  .strict();
/** Browser-only sealed token; never part of durable onboarding state. */
export type OnboardingStagedToken = SealedSecretInput & { origin: string };

export type OnboardingSources = z.infer<typeof onboardingSourcesSchema>;
export type OnboardingDraft = z.infer<typeof onboardingDraftSchema>;
export type OnboardingDraftPatch = z.infer<typeof onboardingDraftPatchSchema>;
export type GithubOutcome = z.infer<typeof githubOutcomeSchema>;
export type OnboardingIntent = z.infer<typeof onboardingIntentSchema>;
export const EMPTY_ONBOARDING_DRAFT = onboardingDraftSchema.parse({});

/** Only expiry notices can be supplied by an onboarding URL. */
export function onboardingGithubExpiryStep(value: string | null): "create" | "install" | null {
  if (value === "create_expired") return "create";
  if (value === "install_expired") return "install";
  return null;
}
