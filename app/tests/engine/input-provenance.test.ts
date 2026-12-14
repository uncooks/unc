/**
 * W2 — provenance on delivered agent input, at the string level.
 *
 * Two things are pinned here and they pull in opposite directions.
 *
 * The DELIVERY line has to say where a human spoke and when, because the agent
 * receiving it has no other way to know: delivery order is the order the server
 * got around to writing to a PTY, which on a queued input is minutes away from
 * when the person pressed the button.
 *
 * The RESOLUTION must not change at all. It is published verbatim into the
 * customer's Slack thread, and `recordedAnswerIsOurs` recomputes it to decide
 * whether a crashed submission is the one that won — a repair recomputes it
 * WITHOUT provenance, so a resolution carrying a clock could never match.
 */
import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { pendingAgentInputs, todos } from "@/server/db/schema";
import { formatIntegrationInputSource } from "@/server/engine/messages/channels";
import { mcpAskUser } from "@/server/engine/todo-create";
import { answerQuestionAsUser } from "@/server/engine/todos";
import {
  formatAnswerLine,
  formatAnswersLine,
  formatProvenanceClause,
  formatProvenanceTimestamp,
  formatUiUserMessage,
  buildAnswerPayload,
} from "@/server/engine/messages";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { buildMcpSession, scaffoldTask } from "../helpers/fixtures";

// 2026-08-26T14:03:09.482Z — deliberately not on a whole second.
const AT = Date.UTC(2026, 7, 26, 14, 3, 9, 482);
const ISO = "2026-08-26T14:03:09Z";

describe("formatProvenanceTimestamp", () => {
  it("is ISO-8601 UTC to the second", () => {
    expect(formatProvenanceTimestamp(AT)).toBe(ISO);
  });

  it("truncates rather than rounds, so a stamp never reads later than the event", () => {
    expect(formatProvenanceTimestamp(Date.UTC(2026, 7, 26, 14, 3, 9, 999))).toBe(ISO);
  });
});

describe("formatProvenanceClause", () => {
  it("attributes the unc UI input", () => {
    const clause = formatProvenanceClause({ atMs: AT });
    expect(clause).toBe(` via unc UI at ${ISO}`);
    expect(clause).not.toContain("ref_");
  });

  it("is empty when nothing human is behind the answer", () => {
    expect(formatProvenanceClause(undefined)).toBe("");
  });
});

describe("buildAnswerPayload — single question", () => {
  const answered = (answer: string) => ({ kind: "single" as const, answer });

  it("delivers the unc UI shape", () => {
    const { deliveryLine } = buildAnswerPayload(7, answered("eu-west-1"), "user_joe", null, {
      atMs: AT,
    });
    expect(deliveryLine).toBe(`[question #7 answered] by user_joe via unc UI at ${ISO}: eu-west-1`);
    expect(deliveryLine).not.toContain("ref_");
  });

  it("leaves the resolution as the bare answer, with or without provenance", () => {
    const bare = buildAnswerPayload(7, answered("eu-west-1"), "user_joe", null);
    expect(
      buildAnswerPayload(7, answered("eu-west-1"), "user_joe", null, { atMs: AT }).resolution,
    ).toBe(bare.resolution);
    expect(bare.resolution).toBe("eu-west-1");
  });

  it("keeps the blocker reference ahead of the provenance clause", () => {
    const { deliveryLine } = buildAnswerPayload(7, answered("yes"), "user_joe", 3, {
      atMs: AT,
    });
    expect(deliveryLine).toBe(
      `[question #7 answered] by user_joe (re: blocker #3) via unc UI at ${ISO}: yes`,
    );
  });
});

describe("buildAnswerPayload — multi-question", () => {
  const answered = {
    kind: "multi" as const,
    pairs: [
      { question: "Which region?", answer: "eu-west-1" },
      { question: "Ship today?", answer: "no" },
    ],
  };
  const body = "1. Which region?: eu-west-1\n2. Ship today?: no";

  it("puts the clause on the header line only", () => {
    const { deliveryLine } = buildAnswerPayload(7, answered, "user_joe", null, {
      atMs: AT,
    });
    expect(deliveryLine).toBe(`[question #7 answered] by user_joe via unc UI at ${ISO}:\n${body}`);
  });

  /** The persisted resolution stays independent of the human attribution. */
  it("keeps the resolution byte-identical to the no-provenance build", () => {
    const bare = buildAnswerPayload(7, answered, "user_joe", null);
    const stamped = buildAnswerPayload(7, answered, "user_joe", null, {
      atMs: AT,
    });
    expect(bare.deliveryLine).toBe(bare.resolution);
    expect(stamped.resolution).toBe(bare.resolution);
    expect(stamped.resolution).toBe(`[question #7 answered] by user_joe:\n${body}`);
    expect(stamped.resolution).not.toContain(ISO);
    expect(stamped.deliveryLine).not.toBe(stamped.resolution);
  });

  it("truncates a long question in the body", () => {
    const long = "x".repeat(60);
    const { resolution } = buildAnswerPayload(
      2,
      {
        kind: "multi",
        pairs: [
          { question: long, answer: "1" },
          { question: "b", answer: "2" },
        ],
      },
      "user_joe",
      null,
      { atMs: AT },
    );
    expect(resolution).toBe(
      `[question #2 answered] by user_joe:\n1. ${"x".repeat(50)}…: 1\n2. b: 2`,
    );
  });
});

