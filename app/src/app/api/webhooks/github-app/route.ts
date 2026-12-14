import { publicHttpResponse } from "@/server/public-error";
import { getDb } from "@/server/db/client";
import { ensureE2ePgliteBeforeDb } from "@/server/db/e2e-pglite";
import { handleGithubAppWebhook } from "@/server/git/github-app/app-webhook";

/** GitHub App webhook. See `handleGithubAppWebhook`. */
export async function POST(request: Request) {
  return publicHttpResponse(async () => {
    await ensureE2ePgliteBeforeDb();
    return handleGithubAppWebhook(request, { db: getDb() });
  }, "api/webhooks/github-app/route.ts");
}
