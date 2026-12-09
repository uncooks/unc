import type { Metadata } from "next";
import {
  SLACK_EMBED_NOT_FOUND_COPY,
  SlackReviewEmbedMessage,
} from "@/components/slack-review-embed-message";

export const metadata: Metadata = {
  title: "Not found",
  robots: { index: false, follow: false },
};

/** The bare 404 for every `/embed` path that is not a review link. */
export default function EmbedNotFound() {
  return <SlackReviewEmbedMessage text={SLACK_EMBED_NOT_FOUND_COPY} />;
}
