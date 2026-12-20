import { POST } from "@/app/api/webhooks/[projectId]/route";
import { GIT_WEBHOOK_MAX_BODY_BYTES } from "@/server/api/git-webhook-body";
import { encryptAppSecret } from "@/server/app-secrets";
import { accounts, projects, projectGitRemotes, webhookDeliveries } from "@/server/db/schema";
import { WEBHOOK_EVENTS_VERSION } from "@/server/git/hook-policy";
import { legacyOriginId } from "@/server/git/legacy-authority";
import { createHmac, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";

const PROJECT_ID = "project-webhook-limit";
const OWNER = { accountId: "account", projectId: PROJECT_ID };
const REMOTE_ID = legacyOriginId(OWNER);
const SECRET = "webhook-secret";
const URL = `http://localhost/api/webhooks/${PROJECT_ID}`;
const GITHUB = { repository: { id: 7, html_url: "https://github.com/o/r" } };
const GITLAB = { project: { id: 7, web_url: "https://gitlab.example/o/r" } };
let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];

async function seedHook(provider: "github" | "gitlab", secret = SECRET) {
  const origin = provider === "github" ? "https://github.com" : "https://gitlab.example";
  await db.insert(projectGitRemotes).values({
    ...OWNER,
    id: REMOTE_ID,
    name: "origin",
    isDefault: true,
    repoUrl: origin + "/o/r",
    repoUrlKey: new globalThis.URL(origin).hostname + "/o/r",
    defaultBranch: "main",
    gitProvider: provider,
    origin,
    forgeRepoId: "7",
    state: "attached",
    webhookId: "17",
    webhookSecret: encryptAppSecret(
      { table: "project_git_remotes", column: "webhook_secret_ciphertext", rowId: REMOTE_ID },
      secret,
    ),
    webhookCallbackUrl: URL,
    webhookInstalledGeneration: randomUUID(),
    webhookRegistrarKind: "git_pat",
    webhookIntegrationId: "pat",
    webhookCredentialWitness: {
      kind: "git_pat",
      integrationId: "pat",
      lifecycleRevision: 1,
      accessRevision: 1,
      slot: { secretId: "slot", updatedAt: new Date().toISOString(), kid: "kid" },
    },
    webhookEventsVersion: WEBHOOK_EVENTS_VERSION,
  });
}

function jsonPushBodyOfSize(size: number, provider: "github" | "gitlab" = "github"): string {
  const prefix =
    JSON.stringify(provider === "github" ? GITHUB : GITLAB).slice(0, -1) + ',"padding":"';
  const suffix = '"}';
  const paddingSize = size - Buffer.byteLength(prefix) - Buffer.byteLength(suffix);
  if (paddingSize < 0) throw new Error("requested webhook fixture is too small");
  return `${prefix}${"x".repeat(paddingSize)}${suffix}`;
}

function githubRequest(body: string, declaredLength = Buffer.byteLength(body)): Request {
  const signature = createHmac("sha256", SECRET).update(body).digest("hex");
  return new Request(URL, {
    method: "POST",
    headers: {
      "content-length": String(declaredLength),
      "content-type": "application/json",
      "x-github-delivery": "delivery-limit-test",
      "x-github-event": "push",
      "x-hub-signature-256": `sha256=${signature}`,
    },
    body,
  });
}

function gitlabRequest(body: BodyInit, declaredLength?: number): Request {
  const headers = new Headers({
    "content-type": "application/json",
    "x-gitlab-event": "Push Hook",
    "x-gitlab-event-uuid": "delivery-limit-test",
    "x-gitlab-token": SECRET,
  });
  if (declaredLength !== undefined) headers.set("content-length", String(declaredLength));
  return new Request(URL, { method: "POST", headers, body });
}

async function post(request: Request): Promise<Response> {
  return POST(request, { params: Promise.resolve({ projectId: PROJECT_ID }) });
}

async function receipts() {
  return db
    .select({
      scope: webhookDeliveries.scope,
      remoteId: webhookDeliveries.remoteId,
      deliveryId: webhookDeliveries.deliveryId,
      status: webhookDeliveries.status,
    })
    .from(webhookDeliveries);
}

beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
  await db
    .insert(accounts)
    .values({ id: OWNER.accountId, slug: OWNER.accountId, createdAt: new Date() });
  await db
    .insert(projects)
    .values({ id: OWNER.projectId, accountId: OWNER.accountId, slug: OWNER.projectId });
});
afterEach(async () => destroyTestDatabase(pglite));

