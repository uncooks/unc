export const SLACK_REVIEW_EXPIRED_COPY = "This review link expired. Reopen it from Slack.";
export const SLACK_REVIEW_FAILED_COPY = "This review could not load. Reopen it from Slack.";
export const SLACK_EMBED_NOT_FOUND_COPY = "This page doesn't exist. Reopen the review from Slack.";

/** A plain full-page message for the Slack review embed. No detail about why. */
export function SlackReviewEmbedMessage({ text }: { text: string }) {
  return (
    <main
      className="flex min-h-full flex-1 items-center justify-center bg-content px-6 py-12 text-center text-14 text-t2"
      data-testid="slack-review-message"
    >
      <p>{text}</p>
    </main>
  );
}
