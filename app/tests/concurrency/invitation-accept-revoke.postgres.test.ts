import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST as invitationSignUp } from "@/app/api/invitations/[token]/sign-up/route";
import { resetServerEnvCache } from "@/env/server";
import { getAuth, resetAuthForTests } from "@/server/auth/auth";
import { setTestDb } from "@/server/db/client";
import { invitations, members } from "@/server/db/schema";
import * as email from "@/server/email/outbox";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { signUpAndCreateOrganization } from "../helpers/fixtures";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

const inviteEmail = "invitee@example.test";
const password = "password12345";

describePostgres("invitation acceptance and revocation across independent backends", () => {
  let env: PostgresTestEnv;
  let keeper: PostgresSession;
  let owner: Awaited<ReturnType<typeof signUpAndCreateOrganization>>;
  let inviteId: string;

  beforeEach(async () => {
    env = await createPostgresTestEnv({ label: "invitation_race", schema: { kind: "app" } });
    keeper = await env.session("keeper");
    setTestDb(keeper.db);
    owner = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "owner@example.test",
      password,
      handle: "owner",
      organizationHandle: "acme",
    });
    inviteId = crypto.randomUUID();
    await keeper.db.insert(invitations).values({
      id: inviteId,
      organizationId: owner.organizationId,
      email: inviteEmail,
      role: "member",
      expiresAt: new Date(Date.now() + 86_400_000),
      status: "pending",
      inviterId: owner.userId,
    });
  }, 180_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetServerEnvCache();
    setTestDb(null);
    resetAuthForTests();
    await env.destroy();
  });

  async function caller(headers: Headers, actor: PostgresSession) {
    const ctx = await createTRPCContext(headers);
    ctx.db = actor.db;
    return appRouter.createCaller(ctx);
  }

  async function seedInvitee() {
    return signUpAndCreateOrganization({
      auth: await getAuth(),
      email: inviteEmail,
      password,
      handle: "invitee",
      organizationHandle: "other",
    });
  }

  async function terminalStatus() {
    return env.readCommitted("SELECT status FROM invitations WHERE id = $1", [inviteId]);
  }

  it.each(["accept", "revoke"] as const)(
    "only lets %s win when both callers observe the same pending invitation",
    async (winner) => {
      const acceptor = await env.session("acceptor", { eager: true });
      const revoker = await env.session("revoker", { eager: true });
      const invitee = await seedInvitee();
      const acceptCaller = await caller(invitee.headers, acceptor);
      const revokeCaller = await caller(owner.headers, revoker);
      const accept = () => acceptCaller.invitation.accept({ token: inviteId });
      const revoke = () =>
        revokeCaller.invitation.revoke({
          accountId: owner.organizationId,
          invitationId: inviteId,
        });

      const acceptWins = winner === "accept";
      const first = acceptWins ? acceptor : revoker;
      const second = acceptWins ? revoker : acceptor;

      await keeper.query("BEGIN");
      await keeper.query("SELECT id FROM invitations WHERE id = $1 FOR NO KEY UPDATE", [inviteId]);
      const winningCall = (acceptWins ? accept : revoke)();
      const pending = [Promise.allSettled([winningCall])];
      let losingCall: ReturnType<typeof accept> | ReturnType<typeof revoke>;
      try {
        expect(await env.waitUntilBlocked(first, { operation: winningCall })).toContain(keeper.pid);
        losingCall = (acceptWins ? revoke : accept)();
        pending.push(Promise.allSettled([losingCall]));
        // The second writer queues behind the first. Releasing the keeper
        // only after both block guarantees both have passed the pending read.
        await env.waitUntilBlockedBy([first, second], keeper);
      } finally {
        await keeper.query("COMMIT");
        await Promise.all(pending);
      }

      const status = acceptWins ? "accepted" : "revoked";
      await expect(winningCall).resolves.toEqual(
        acceptWins ? { accountId: owner.organizationId, slug: "acme" } : { revoked: true },
      );
      await expect(losingCall).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: acceptWins
          ? `Invitation ${inviteId} was already accepted`
          : "This invitation was already revoked",
      });
      expect(await terminalStatus()).toEqual([{ status }]);
      expect(
        await env.readCommitted(
          "SELECT role FROM members WHERE organization_id = $1 AND user_id = $2",
          [owner.organizationId, invitee.userId],
        ),
      ).toEqual(acceptWins ? [{ role: "member" }] : []);
    },
  );

  it("reports a concurrent membership insert as a conflict and rolls back the claim", async () => {
    const invitee = await seedInvitee();
    const actor = await env.session("acceptor", { eager: true });
    const acceptor = await caller(invitee.headers, actor);
    const membershipId = crypto.randomUUID();

    await keeper.query("BEGIN");
    await keeper.db.insert(members).values({
      id: membershipId,
      organizationId: owner.organizationId,
      userId: invitee.userId,
      role: "member",
      createdAt: new Date(),
    });
    const accept = acceptor.invitation.accept({ token: inviteId });
    const settled = Promise.allSettled([accept]);
    try {
      expect(await env.waitUntilBlocked(actor, { operation: accept })).toContain(keeper.pid);
    } finally {
      await keeper.query("COMMIT");
      await settled;
    }

    await expect(accept).rejects.toMatchObject({
      code: "CONFLICT",
      message: "You are already a member of acme",
    });
    expect(await terminalStatus()).toEqual([{ status: "pending" }]);
    expect(
      await env.readCommitted(
        "SELECT id FROM members WHERE organization_id = $1 AND user_id = $2",
        [owner.organizationId, invitee.userId],
      ),
    ).toEqual([{ id: membershipId }]);
  });

  it("rolls back invitation signup when a concurrent revoke wins", async () => {
    const actor = await env.session("signup", { eager: true });
    setTestDb(actor.db);
    resetAuthForTests();
    const signIn = vi.spyOn((await getAuth()).api, "signInEmail");

    const committedCounts = () =>
      env.readCommitted(
        `
      SELECT
        (SELECT count(*)::int FROM users WHERE email = $1) AS users,
        (SELECT count(*)::int FROM credential_accounts) AS credentials,
        (SELECT count(*)::int FROM members) AS memberships,
        (SELECT count(*)::int FROM sessions) AS sessions
    `,
        [inviteEmail],
      );
    // The owner is the only seeded principal; global counts also detect
    // orphan rows without joining through a user row that must be absent.
    const before = [{ users: 0, credentials: 1, memberships: 1, sessions: 1 }];
    expect(await committedCounts()).toEqual(before);
    await keeper.query("BEGIN");
    expect(
      await keeper.query(
        "UPDATE invitations SET status = 'revoked' WHERE id = $1 AND status = 'pending' RETURNING status",
        [inviteId],
      ),
    ).toEqual([{ status: "revoked" }]);

    const signup = invitationSignUp(
      new Request(`http://localhost/api/invitations/${inviteId}/sign-up`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ handle: "invitee", password }),
      }),
      { params: Promise.resolve({ token: inviteId }) },
    );
    const settled = Promise.allSettled([signup]);
    try {
      expect(await env.waitUntilBlocked(actor, { operation: signup })).toContain(keeper.pid);
      expect(await terminalStatus()).toEqual([{ status: "pending" }]);
    } finally {
      await keeper.query("COMMIT");
      await settled;
    }

    const response = await signup;
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "This invitation was already revoked" });
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(signIn).not.toHaveBeenCalled();
    expect(await terminalStatus()).toEqual([{ status: "revoked" }]);
    expect(await committedCounts()).toEqual(before);
  });

  it("serializes concurrent invitations for one email into one row and one email", async () => {
    vi.stubEnv("EMAIL_BACKEND", "log");
    vi.stubEnv("EMAIL_FROM", "unc <unc@example.com>");
    resetServerEnvCache();
    const firstActor = await env.session("first-inviter", { eager: true });
    const secondActor = await env.session("second-inviter", { eager: true });
    const first = await caller(owner.headers, firstActor);
    const second = await caller(owner.headers, secondActor);
    const target = "race@example.test";
    const parked = barrier();
    const reached = barrier();
    const enqueue = email.enqueueEmail;
    vi.spyOn(email, "enqueueEmail").mockImplementationOnce(async (...args) => {
      reached.release();
      await parked.wait;
      return enqueue(...args);
    });
    const create = (actor: typeof first) =>
      actor.invitation.create({
        accountId: owner.organizationId,
        identifier: target,
        role: "member",
      });

    // The first create inserts its pending row, then parks before its email.
    const winner = create(first);
    const pending = [Promise.allSettled([winner])];
    let loser: ReturnType<typeof create>;
    try {
      // Surfaces an early failure instead of waiting on a park that never comes.
      await Promise.race([reached.wait, winner]);
      loser = create(second);
      pending.push(Promise.allSettled([loser]));
      expect(await env.waitUntilBlocked(secondActor, { operation: loser })).toContain(
        firstActor.pid,
      );
    } finally {
      parked.release();
      await Promise.all(pending);
    }

    await expect(winner).resolves.toMatchObject({ email: target, emailed: true });
    await expect(loser).rejects.toMatchObject({
      code: "CONFLICT",
      message: `${target} already has a pending invitation to this organization`,
    });
    expect(
      await env.readCommitted(
        "SELECT status FROM invitations WHERE organization_id = $1 AND email = $2",
        [owner.organizationId, target],
      ),
    ).toEqual([{ status: "pending" }]);
    expect(
      await env.readCommitted("SELECT count(*)::int AS n FROM email_outbox WHERE to_address = $1", [
        target,
      ]),
    ).toEqual([{ n: 1 }]);
  });
});
