import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { members, slackReviewCapabilities } from "@/server/db/schema";
import { GET, OPTIONS as VIEW_OPTIONS } from "@/app/api/embed/slack/result/route";
import { POST, OPTIONS as DECISION_OPTIONS } from "@/app/api/embed/slack/result/decision/route";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { mintReviewToken, seedSlackReviewFixture } from "../helpers/slack-review-capability";
import {
  SlackReviewCapabilityError,
  decideWithSlackReviewCapability,
} from "@/server/integrations/slack/review-capability";

const getAuth = vi.hoisted(() => vi.fn());
vi.mock("@/server/auth/auth", () => ({ getAuth }));
vi.mock("@/server/integrations/slack/review-capability", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/server/integrations/slack/review-capability")>();
  return {
    ...actual,
    decideWithSlackReviewCapability: vi.fn(actual.decideWithSlackReviewCapability),
  };
});

const VIEW_URL = "https://unc.example/api/embed/slack/result";
const DECISION_URL = "https://unc.example/api/embed/slack/result/decision";
const originalOrigin = process.env.UNC_PUBLIC_URL;
let cleanup: (() => Promise<void>) | undefined;
let logged: string[] = [];

beforeEach(() => {
  logged = [];
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: (string | object)[]) => {
      logged.push(
        args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "),
      );
    });
  }
});

afterEach(async () => {
  vi.restoreAllMocks();
  getAuth.mockClear();
  await cleanup?.();
  cleanup = undefined;
  if (originalOrigin === undefined) delete process.env.UNC_PUBLIC_URL;
  else process.env.UNC_PUBLIC_URL = originalOrigin;
});

async function setup() {
  const { db, pglite } = await createTestDatabase();
  cleanup = () => destroyTestDatabase(pglite);
  const fixture = await seedSlackReviewFixture(db);
  const token = await mintReviewToken(db, fixture);
  return { db, fixture, token };
}

function headers(token: string | null, extra: Record<string, string> = {}) {
  return {
    origin: "null",
    ...(token === null ? {} : { authorization: `Bearer ${token}` }),
    ...extra,
  };
}

function view(token: string | null, extra?: Record<string, string>) {
  return GET(new Request(VIEW_URL, { headers: headers(token, extra) }));
}

