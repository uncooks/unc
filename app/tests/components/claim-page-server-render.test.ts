import { readFile } from "node:fs/promises";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { invitations, onboardingProgress } from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";

const mocks = vi.hoisted(() => ({
  acceptInvitation: vi.fn(),
  describeClaim: vi.fn(),
  getSession: vi.fn(),
  headers: vi.fn(),
  redirect: vi.fn(),
}));

vi.mock("@/server/integrations/slack/claim", () => ({
  describeClaim: mocks.describeClaim,
}));

vi.mock("@/server/invitations/accept", () => ({
  acceptInvitation: mocks.acceptInvitation,
}));

vi.mock("@/server/auth/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/auth/auth")>();
  return {
    ...actual,
    getAuth: () => ({ api: { getSession: mocks.getSession } }),
  };
});

vi.mock("next/headers", () => ({
  headers: mocks.headers,
}));

vi.mock("next/navigation", () => ({
  redirect: mocks.redirect,
}));

const { default: ClaimPage } = await import("@/app/claim/[token]/page");
const { default: InvitationAcceptPage } = await import("@/app/invitations/[token]/page");
const { default: LoginPage } = await import("@/app/login/page");

const INVITEE_EMAIL = "invitee@example.com";

let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
let userId: string;

const invitationTokens = {
  revoked: crypto.randomUUID(),
  accepted: crypto.randomUUID(),
  nonPending: crypto.randomUUID(),
  expired: crypto.randomUUID(),
  expiredStatus: crypto.randomUUID(),
  pendingMatching: crypto.randomUUID(),
} as const;

beforeAll(async () => {
  ({ db, pglite } = await createTestDatabase());
  const scaffold = await scaffoldTask(db, { withWorker: false });
  userId = scaffold.userId;
  const future = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const base = {
    organizationId: scaffold.accountId,
    email: INVITEE_EMAIL,
    role: "member",
    expiresAt: future,
    inviterId: scaffold.userId,
  };
  await db.insert(invitations).values([
    { ...base, id: invitationTokens.revoked, status: "revoked" },
    { ...base, id: invitationTokens.accepted, status: "accepted" },
    { ...base, id: invitationTokens.nonPending, status: "paused" },
    {
      ...base,
      id: invitationTokens.expired,
      // One pending invitation per (organization, email).
      email: "expired@example.com",
      status: "pending",
      expiresAt: new Date(Date.now() - 1000),
    },
    { ...base, id: invitationTokens.expiredStatus, status: "expired" },
    { ...base, id: invitationTokens.pendingMatching, status: "pending" },
  ]);
});

afterAll(async () => {
  await destroyTestDatabase(pglite);
});

beforeEach(() => {
  mocks.acceptInvitation.mockReset();
  mocks.acceptInvitation.mockResolvedValue({
    accountId: "unused",
    accountSlug: "unused",
    membershipCreated: true,
  });
  mocks.describeClaim.mockReset();
  mocks.getSession.mockReset();
  mocks.getSession.mockResolvedValue(null);
  mocks.headers.mockReset();
  mocks.headers.mockResolvedValue(new Headers());
  mocks.redirect.mockReset();
  mocks.redirect.mockImplementation((destination: string) => {
    throw new Error(`unexpected redirect to ${destination}`);
  });
});

function expectErrorPage(html: string, title: string, description: string): void {
  expect(html).toContain(title);
  expect(html.replaceAll("&#x27;", "'")).toContain(description);
  // `/home`, not `/`: the origin root is the promo site, so "Go home" out of a
  // dead-end claim/invite link has to point at the signed-in landing.
  expect(html).toMatch(/href="\/home"/);
  expect(html).toContain("Go home");
}