describe("Git webhook request body limit", () => {
  it("accepts a valid signed GitHub body one byte below the limit", async () => {
    await seedHook("github");
    const body = jsonPushBodyOfSize(GIT_WEBHOOK_MAX_BODY_BYTES - 1);
    const response = await post(githubRequest(body));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "admitted" });
    expect(await receipts()).toEqual([
      { scope: "remote", remoteId: REMOTE_ID, deliveryId: "delivery-limit-test", status: "done" },
    ]);
  });

  it("accepts a valid GitLab body exactly at the limit", async () => {
    await seedHook("gitlab");
    const body = jsonPushBodyOfSize(GIT_WEBHOOK_MAX_BODY_BYTES, "gitlab");
    const response = await post(gitlabRequest(body, Buffer.byteLength(body)));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "admitted" });
    expect(await receipts()).toEqual([
      { scope: "remote", remoteId: REMOTE_ID, deliveryId: "delivery-limit-test", status: "done" },
    ]);
  });

  it("rejects an oversized declared length before reading or downstream work", async () => {
    const request = githubRequest("{}", GIT_WEBHOOK_MAX_BODY_BYTES + 1);
    const signatureWork = vi.spyOn(crypto.subtle, "importKey");
    const parse = vi.spyOn(JSON, "parse");
    const dbRead = vi.spyOn(db, "select");
    try {
      const response = await post(request);

      expect(response.status).toBe(413);
      expect(request.bodyUsed).toBe(false);
      expect(signatureWork).not.toHaveBeenCalled();
      expect(parse).not.toHaveBeenCalled();
      expect(dbRead).not.toHaveBeenCalled();
      expect(await response.json()).toEqual({ status: "webhook payload too large" });
    } finally {
      signatureWork.mockRestore();
      parse.mockRestore();
      dbRead.mockRestore();
    }
  });

  it("rejects a body that lies with an in-range Content-Length", async () => {
    const body = jsonPushBodyOfSize(GIT_WEBHOOK_MAX_BODY_BYTES + 1);
    const request = githubRequest(body, GIT_WEBHOOK_MAX_BODY_BYTES);
    const signatureWork = vi.spyOn(crypto.subtle, "importKey");
    const parse = vi.spyOn(JSON, "parse");
    const dbRead = vi.spyOn(db, "select");
    try {
      const response = await post(request);

      expect(response.status).toBe(413);
      expect(signatureWork).not.toHaveBeenCalled();
      expect(parse).not.toHaveBeenCalled();
      expect(dbRead).not.toHaveBeenCalled();
      expect(await response.json()).toEqual({ status: "webhook payload too large" });
    } finally {
      signatureWork.mockRestore();
      parse.mockRestore();
      dbRead.mockRestore();
    }
  });

  it("cancels a chunked body with no Content-Length as soon as it crosses the cap", async () => {
    let cancelled = false;
    const chunks = [
      new Uint8Array(GIT_WEBHOOK_MAX_BODY_BYTES),
      new Uint8Array([0x78]),
      new Uint8Array([0x79]),
    ];
    let index = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = chunks[index++];
        if (chunk === undefined) controller.close();
        else controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const request = new Request(URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "push",
        "x-hub-signature-256": "sha256=unused",
      },
      body,
      duplex: "half",
    } as RequestInit & { duplex: "half" });
    const signatureWork = vi.spyOn(crypto.subtle, "importKey");
    const parse = vi.spyOn(JSON, "parse");
    const dbRead = vi.spyOn(db, "select");
    try {
      const response = await post(request);

      expect(response.status).toBe(413);
      expect(cancelled).toBe(true);
      expect(signatureWork).not.toHaveBeenCalled();
      expect(parse).not.toHaveBeenCalled();
      expect(dbRead).not.toHaveBeenCalled();
      expect(await response.json()).toEqual({ status: "webhook payload too large" });
    } finally {
      signatureWork.mockRestore();
      parse.mockRestore();
      dbRead.mockRestore();
    }
  });

  it("returns a bounded 400 for malformed JSON after GitLab token verification", async () => {
    await seedHook("gitlab");
    const response = await post(gitlabRequest("{", 1));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ status: "invalid_payload" });
    expect(await receipts()).toEqual([]);
  });
});

