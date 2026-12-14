import { githubAppConnectPath } from "@/server/git/github-app/install";
import type { AppDb } from "@/server/db/client";
import { githubOutcomeSchema } from "@/lib/onboarding";
import { readOnboarding, recordGithubOutcome } from "./progress";

export async function onboardingGithubReturn(
  db: AppDb,
  userId: string | undefined,
  path: string,
  step: "create" | "install",
  accountId?: string,
) {
  if (!userId || (await readOnboarding(db, userId))?.step !== "git") return path;
  const params = new URL(path, "http://local").searchParams;
  const code =
    step === "create"
      ? params.get("created") === "1"
        ? "created"
        : params.get("error")
      : params.get("githubApp");
  const parsed = githubOutcomeSchema.safeParse({
    step: code === "link_required" || code === "link_reauth" ? "link" : step,
    code,
  });
  if (parsed.success) await recordGithubOutcome(db, userId, parsed.data, accountId);
  return "/onboarding";
}

/** Rejected callbacks carry display guidance without writing onboarding progress. */
export async function onboardingGithubRejectedReturn(
  db: AppDb,
  userId: string | undefined,
  path: string,
  step: "create" | "install",
) {
  const params = new URL(path, "http://local").searchParams;
  const code = params.get(step === "create" ? "error" : "githubApp");
  if (code !== "invalid_state" || !userId) return path;
  if ((await readOnboarding(db, userId))?.step !== "git") return path;
  return `/onboarding?githubNotice=${step}_expired`;
}

/** Uncorrelated returns only carry display hints and leave progress unchanged. */
export async function onboardingGithubConnectReturn(
  db: AppDb,
  userId: string | undefined,
  path: string,
) {
  const params = new URL(path, "http://local").searchParams;
  if (!userId || params.get("githubApp") !== "connect") return path;
  if ((await readOnboarding(db, userId))?.step !== "git") return path;
  return githubAppConnectPath(params.get("installationId"), "/onboarding");
}