function decide(token: string | null, body: string | object, extra?: Record<string, string>) {
  return POST(
    new Request(DECISION_URL, {
      method: "POST",
      headers: headers(token, { "content-type": "application/json", ...extra }),
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
}

function expectApiHeaders(response: Response) {
  expect(response.headers.get("vary")).toBe("Origin");
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("access-control-allow-origin")).toBe("null");
  expect(response.headers.get("access-control-allow-credentials")).toBeNull();
}

async function expectError(response: Response, status: number, error: string, token: string) {
  expect(response.status).toBe(status);
  expectApiHeaders(response);
  const text = await response.text();
  expect(text).not.toContain(token);
  expect(JSON.parse(text)).toMatchObject({ error });
}

describe("Slack review capability preflight", () => {
  it("answers both routes without credentials or database work", () => {
    for (const handler of [VIEW_OPTIONS, DECISION_OPTIONS]) {
      const response = handler(
        new Request(VIEW_URL, {
          method: "OPTIONS",
          headers: {
            origin: "null",
            "access-control-request-method": "POST",
            "access-control-request-headers": "authorization, content-type",
          },
        }),
      );
      expect(response.status).toBe(204);
      expectApiHeaders(response);
      expect(response.headers.get("access-control-allow-methods")).toBe("GET, POST, OPTIONS");
      expect(response.headers.get("access-control-allow-headers")).toBe(
        "authorization, content-type",
      );
      expect(response.headers.get("access-control-max-age")).toBe("600");
    }
    const foreign = VIEW_OPTIONS(
      new Request(VIEW_URL, { method: "OPTIONS", headers: { origin: "https://evil.example" } }),
    );
    expect(foreign.headers.get("access-control-allow-origin")).toBeNull();
    expect(foreign.headers.get("vary")).toBe("Origin");
  });
});

describe("Slack review capability GET", () => {
  it("returns review data as JSON for a live handle", async () => {
    const { fixture, token } = await setup();
    const response = await view(token);
    expect(response.status).toBe(200);
    expectApiHeaders(response);
    expect(response.headers.get("content-type")).toMatch(/^application\/json/);
    const body = (await response.json()) as {
      attempt: { state: string };
      items: { type: string }[];
      allowedActions: string[];
    };
    expect(body.attempt.state).toBe("submitted");
    expect(body.items.map((item) => item.type)).toEqual(["document_revision", "document_proposal"]);
    expect(body.allowedActions).toEqual(["accept", "accept_and_publish", "request_changes"]);
    expect(fixture.submitted.attemptId).toBeTruthy();
  });

  it("refuses a missing, unknown, expired or cookie-only credential without reading a session", async () => {
    const { db, token } = await setup();
    await expectError(await view(null), 401, "capability_invalid", token);
    await expectError(
      await view(null, { cookie: "better-auth.session_token=signed-session" }),
      401,
      "capability_invalid",
      token,
    );
    await expectError(await view("B".repeat(43)), 401, "capability_invalid", token);
    await expectError(await view(`${token} extra`), 401, "capability_invalid", token);
    await db.update(slackReviewCapabilities).set({
      createdAt: new Date(Date.now() - 20 * 60_000),
      expiresAt: new Date(Date.now() - 11 * 60_000),
    });
    await expectError(await view(token), 401, "capability_invalid", token);
    expect(getAuth).not.toHaveBeenCalled();
    expect(logged.join("\n")).not.toContain(token);
  });

  it("refuses a handle whose member left the account after mint", async () => {
    const { db, fixture, token } = await setup();
    await db
      .delete(members)
      .where(
        and(
          eq(members.organizationId, fixture.task.accountId),
          eq(members.userId, fixture.task.userId),
        ),
      );
    await expectError(await view(token), 401, "capability_invalid", token);
  });
});

describe("Slack review capability POST", () => {
  it("accepts, replays the same command and refuses a second decision", async () => {
    const { token } = await setup();
    const request = { decision: "accept", commandId: "route-accept" };
    const first = await decide(token, request);
    expect(first.status).toBe(200);
    expectApiHeaders(first);
    expect(await first.json()).toEqual({ outcome: "accepted", replayed: false });
    const retry = await decide(token, request);
    expect(await retry.json()).toEqual({ outcome: "accepted", replayed: true });
    await expectError(
      await decide(token, { decision: "accept", commandId: "route-accept-again" }),
      409,
      "conflict",
      token,
    );
    expect(getAuth).not.toHaveBeenCalled();
    expect(logged.join("\n")).not.toContain(token);
  });

  it("requests changes with a note", async () => {
    const { token } = await setup();
    const response = await decide(token, {
      decision: "request_changes",
      commandId: "route-changes",
      feedback: "Name the reviewer.",
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ outcome: "changes_requested", replayed: false });
  });

  it("answers a decision still owned by a routing worker as a retryable 503", async () => {
    const { token } = await setup();
    const message = "This Result decision is still processing; try again";
    vi.mocked(decideWithSlackReviewCapability).mockRejectedValueOnce(
      new SlackReviewCapabilityError("processing", message),
    );
    const response = await decide(token, { decision: "accept", commandId: "route-processing" });
    expect(response.headers.get("retry-after")).toBe("1");
    await expectError(response.clone(), 503, "processing", token);
    expect(await response.json()).toEqual({ error: "processing", message });
  });

  it("rejects malformed bodies with 400 and oversized bodies with 413", async () => {
    const { token } = await setup();
    const rejected: (string | object)[] = [
      "{not json",
      { decision: "accept", commandId: "c", extra: true },
      { decision: "accept", commandId: "" },
      { decision: "request_changes", commandId: "c" },
      { decision: "request_changes", commandId: "c", feedback: "   " },
      { decision: "request_changes", commandId: "c", feedback: "x".repeat(8193) },
      {
        decision: "request_changes",
        commandId: "c",
        feedback: "Revise.",
        comments: [{ itemId: "01ITEM", field: "body", side: "after", quote: "q", body: "b" }],
      },
    ];
    for (const body of rejected) {
      await expectError(await decide(token, body), 400, "invalid_request", token);
    }
    await expectError(
      await decide(token, "x".repeat(4 * 1024 * 1024 + 1)),
      413,
      "payload_too_large",
      token,
    );
    expect(logged.join("\n")).not.toContain(token);
  });

  it("refuses a decision without a live handle before reading the body", async () => {
    const { token } = await setup();
    await expectError(
      await decide(null, { decision: "accept", commandId: "c" }, { cookie: "session=1" }),
      401,
      "capability_invalid",
      token,
    );
    await expectError(
      await decide("C".repeat(43), "x".repeat(4 * 1024 * 1024 + 1)),
      401,
      "capability_invalid",
      token,
    );
    expect(getAuth).not.toHaveBeenCalled();
  });
});
