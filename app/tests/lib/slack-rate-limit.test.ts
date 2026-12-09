import { describe, expect, it } from "vitest";
import { isSlackRateLimitRecent, SLACK_RATE_LIMIT_RECENCY_MS } from "@/lib/slack-rate-limit";

describe("Slack rate-limit recency", () => {
  const now = new Date("2026-08-11T12:00:00.000Z");

  it("includes the exact recency boundary", () => {
    expect(isSlackRateLimitRecent(new Date(now.getTime() - SLACK_RATE_LIMIT_RECENCY_MS), now)).toBe(
      true,
    );
  });

  it("treats an observation one millisecond outside as historical", () => {
    expect(
      isSlackRateLimitRecent(new Date(now.getTime() - SLACK_RATE_LIMIT_RECENCY_MS - 1), now),
    ).toBe(false);
  });
});
