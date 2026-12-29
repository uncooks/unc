import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  externalIdentities,
  externalIdentityClaims,
  members,
  slackInstallationSecrets,
  users,
} from "@/server/db/schema";
import { issueAdminClaimToken } from "@/server/integrations/slack/claim";
import { flattenSlackBindingContext, type SlackUser } from "@/server/integrations/slack/client";
import { loadSlackBindingContext } from "@/server/integrations/slack/access";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { createFakeSlackClient, type FakeSlackClient } from "../helpers/fake-slack";
import { scaffoldTask } from "../helpers/fixtures";
import { seedSlackIntegration } from "../helpers/slack";

const CLAIM_EMAIL = "newcomer@corp.example";

/**
 * The route reaches Slack through `defaultAccountSlackClientFactory` — claims
 * are installation-scoped, not binding-scoped — so the fake is swapped in at
 * the module boundary and pointed at a per-test client. Both factories are
 * replaced: stubbing only the binding-scoped one lets a real `auth.test` reach
 * slack.com and the route answers 500.
 */
let currentClient: FakeSlackClient;

vi.mock("@/server/integrations/slack/client", async () => {
  const actual = await vi.importActual<typeof import("@/server/integrations/slack/client")>(
    "@/server/integrations/slack/client",
  );
  return {
    ...actual,
    defaultSlackClientFactory: () => currentClient,
    defaultAccountSlackClientFactory: () => currentClient,
  };
});

const { POST: claimSignUp } = await import("@/app/api/claim/[token]/sign-up/route");

function slackMember(overrides: Partial<SlackUser> = {}): SlackUser {
  return {
    id: "U1",
    team_id: "T1",
    name: "newcomer",
    profile: { display_name: "newcomer", email: CLAIM_EMAIL },
    ...overrides,
  };
}

async function seedClaim(db: TestDb): Promise<{ token: string; accountId: string }> {
  const s = await scaffoldTask(db, { withWorker: false });
  const { binding } = await seedSlackIntegration(db, s);
  const context = await loadSlackBindingContext(db, {
    bindingId: binding.id,
    projectId: s.projectId,
  });
  if (!context) throw new Error("fixture: Slack binding context not found");
  currentClient = createFakeSlackClient({ users: { U1: slackMember() } });
  await issueAdminClaimToken(db, {
    integration: flattenSlackBindingContext(context),
    slackUser: slackMember(),
    authTest: { user_id: "U_BOT", team_id: "T1" },
    client: currentClient,
  });
  const dm = currentClient.callsTo("chat.postMessage").at(-1);
  const match = /\/claim\/([A-Za-z0-9_-]+)/.exec(JSON.stringify(dm?.args ?? ""));
  if (!match?.[1]) throw new Error("no claim token in DM");
  return { token: match[1], accountId: s.accountId };
}

function request(token: string): [Request, { params: Promise<{ token: string }> }] {
  return [
    new Request(`http://localhost/api/claim/${token}/sign-up`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: "password12345", handle: "newcomer" }),
    }),
    { params: Promise.resolve({ token }) },
  ];
}

beforeEach(() => {
  process.env.UNC_PUBLIC_URL = "https://unc.test";
  vi.clearAllMocks();
});

describe("POST /api/claim/[token]/sign-up", () => {
  it("creates the account from the CLAIM's email, joins, and binds", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { token, accountId } = await seedClaim(db);

      const res = await claimSignUp(...request(token));
      expect(res.status).toBe(200);

      const [user] = await db.select().from(users).where(eq(users.email, CLAIM_EMAIL)).limit(1);
      expect(user).toBeDefined();
      const [membership] = await db
        .select()
        .from(members)
        .where(eq(members.userId, user?.id ?? ""))
        .limit(1);
      expect(membership?.organizationId).toBe(accountId);
      expect(membership?.role).toBe("member");
      const [identity] = await db.select().from(externalIdentities).limit(1);
      expect(identity?.provenance).toBe("self_serve_claim");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  /**
   * Ordering regression. `manualSignUp` commits in its own transaction, so a
   * redemption that can still fail must be pre-flighted BEFORE the account
   * exists — otherwise a flipped toggle (or a guest downgrade, or a Slack
   * outage) leaves a verified unc account carrying this person's email under a
   * password the submitter chose, which then absorbs any later invitation to
   * that address. Nothing about that state is recoverable by retrying.
   */
  it("creates NO user when self-serve was switched off after the DM went out", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { token } = await seedClaim(db);
      await db.update(slackInstallationSecrets).set({ selfServeClaimEnabled: false });

      const res = await claimSignUp(...request(token));
      expect(res.status).toBe(400);

      expect(await db.select().from(users).where(eq(users.email, CLAIM_EMAIL))).toHaveLength(0);
      expect(await db.select().from(externalIdentities)).toHaveLength(0);
      const [claim] = await db.select().from(externalIdentityClaims).limit(1);
      expect(claim?.consumedAt).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("creates NO user when the Slack account became a guest", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { token } = await seedClaim(db);
      currentClient.setUser(slackMember({ is_restricted: true }));

      const res = await claimSignUp(...request(token));
      expect(res.status).toBe(403);
      expect(await db.select().from(users).where(eq(users.email, CLAIM_EMAIL))).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses when an unc account already holds the claim email", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { token } = await seedClaim(db);
      await db
        .insert(users)
        .values({ id: crypto.randomUUID(), name: "existing", email: CLAIM_EMAIL });

      const res = await claimSignUp(...request(token));
      expect(res.status).toBe(409);
      expect((await res.json()) as { error?: string }).toEqual({
        error: "already_user",
        message: `An account for ${CLAIM_EMAIL} already exists; sign in to claim this Slack identity`,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses an allowlisted instance-admin email and creates no user", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { token } = await seedClaim(db);
      vi.stubEnv("UNC_INSTANCE_ADMIN_EMAILS", `ops@corp.example, ${CLAIM_EMAIL.toUpperCase()}`);

      const res = await claimSignUp(...request(token));
      expect(res.status).toBe(403);
      expect((await res.json()) as { error?: string }).toEqual({
        error: "instance_admin_email",
        message: `${CLAIM_EMAIL} is an instance admin email; an instance admin must create this account`,
      });
      expect(await db.select().from(users).where(eq(users.email, CLAIM_EMAIL))).toHaveLength(0);
    } finally {
      vi.unstubAllEnvs();
      await destroyTestDatabase(pglite);
    }
  });
});