describe("formatAnswerLine / formatAnswersLine without provenance", () => {
  it("carry no provenance clause for an agent's own answer", () => {
    expect(formatAnswerLine("worker_1", null, 4, "done")).toBe(
      "[question #4 answered] by worker_1: done",
    );
    expect(formatAnswersLine("worker_1", null, 4, "1. a: b")).toBe(
      "[question #4 answered] by worker_1:\n1. a: b",
    );
  });
});

describe("formatUiUserMessage", () => {
  it("attributes the input with one timestamp", () => {
    expect(formatUiUserMessage("user_joe", "keep going", AT)).toBe(
      `Message from user_joe via unc UI at ${ISO}:\nkeep going`,
    );
  });

  it("puts the Result review note before the header", () => {
    expect(formatUiUserMessage("user_joe", "keep going", AT, { resultReview: true })).toBe(
      "Your submitted Result is in review. This message did not reopen execution, and answering it does not affect the review. " +
        "Changing the submitted Result's frozen inputs (for example, a new commit on its branch) invalidates it and reopens execution; then resubmit with `submit_result`.\n" +
        `Message from user_joe via unc UI at ${ISO}:\nkeep going`,
    );
  });
});

/* ————————————————————————————————————————————————————————————————————— */
/*  (d) — the same answer, through the web UI                             */
/* ————————————————————————————————————————————————————————————————————— */

describe("an ask_user answered in the unc UI", () => {
  beforeEach(() => {
    process.env.VITEST = "true";
  });

  it("delivers the surface and the clock, and records the bare answer", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const q = await mcpAskUser(db, buildMcpSession(s, "coordinator"), {
        user: "testuser",
        questions: [{ content: "Ship it?" }],
      });
      await answerQuestionAsUser(db, {
        todoId: q.todoId,
        answers: ["go with A"],
        userWire: "user_testuser",
        taskId: s.taskId,
        provenance: { atMs: AT },
      });

      const [queued] = await db
        .select()
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.taskId, s.taskId),
            eq(pendingAgentInputs.targetAgentId, s.coordinator.id),
          ),
        );
      expect(queued?.payload).toBe(
        `[question #${String(q.id)} answered] by user_testuser via unc UI at ${ISO}: go with A`,
      );
      expect(queued?.payload).not.toContain("ref_");

      // The recorded resolution is untouched by any of it.
      const [row] = await db.select().from(todos).where(eq(todos.id, q.todoId));
      expect(row?.resolution).toBe("go with A");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("formatIntegrationInputSource", () => {
  const channelId = "dbcae012-7d25-43cd-becb-ccf12b46ddcc";
  const marker = " [owner-only channel; task content is visible to project members]";
  const closedSuffix =
    "; it is no longer one of this task's channels, so post_to_channel cannot reach it.";
  it.each([
    {
      sender: { kind: "member" as const, handle: "user_joe" },
      provider: "github",
      subject: "Message from user_joe",
      outside: "Message from user_joe via github",
    },
    {
      sender: { kind: "bot" as const },
      provider: "slack",
      subject: "Message from a slack bot",
      outside: "Message from a slack bot via slack",
    },
    {
      sender: { kind: "event" as const, eventType: "github.ci" },
      provider: "github",
      subject: "Event github.ci",
      outside: "Event github.ci",
    },
    {
      sender: { kind: "event" as const, eventType: "webhook.request" },
      provider: "webhook",
      subject: "Event webhook.request",
      outside: "Event webhook.request",
    },
    {
      sender: { kind: "event" as const, eventType: "schedule.tick" },
      provider: "schedule",
      subject: "Event schedule.tick",
      outside: "Event schedule.tick",
    },
  ])(
    "renders public, private, closed and missing arrivals for $subject",
    ({ sender, provider, subject, outside }) => {
      for (const [ownerOnly, privacy] of [
        [false, ""],
        [true, marker],
      ] as const) {
        expect(
          formatIntegrationInputSource({
            sender,
            provider,
            arrival: { channelId, closed: false },
            ownerOnly,
          }),
        ).toBe(`${subject} on channel ${channelId}${privacy}.`);
        expect(
          formatIntegrationInputSource({
            sender,
            provider,
            arrival: { channelId, closed: true },
            ownerOnly,
          }),
        ).toBe(`${subject} on closed channel ${channelId}${privacy}${closedSuffix}`);
        expect(formatIntegrationInputSource({ sender, provider, arrival: null, ownerOnly })).toBe(
          `${outside}, outside this task's channels${privacy}.`,
        );
      }
    },
  );
});
