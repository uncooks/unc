import { publicHttpResponse } from "@/server/public-error";
import { getDb } from "@/server/db/client";
import { ensureE2ePgliteBeforeDb } from "@/server/db/e2e-pglite";
import { getRepositoryRoot } from "@/server/trpc/repository-root";
import { handleGithubAppWebhook } from "@/server/git/github-app/app-webhook";

/** GitHub App webhook. See `handleGithubAppWebhook`. */
export async function POST(request: Request) {
  return publicHttpResponse(async () => {
    await ensureE2ePgliteBeforeDb();
    const db = getDb();
    return handleGithubAppWebhook(request, {
      db,
      receiveInstallation: getRepositoryRoot(db).machine.installation,
    });
  }, "api/webhooks/github-app/route.ts");
}
