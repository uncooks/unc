import type { Metadata } from "next";
import { headers } from "next/headers";
import { SlackReviewEmbed } from "@/components/slack-review-embed";
import {
  SLACK_REVIEW_EXPIRED_COPY,
  SLACK_REVIEW_FAILED_COPY,
  SlackReviewEmbedMessage,
} from "@/components/slack-review-embed-message";
import { EMBED_NONCE_HEADER } from "@/lib/embed-security";
import { getDb } from "@/server/db/client";
import { ensureE2ePgliteBeforeDb } from "@/server/db/e2e-pglite";
import {
  SlackReviewCapabilityError,
  readSlackReviewCapabilityView,
  slackReviewViewJson,
  type SlackReviewViewJson,
} from "@/server/integrations/slack/review-capability";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Review",
  robots: { index: false, follow: false },
};

type Loaded =
  | { kind: "view"; view: SlackReviewViewJson }
  | { kind: "expired" }
  | { kind: "failed" };

/**
 * Load the capability's view straight from the service. Every capability miss
 * is the expired page. Any other failure logs only its class name, never the
 * token or the request, and is the load-failure page.
 */
async function load(token: string): Promise<Loaded> {
  try {
    await ensureE2ePgliteBeforeDb();
    return {
      kind: "view",
      view: slackReviewViewJson(await readSlackReviewCapabilityView(getDb(), token)),
    };
  } catch (error) {
    if (error instanceof SlackReviewCapabilityError && error.code === "capability_invalid") {
      return { kind: "expired" };
    }
    console.error(
      `[slack-review] embed page failed: ${error instanceof Error ? error.name : typeof error}`,
    );
    return { kind: "failed" };
  }
}

/** The Slack Work Object details panel review page. No session, no cookies. */
export default async function SlackReviewEmbedPage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  const { token } = await params;
  const loaded = await load(token);
  if (loaded.kind === "expired")
    return <SlackReviewEmbedMessage text={SLACK_REVIEW_EXPIRED_COPY} />;
  if (loaded.kind === "failed") return <SlackReviewEmbedMessage text={SLACK_REVIEW_FAILED_COPY} />;
  const nonce = (await headers()).get(EMBED_NONCE_HEADER) ?? "";
  return <SlackReviewEmbed token={token} nonce={nonce} initialView={loaded.view} />;
}