describe("claim page ErrorPage server rendering", () => {
  const earlyCases = [
    {
      state: "invalid",
      title: "Link not valid",
      description:
        "This link is invalid or has been removed. Message the bot again to get a fresh one.",
    },
    {
      state: "consumed",
      title: "Link already used",
      description:
        "Each link works once. If you still need to connect your account, message the bot again.",
    },
    {
      state: "expired",
      title: "Link expired",
      description: "Links are valid for 24 hours. Message the bot again to get a fresh one.",
    },
    {
      state: "disabled",
      title: "Self-serve linking is off",
      description:
        "An admin has disabled self-serve account linking for this workspace. Ask them to link your account instead.",
    },
    {
      state: "integration_disabled",
      title: "Slack connection unavailable",
      description:
        "This workspace's Slack connection is disabled. Ask an unc admin to reconnect it and send a fresh link.",
    },
  ] as const;

  for (const testCase of earlyCases) {
    it(`renders ${testCase.state}`, async () => {
      mocks.describeClaim.mockResolvedValue({ state: testCase.state });

      const html = renderToStaticMarkup(
        await ClaimPage({ params: Promise.resolve({ token: `claim-${testCase.state}` }) }),
      );

      expectErrorPage(html, testCase.title, testCase.description);
      expect(mocks.getSession).not.toHaveBeenCalled();
      expect(mocks.headers).not.toHaveBeenCalled();
    });
  }

  it("renders an open claim for the wrong signed-in account", async () => {
    mocks.describeClaim.mockResolvedValue({
      state: "open",
      email: "right@example.com",
      accountId: "account-1",
      accountSlug: "acme",
      externalUserId: "U1",
      workspaceId: "T1",
    });
    mocks.getSession.mockResolvedValue({
      user: { id: "wrong-user", email: "wrong@example.com" },
    });

    const html = renderToStaticMarkup(
      await ClaimPage({ params: Promise.resolve({ token: "claim-wrong-account" }) }),
    );

    expectErrorPage(
      html,
      "Wrong account",
      "This link was sent to right@example.com, but you're signed in as wrong@example.com. Sign out and use the matching account.",
    );
    expect(mocks.headers).toHaveBeenCalledOnce();
    expect(mocks.getSession).toHaveBeenCalledOnce();
  });
});

describe("invitation page ErrorPage server rendering", () => {
  const earlyCases = [
    {
      token: "missing-invitation",
      title: "Invitation not found",
      description: "This invitation link is invalid or has been removed.",
    },
    {
      token: invitationTokens.revoked,
      title: "Invitation revoked",
      description: "This invitation was cancelled by the inviter.",
    },
    {
      token: invitationTokens.accepted,
      title: "Invitation already used",
      description: "This invitation has already been accepted.",
    },
    {
      token: invitationTokens.nonPending,
      title: "Invitation no longer pending",
      description: "Status: paused.",
    },
    {
      token: invitationTokens.expired,
      title: "Invitation expired",
      description: "Ask the inviter to send a fresh invitation.",
    },
    {
      token: invitationTokens.expiredStatus,
      title: "Invitation expired",
      description: "Ask the inviter to send a fresh invitation.",
    },
  ] as const;

  for (const [index, testCase] of earlyCases.entries()) {
    it(`renders ${testCase.title} (case ${String(index)})`, async () => {
      const html = renderToStaticMarkup(
        await InvitationAcceptPage({ params: Promise.resolve({ token: testCase.token }) }),
      );

      expectErrorPage(html, testCase.title, testCase.description);
      expect(mocks.getSession).not.toHaveBeenCalled();
      expect(mocks.headers).not.toHaveBeenCalled();
      expect(mocks.acceptInvitation).not.toHaveBeenCalled();
    });
  }

  it("renders an invitation for the wrong signed-in account", async () => {
    mocks.getSession.mockResolvedValue({
      user: { id: "wrong-user", email: "wrong@example.com" },
    });

    const html = renderToStaticMarkup(
      await InvitationAcceptPage({
        params: Promise.resolve({ token: invitationTokens.pendingMatching }),
      }),
    );

    expectErrorPage(
      html,
      "Wrong account",
      `This invitation is for ${INVITEE_EMAIL}, but you're signed in as wrong@example.com. Sign out and use the matching account.`,
    );
    expect(mocks.getSession).toHaveBeenCalledOnce();
    expect(mocks.acceptInvitation).not.toHaveBeenCalled();
  });

  it("renders a read-only confirmation for the matching signed-in account", async () => {
    mocks.getSession.mockResolvedValue({
      user: { id: "invitee-user", email: INVITEE_EMAIL },
    });

    const result = (await InvitationAcceptPage({
      params: Promise.resolve({ token: invitationTokens.pendingMatching }),
    })) as ReactElement<{
      children: ReactElement<{ token: string; email: string; role: string }>;
    }>;
    const confirmation = result.props.children;

    expect(confirmation.props).toEqual({
      token: invitationTokens.pendingMatching,
      email: INVITEE_EMAIL,
      role: "member",
    });
    expect(mocks.getSession).toHaveBeenCalledOnce();
    expect(mocks.acceptInvitation).not.toHaveBeenCalled();
  });
});

