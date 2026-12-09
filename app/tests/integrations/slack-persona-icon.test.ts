import { eq } from "drizzle-orm";
import { beforeEach, afterEach, describe, expect, it } from "vitest";
import { roles } from "@/server/db/schema";
import { GET } from "@/app/api/roles/[roleId]/avatar/[variant]/route";
import { ROLE_AVATAR_RENDER_GENERATION } from "@/lib/role-avatar";
import { deriveSlackOutboxPersona } from "@/server/integrations/slack/outbox-render";
import { clearSlackSelfIdentityCache } from "@/server/integrations/slack/echo";
import { resetRoleAvatarPngCacheForTests } from "@/server/role-avatar-png";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
const ORIGIN = "https://unc.example.com";

let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"] | undefined;
let s: ScaffoldResult;
const originalOrigin = process.env.UNC_PUBLIC_URL;

beforeEach(async () => {
  await destroyTestDatabase(pglite);
  ({ db, pglite } = await createTestDatabase());
  s = await scaffoldTask(db);
  process.env.UNC_PUBLIC_URL = ORIGIN;
  clearSlackSelfIdentityCache();
  resetRoleAvatarPngCacheForTests();
});

afterEach(async () => {
  if (originalOrigin === undefined) delete process.env.UNC_PUBLIC_URL;
  else process.env.UNC_PUBLIC_URL = originalOrigin;
  await destroyTestDatabase(pglite);
  pglite = undefined;
});

describe("derivePersona icon_url", () => {
  it("derives the icon from the role's own id and stored variant, and re-derives it when the variant moves", async () => {
    await db.update(roles).set({ avatarVariant: 17 }).where(eq(roles.id, s.coordinatorRoleId));

    const persona = await deriveSlackOutboxPersona(db, s.coordinator.id, s.taskId);
    expect(persona.username).toBe("coordinator");
    expect(persona.icon_url).toBe(
      `${ORIGIN}/api/roles/${s.coordinatorRoleId}/avatar/17-r${String(ROLE_AVATAR_RENDER_GENERATION)}.png`,
    );

    // The path key is load-bearing: Slack caches per URL, so an avatar edit
    // that did not move the URL would never reach the workspace.
    await db.update(roles).set({ avatarVariant: 18 }).where(eq(roles.id, s.coordinatorRoleId));
    expect((await deriveSlackOutboxPersona(db, s.coordinator.id, s.taskId)).icon_url).toBe(
      `${ORIGIN}/api/roles/${s.coordinatorRoleId}/avatar/18-r${String(ROLE_AVATAR_RENDER_GENERATION)}.png`,
    );

    // Two roles in the same task get two different faces — the id half of the
    // seed, not the variant, is what separates them at variant 0.
    expect((await deriveSlackOutboxPersona(db, s.worker?.id ?? 0, s.taskId)).icon_url).toBe(
      `${ORIGIN}/api/roles/${s.workerRoleId}/avatar/0-r${String(ROLE_AVATAR_RENDER_GENERATION)}.png`,
    );
  });

  it("uses the role's uploaded image when it has one", async () => {
    const imageId = crypto.randomUUID();
    await db
      .update(roles)
      .set({ avatarVariant: 17, avatarImage: `/api/images/${imageId}.png` })
      .where(eq(roles.id, s.coordinatorRoleId));
    process.env.UNC_PUBLIC_URL = `${ORIGIN}/`;
    expect((await deriveSlackOutboxPersona(db, s.coordinator.id, s.taskId)).icon_url).toBe(
      `${ORIGIN}/api/images/${imageId}.png`,
    );
  });

  it("emits a URL the public route actually serves", async () => {
    const url = new URL(
      (await deriveSlackOutboxPersona(db, s.coordinator.id, s.taskId)).icon_url ?? "",
    );
    const [, , , roleId, , variant] = url.pathname.split("/");

    const res = await GET(new Request(url), {
      params: Promise.resolve({ roleId: roleId ?? "", variant: variant ?? "" }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(
      Buffer.from(await res.arrayBuffer())
        .subarray(0, 8)
        .toString("hex"),
    ).toBe("89504e470d0a1a0a");
  });

  it("normalizes trailing slashes, and omits unusable external origins", async () => {
    // A user-written trailing slash must not produce `https://x//api/...`:
    // that is a different URL to Slack's per-URL icon cache and to any CDN.
    process.env.UNC_PUBLIC_URL = `${ORIGIN}/`;
    expect((await deriveSlackOutboxPersona(db, s.coordinator.id, s.taskId)).icon_url).toBe(
      `${ORIGIN}/api/roles/${s.coordinatorRoleId}/avatar/0-r${String(ROLE_AVATAR_RENDER_GENERATION)}.png`,
    );

    // Loopback / unset / unparseable: no icon at all, rather than one Slack can
    // only fail on. The username — the whole W9 behaviour — is untouched.
    for (const origin of [
      "http://localhost:3000",
      "http://api.localhost.:3000",
      "http://127.255.255.255:3000",
      "http://[::ffff:127.0.0.1]:3000",
      "http://0.0.0.0:3000",
      "http://[::]:3000",
      "ftp://public.example",
      "https://user@public.example",
      "https://public.example/path?query=1#fragment",
      "",
      "not-a-url",
    ]) {
      process.env.UNC_PUBLIC_URL = origin;
      const persona = await deriveSlackOutboxPersona(db, s.coordinator.id, s.taskId);
      expect(`${origin} → ${String(persona.icon_url)}`).toBe(`${origin} → undefined`);
      expect(persona.username).toBe("coordinator");
    }

    delete process.env.UNC_PUBLIC_URL;
    expect(
      (await deriveSlackOutboxPersona(db, s.coordinator.id, s.taskId)).icon_url,
    ).toBeUndefined();
  });
  it("carries the agent role persona through core outbox delivery", async () => {
    const f = await createSlackCoreOffers(db);
    try {
      await f.offer("breakout", f.channel.id, "on it");
      await f.drain();
      const post = f.client
        .callsTo("chat.postMessage")
        .find((call) => JSON.stringify(call.args).includes("on it"));
      expect(post?.args).toMatchObject({
        username: "coordinator",
        icon_url:
          ORIGIN +
          "/api/roles/" +
          f.agent.roleId +
          "/avatar/0-r" +
          String(ROLE_AVATAR_RENDER_GENERATION) +
          ".png",
      });
    } finally {
      f.dispose();
    }
  });
});

import { createSlackCoreOffers } from "../helpers/slack-core";
