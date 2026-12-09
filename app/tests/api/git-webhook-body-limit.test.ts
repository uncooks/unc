import { encryptAppSecret } from "@/server/app-secrets";
import { WebhookDeliveryConflictError } from "@/server/git/webhook-deliveries";
import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getDb: vi.fn(),
  ingest: vi.fn(),
  setAttribute: vi.fn(),
}));

vi.mock("@/server/db/client", () => ({ getDb: mocks.getDb, closeProdPool: vi.fn() }));
vi.mock("@/server/git/webhook-ingest", () => ({ ingestProjectWebhook: mocks.ingest }));
vi.mock("@/server/tracing", () => ({
  withSpan: vi.fn(
    async (
      _name: string,
      _attributes: Record<string, string>,
      work: (span: { setAttribute: typeof mocks.setAttribute }) => Promise<Response>,
    ) => work({ setAttribute: mocks.setAttribute }),
  ),
}));

import { POST } from "@/app/api/webhooks/[projectId]/route";
import { GIT_WEBHOOK_MAX_BODY_BYTES } from "@/server/api/git-webhook-body";

const PROJECT_ID = "project-webhook-limit";
const SECRET = "webhook-secret";
const URL = `http://localhost/api/webhooks/${PROJECT_ID}`;

function fakeDb(secret = SECRET) {
  const limit = vi.fn().mockResolvedValue([
    {
      id: PROJECT_ID,
      webhookSecret: encryptAppSecret(
        { table: "projects", column: "webhook_secret_ciphertext", rowId: PROJECT_ID },
        secret,
      ),
      gitProvider: "github",
      repoUrl: "https://github.com/o/r",
      forgeRepoId: null,
      accountId: "account",
    },
  ]);
  return {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({ limit })),
      })),
    })),
  };
}

function jsonPushBodyOfSize(size: number): string {
  const prefix = '{"ref":"refs/heads/main","padding":"';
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

function expectNoDbOrEngineWork(): void {
  expect(mocks.getDb).not.toHaveBeenCalled();
  for (const mock of [mocks.ingest]) {
    expect(mock).not.toHaveBeenCalled();
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getDb.mockReturnValue(fakeDb());
  mocks.ingest.mockResolvedValue({ outcome: "done" });
});

describe("Git webhook request body limit", () => {
  it("accepts a valid signed GitHub body one byte below the limit", async () => {
    const body = jsonPushBodyOfSize(GIT_WEBHOOK_MAX_BODY_BYTES - 1);
    const response = await post(githubRequest(body));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(mocks.getDb).toHaveBeenCalledOnce();
    expect(mocks.ingest).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ route: "project", deliveryId: "delivery-limit-test" }),
    );
  });

  it("accepts a valid GitLab body exactly at the limit", async () => {
    const body = jsonPushBodyOfSize(GIT_WEBHOOK_MAX_BODY_BYTES);
    const response = await post(gitlabRequest(body, Buffer.byteLength(body)));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(mocks.getDb).toHaveBeenCalledOnce();
    expect(mocks.ingest).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ route: "project", deliveryId: "delivery-limit-test" }),
    );
  });

  it("rejects an oversized declared length before reading or downstream work", async () => {
    const request = githubRequest("{}", GIT_WEBHOOK_MAX_BODY_BYTES + 1);
    const signatureWork = vi.spyOn(crypto.subtle, "importKey");
    const parse = vi.spyOn(JSON, "parse");
    try {
      const response = await post(request);

      expect(response.status).toBe(413);
      expect(request.bodyUsed).toBe(false);
      expect(signatureWork).not.toHaveBeenCalled();
      expect(parse).not.toHaveBeenCalled();
      expectNoDbOrEngineWork();
      expect(await response.json()).toEqual({ error: "webhook payload too large" });
    } finally {
      signatureWork.mockRestore();
      parse.mockRestore();
    }
  });

  it("rejects a body that lies with an in-range Content-Length", async () => {
    const body = jsonPushBodyOfSize(GIT_WEBHOOK_MAX_BODY_BYTES + 1);
    const request = githubRequest(body, GIT_WEBHOOK_MAX_BODY_BYTES);
    const signatureWork = vi.spyOn(crypto.subtle, "importKey");
    const parse = vi.spyOn(JSON, "parse");
    try {
      const response = await post(request);

      expect(response.status).toBe(413);
      expect(signatureWork).not.toHaveBeenCalled();
      expect(parse).not.toHaveBeenCalled();
      expectNoDbOrEngineWork();
      expect(await response.json()).toEqual({ error: "webhook payload too large" });
    } finally {
      signatureWork.mockRestore();
      parse.mockRestore();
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
    try {
      const response = await post(request);

      expect(response.status).toBe(413);
      expect(cancelled).toBe(true);
      expect(signatureWork).not.toHaveBeenCalled();
      expect(parse).not.toHaveBeenCalled();
      expectNoDbOrEngineWork();
      expect(await response.json()).toEqual({ error: "webhook payload too large" });
    } finally {
      signatureWork.mockRestore();
      parse.mockRestore();
    }
  });

  it("returns a bounded 400 for malformed JSON after GitLab token verification", async () => {
    const response = await post(gitlabRequest("{", 1));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid webhook payload" });
    expect(mocks.getDb).toHaveBeenCalledOnce();
    expect(mocks.ingest).not.toHaveBeenCalled();
  });
});