describe("login page with an existing session", () => {
  async function signedInRedirect(next?: string | string[]): Promise<string> {
    mocks.getSession.mockResolvedValue({ user: { id: userId, email: INVITEE_EMAIL } });
    let destination = "";
    mocks.redirect.mockImplementation((to: string) => {
      destination = to;
      throw new Error("NEXT_REDIRECT");
    });
    await expect(
      LoginPage({ searchParams: Promise.resolve(next === undefined ? {} : { next }) }),
    ).rejects.toThrow("NEXT_REDIRECT");
    expect(mocks.redirect).toHaveBeenCalledOnce();
    return destination;
  }

  it("resumes a same-origin next such as the cloud consent page", async () => {
    expect(await signedInRedirect("/oauth/consent?request=abc")).toBe("/oauth/consent?request=abc");
  });

  it.each([
    "https://evil.example/x",
    "//evil.example/x",
    "/.//evil.example/x",
    "/a/..//evil.example/x",
    "/%2e//evil.example/x",
    "/\\evil.example",
  ])("ignores cross-origin next %s", async (next) => {
    expect(await signedInRedirect(next)).toBe("/home");
  });

  it("enters /home without next or with a repeated next", async () => {
    expect(await signedInRedirect()).toBe("/home");
    mocks.redirect.mockReset();
    expect(await signedInRedirect(["/oauth/consent?request=abc", "/home"])).toBe("/home");
  });

  it("prefers a valid next over unfinished onboarding, which stays the fallback", async () => {
    await db.insert(onboardingProgress).values({ userId });
    try {
      expect(await signedInRedirect("/oauth/consent?request=abc")).toBe(
        "/oauth/consent?request=abc",
      );
      mocks.redirect.mockReset();
      expect(await signedInRedirect("//evil.example/x")).toBe("/onboarding");
    } finally {
      await db.delete(onboardingProgress);
    }
  });
});

describe("Server Component button variant boundary", () => {
  it("keeps page styling helpers outside the client module graph", async () => {
    const claimPage = await readFile(
      new URL("../../src/app/claim/[token]/page.tsx", import.meta.url),
      "utf8",
    );
    const invitationPage = await readFile(
      new URL("../../src/app/invitations/[token]/page.tsx", import.meta.url),
      "utf8",
    );
    const serverSafeImport =
      /import\s*{\s*buttonVariants\s*}\s*from\s*["']@\/components\/ui\/button-variants["']/;

    expect({
      claim: serverSafeImport.test(claimPage),
      invitation: serverSafeImport.test(invitationPage),
    }).toEqual({ claim: true, invitation: true });

    const variantsModule = await readFile(
      new URL("../../src/components/ui/button-variants.ts", import.meta.url),
      "utf8",
    );
    expect(variantsModule).not.toMatch(/^\s*["']use client["'];?/m);
  });
});