// https://docs.gitlab.com/user/project/integrations/webhooks/#delivery-headers
describe("GitLab delivery identity", () => {
  it.each([
    [{ "webhook-id": "message", "idempotency-key": "legacy" }, "message"],
    [{ "idempotency-key": "legacy" }, "legacy"],
    [{}, "delivery-limit-test"],
  ] as const)("selects the documented message identity: %j", async (extra, expected) => {
    await seedHook("gitlab");
    const request = gitlabRequest(JSON.stringify(GITLAB));
    for (const [key, value] of Object.entries(extra)) request.headers.set(key, value);
    request.headers.set("x-github-delivery", "unrelated");
    expect((await post(request)).status).toBe(200);
    expect(await receipts()).toMatchObject([{ deliveryId: expected, remoteId: REMOTE_ID }]);
  });

  it("returns a visible conflict for a changed body under a stored message id", async () => {
    await seedHook("gitlab");
    expect((await post(gitlabRequest(JSON.stringify(GITLAB)))).status).toBe(200);
    const response = await post(gitlabRequest(JSON.stringify({ ...GITLAB, changed: true })));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ status: "conflict" });
    expect(await receipts()).toMatchObject([{ status: "done" }]);
  });
});

// https://docs.gitlab.com/user/project/integrations/webhooks/#signing-tokens
describe("GitLab Standard Webhooks authentication", () => {
  const key = Buffer.from("a-signing-key-with-32-bytes-123456");
  const signingSecret = `whsec_${key.toString("base64")}`;
  const body = JSON.stringify({ ...GITLAB, object_kind: "push", ref: "refs/heads/main" });
  function signedRequest(timestamp = String(Math.floor(Date.now() / 1000))) {
    const id = "message-42";
    const signature = createHmac("sha256", key)
      .update(`${id}.${timestamp}.${body}`)
      .digest("base64");
    return new Request(URL, {
      method: "POST",
      body,
      headers: {
        "content-type": "application/json",
        "x-gitlab-event": "Push Hook",
        "webhook-id": id,
        "webhook-timestamp": timestamp,
        "webhook-signature": `v1,${signature}`,
      },
    });
  }

  it("accepts a valid v1 signature among multiple signatures without a legacy token", async () => {
    await seedHook("gitlab", signingSecret);
    const request = signedRequest();
    request.headers.set(
      "webhook-signature",
      `v2,unsupported v1,invalid ${request.headers.get("webhook-signature") ?? ""}`,
    );
    expect((await post(request)).status).toBe(200);
    const rows = await receipts();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("done");
    expect(rows[0]?.deliveryId).toMatch(/^gitlab-local:[a-f0-9]{64}$/);
  });

  it.each(["webhook-id", "webhook-timestamp", "webhook-signature"])(
    "requires %s",
    async (header) => {
      await seedHook("gitlab", signingSecret);
      const request = signedRequest();
      request.headers.delete(header);
      expect((await post(request)).status).toBe(401);
      expect(await receipts()).toEqual([]);
    },
  );

  it.each([-301, 301, "invalid", "1.5", "9007199254740993"])(
    "rejects stale, future and malformed timestamps: %s",
    async (offset) => {
      await seedHook("gitlab", signingSecret);
      const timestamp =
        typeof offset === "number" ? String(Math.floor(Date.now() / 1000) + offset) : offset;
      expect((await post(signedRequest(timestamp))).status).toBe(401);
      expect(await receipts()).toEqual([]);
    },
  );

  it.each(["id", "timestamp", "body", "signature", "downgrade", "malformed-key"])(
    "rejects %s tampering",
    async (tamper) => {
      await seedHook("gitlab", tamper === "malformed-key" ? "whsec_invalid!" : signingSecret);
      let request = signedRequest();
      if (tamper === "id") request.headers.set("webhook-id", "other");
      if (tamper === "timestamp")
        request.headers.set("webhook-timestamp", String(Math.floor(Date.now() / 1000) - 10));
      if (tamper === "signature") request.headers.set("webhook-signature", "v1,invalid");
      if (tamper === "body")
        request = new Request(URL, { method: "POST", headers: request.headers, body: body + " " });
      if (tamper === "downgrade") {
        request.headers.delete("webhook-signature");
        request.headers.set("x-gitlab-token", signingSecret);
      }
      expect((await post(request)).status).toBe(401);
      expect(await receipts()).toEqual([]);
    },
  );

  it("keeps legacy hooks authenticated and rejects unsigned legacy deliveries", async () => {
    await seedHook("gitlab");
    expect((await post(gitlabRequest(body))).status).toBe(200);
    const request = gitlabRequest(body);
    request.headers.set("x-gitlab-event-uuid", "unsigned-delivery");
    request.headers.delete("x-gitlab-token");
    expect((await post(request)).status).toBe(401);
    expect(await receipts()).toMatchObject([{ deliveryId: "delivery-limit-test" }]);
  });
});