// https://docs.gitlab.com/user/project/integrations/webhooks/#delivery-headers
describe("GitLab delivery identity", () => {
  it.each([
    [{ "webhook-id": "message", "idempotency-key": "legacy" }, "message"],
    [{ "idempotency-key": "legacy" }, "legacy"],
    [{}, "delivery-limit-test"],
  ] as const)("selects the documented message identity: %j", async (extra, expected) => {
    const request = gitlabRequest('{"object_kind":"push"}');
    for (const [key, value] of Object.entries(extra)) request.headers.set(key, value);
    request.headers.set("x-github-delivery", "unrelated");
    expect((await post(request)).status).toBe(200);
    expect(mocks.ingest).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ deliveryId: expected }),
    );
  });

  it("returns a visible conflict for a changed body under a stored message id", async () => {
    mocks.ingest.mockRejectedValue(new WebhookDeliveryConflictError());
    const response = await post(gitlabRequest("{}"));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: "Webhook delivery id conflicts with a different event or body",
    });
  });
});

// https://docs.gitlab.com/user/project/integrations/webhooks/#signing-tokens
describe("GitLab Standard Webhooks authentication", () => {
  const key = Buffer.from("a-signing-key-with-32-bytes-123456");
  const signingSecret = `whsec_${key.toString("base64")}`;
  const body = '{"object_kind":"push","ref":"refs/heads/main","project":{"id":7}}';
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
    mocks.getDb.mockReturnValue(fakeDb(signingSecret));
    const request = signedRequest();
    request.headers.set(
      "webhook-signature",
      `v2,unsupported v1,invalid ${request.headers.get("webhook-signature") ?? ""}`,
    );
    expect((await post(request)).status).toBe(200);
    expect(mocks.ingest).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        deliveryId: "message-42",
        payload: { object_kind: "push", ref: "refs/heads/main", project: { id: 7 } },
      }),
    );
  });

  it.each(["webhook-id", "webhook-timestamp", "webhook-signature"])(
    "requires %s",
    async (header) => {
      mocks.getDb.mockReturnValue(fakeDb(signingSecret));
      const request = signedRequest();
      request.headers.delete(header);
      expect((await post(request)).status).toBe(401);
      expect(mocks.ingest).not.toHaveBeenCalled();
    },
  );

  it.each([-301, 301, "invalid", "1.5", "9007199254740993"])(
    "rejects stale, future and malformed timestamps: %s",
    async (offset) => {
      mocks.getDb.mockReturnValue(fakeDb(signingSecret));
      const timestamp =
        typeof offset === "number" ? String(Math.floor(Date.now() / 1000) + offset) : offset;
      expect((await post(signedRequest(timestamp))).status).toBe(401);
      expect(mocks.ingest).not.toHaveBeenCalled();
    },
  );

  it.each(["id", "timestamp", "body", "signature", "downgrade", "malformed-key"])(
    "rejects %s tampering",
    async (tamper) => {
      mocks.getDb.mockReturnValue(
        fakeDb(tamper === "malformed-key" ? "whsec_invalid!" : signingSecret),
      );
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
      expect(mocks.ingest).not.toHaveBeenCalled();
    },
  );

  it("keeps legacy hooks authenticated and rejects unsigned legacy deliveries", async () => {
    expect((await post(gitlabRequest(body))).status).toBe(200);
    mocks.ingest.mockClear();
    const request = gitlabRequest(body);
    request.headers.delete("x-gitlab-token");
    expect((await post(request)).status).toBe(401);
    expect(mocks.ingest).not.toHaveBeenCalled();
  });
});
