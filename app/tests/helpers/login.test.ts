import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import superjson from "superjson";
import { postSignedSlack } from "../../e2e/helpers/slack-signed";
import { createTrpcClient } from "../../e2e/helpers/trpc-client";
import { webhookLoop, type BehavioralInbox } from "../../e2e/helpers/behavioral-inbox";
import {
  request as playwrightRequest,
  type APIResponse,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../e2e/harness/server-identity", () => ({
  resolveBaseURL: vi.fn(() => "http://127.0.0.1:24775"),
}));

import { resolveBaseURL } from "../../e2e/harness/server-identity";
import { loginViaApi } from "../../e2e/helpers/login";
import { publishUserSignal } from "../../e2e/helpers/remote-fixtures";

function response(status = 200, body = "{}") {
  return {
    ok: () => status >= 200 && status < 300,
    status: () => status,
    text: () => Promise.resolve(body),
  } as APIResponse;
}

function fixture() {
  const post = vi
    .fn<(url: string, options?: Parameters<Page["request"]["post"]>[1]) => Promise<APIResponse>>()
    .mockResolvedValue(response());
  const request: Pick<Page["request"], "post"> = {
    post: (url, options) => post(url, options),
  };
  const page = { request } as Page;
  return { page, post };
}

const credentials = { email: "member@example.com", password: "password12345" };

interface AuthRequest {
  url: string | undefined;
  origin: string | undefined;
  contentType: string | undefined;
  cookie: string | undefined;
  body: string;
}

/**
 * Runs `loginViaApi` against a real local server: the helper's dedicated
 * request context is redirected there, and the page exposes only
 * `context().addCookies`, so any use of the page's own request pool throws.
 */
async function loginAgainst(
  reply: (request: AuthRequest, response: import("node:http").ServerResponse) => void,
) {
  const requests: AuthRequest[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const observed = {
        url: request.url,
        origin: request.headers.origin,
        contentType: request.headers["content-type"],
        cookie: request.headers.cookie,
        body: Buffer.concat(chunks).toString(),
      };
      requests.push(observed);
      reply(observed, response);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing auth fixture port");
  const newContext = playwrightRequest.newContext.bind(playwrightRequest);
  const disposals: ReturnType<typeof vi.fn>[] = [];
  const contextOptions: Parameters<typeof playwrightRequest.newContext>[0][] = [];
  const spy = vi.spyOn(playwrightRequest, "newContext").mockImplementation(async (options) => {
    contextOptions.push(options);
    const context = await newContext({ ...options, baseURL: `http://127.0.0.1:${address.port}` });
    const dispose = context.dispose.bind(context);
    const disposal = vi.fn(dispose);
    disposals.push(disposal);
    context.dispose = disposal;
    return context;
  });
  const addCookies = vi.fn<BrowserContext["addCookies"]>().mockResolvedValue();
  const browserContext = { addCookies } as Pick<BrowserContext, "addCookies"> as BrowserContext;
  const page = { context: () => browserContext } as Pick<Page, "context"> as Page;
  try {
    const outcome = await loginViaApi(page, credentials).then(
      () => null,
      (error: Error) => error,
    );
    return { outcome, requests, addCookies, disposals, contextOptions };
  } finally {
    spy.mockRestore();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      }),
    );
  }
}

describe("browser API login", () => {
  it("signs in and activates through a dedicated context, then copies its session into the page", async () => {
    const { outcome, requests, addCookies, disposals, contextOptions } = await loginAgainst(
      (request, response) => {
        if (request.url === "/api/auth/sign-in/email")
          response.setHeader(
            "Set-Cookie",
            "better-auth.session_token=fixture-session; Path=/; HttpOnly; SameSite=Lax",
          );
        response.end("{}");
      },
    );
    expect(outcome).toBeNull();
    expect(contextOptions).toEqual([{ baseURL: "http://127.0.0.1:24775" }]);
    expect(requests).toEqual([
      {
        url: "/api/auth/sign-in/email",
        origin: "http://127.0.0.1:24775",
        contentType: "application/json",
        cookie: undefined,
        body: JSON.stringify(credentials),
      },
      {
        url: "/api/account/ensure-active",
        origin: "http://127.0.0.1:24775",
        contentType: "application/json",
        cookie: "better-auth.session_token=fixture-session",
        body: "",
      },
    ]);
    expect(addCookies).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({
        name: "better-auth.session_token",
        value: "fixture-session",
        domain: "127.0.0.1",
        path: "/",
        httpOnly: true,
      }),
    ]);
    expect(disposals).toHaveLength(1);
    expect(disposals[0]).toHaveBeenCalledOnce();
  });

  it("rejects a failed sign-in without trying to activate the account", async () => {
    const { outcome, requests, addCookies, disposals } = await loginAgainst((_, response) => {
      response.writeHead(401).end("Invalid credentials");
    });
    expect(outcome?.message).toContain("sign-in failed: 401 Invalid credentials");
    expect(requests.map((request) => request.url)).toEqual(["/api/auth/sign-in/email"]);
    expect(addCookies).not.toHaveBeenCalled();
    expect(disposals[0]).toHaveBeenCalledOnce();
  });

  it("reports an account activation refusal", async () => {
    const { outcome, requests, addCookies, disposals } = await loginAgainst((request, response) => {
      if (request.url === "/api/account/ensure-active") response.writeHead(403).end("Forbidden");
      else response.end("{}");
    });
    expect(outcome?.message).toContain("ensure-active failed: 403 Forbidden");
    expect(requests.map((request) => request.url)).toEqual([
      "/api/auth/sign-in/email",
      "/api/account/ensure-active",
    ]);
    expect(addCookies).not.toHaveBeenCalled();
    expect(disposals[0]).toHaveBeenCalledOnce();
  });
});

describe("signed Slack API socket lifetime", () => {
  const workspace = {
    signingSecret: "signed-slack-test-secret",
    team: "T_TEST",
    channel: "C_TEST",
    bot: "U_BOT",
    human: "U_HUMAN",
    appId: "A_TEST",
  };
  it.each(["events", "interactivity"] as const)(
    "closes a completed %s socket with original signed bytes",
    async (route) => {
      const { page, post } = fixture();
      const body = route === "events" ? '{"event_id":"exact-once"}' : "payload=exact%20bytes";
      await postSignedSlack(page.request, workspace, "installation", route, body);
      expect(post).toHaveBeenCalledTimes(1);
      const options = post.mock.calls[0]?.[1];
      const headers = options?.headers;
      const timestamp = headers?.["x-slack-request-timestamp"];
      expect(timestamp).toMatch(/^\d+$/);
      const signature = `v0=${createHmac("sha256", workspace.signingSecret).update(`v0:${timestamp}:${body}`).digest("hex")}`;
      expect(post).toHaveBeenCalledWith(`/api/integrations/slack/installation/${route}`, {
        headers: {
          Connection: "close",
          "Content-Type":
            route === "events" ? "application/json" : "application/x-www-form-urlencoded",
          "x-slack-request-timestamp": timestamp,
          "x-slack-signature": signature,
        },
        data: body,
      });
    },
  );
  it("surfaces a transport failure with one signed request attempt", async () => {
    const { page, post } = fixture();
    post.mockRejectedValueOnce(new Error("ECONNRESET"));
    await expect(
      postSignedSlack(page.request, workspace, "installation", "events", "{}"),
    ).rejects.toThrow("ECONNRESET");
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("closes webhook ingress sockets before a signed Slack request shares the context", async () => {
    const observed: {
      socket: object;
      url: string | undefined;
      headers: import("node:http").IncomingHttpHeaders;
      body: string;
    }[] = [];
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        observed.push({
          socket: request.socket,
          url: request.url,
          headers: request.headers,
          body: Buffer.concat(chunks).toString(),
        });
        response.writeHead(request.url === "/api/hooks/w/fixture" ? 202 : 200).end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing ingress fixture port");
    const origin = `http://127.0.0.1:${address.port}`;
    const context = await playwrightRequest.newContext({ baseURL: origin });
    try {
      const inboxFixture: object = {
        projectId: "project",
        workflowId: "workflow",
        runAsUserId: "user",
        slack: {},
        client: {
          loop: {
            create: {
              mutate: vi.fn().mockResolvedValue({
                id: "loop",
                revealOnce: { url: `${origin}/api/hooks/w/fixture`, secret: "issued-secret" },
              }),
            },
          },
        },
      };
      const payload = { title: "Exact alert — bytes", service: "api" };
      const loop = await webhookLoop(inboxFixture as BehavioralInbox, {
        name: "Ingress socket fixture",
        sample: payload,
        config: { title: "Alert {payload.title}", product: "other" },
      });
      expect((await loop.post(context, "first", payload)).status()).toBe(202);
      expect((await loop.post(context, "second", payload, "override-secret")).status()).toBe(202);
      const body = '{"event_id":"exact-after-webhooks"}';
      await postSignedSlack(context, workspace, "installation", "events", body);

      expect(observed).toHaveLength(3);
      expect(new Set(observed.map((entry) => entry.socket)).size).toBe(3);
      for (const entry of observed) expect(entry.headers.connection).toBe("close");
      expect(observed.slice(0, 2)).toMatchObject([
        {
          url: "/api/hooks/w/fixture",
          headers: { "x-inb-secret": "issued-secret", "x-inb-occurrence": "first" },
          body: JSON.stringify(payload),
        },
        {
          url: "/api/hooks/w/fixture",
          headers: { "x-inb-secret": "override-secret", "x-inb-occurrence": "second" },
          body: JSON.stringify(payload),
        },
      ]);
      const signed = observed[2];
      const timestamp = signed?.headers["x-slack-request-timestamp"];
      expect(signed).toMatchObject({
        url: "/api/integrations/slack/installation/events",
        body,
        headers: {
          "x-slack-signature": `v0=${createHmac("sha256", workspace.signingSecret)
            .update(`v0:${String(timestamp)}:${body}`)
            .digest("hex")}`,
        },
      });
    } finally {
      await context.dispose();
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        }),
      );
    }
  });
});

describe("repository fixture write socket lifetime", () => {
  it.each(["success", "reset"] as const)(
    "publishes one authenticated signal on a new socket (%s)",
    async (outcome) => {
      const observed: {
        path: string | undefined;
        method: string | undefined;
        cookie: string | undefined;
        socket: object;
      }[] = [];
      const cookie = "better-auth.session_token=fixture-session";
      const server = createServer({ keepAliveTimeout: 60_000 }, (incoming, response) => {
        observed.push({
          path: incoming.url,
          method: incoming.method,
          cookie: incoming.headers.cookie,
          socket: incoming.socket,
        });
        if (incoming.url === "/prime")
          response.setHeader("Set-Cookie", `${cookie}; Path=/; HttpOnly`);
        incoming.resume().on("end", () => {
          if (incoming.method === "POST" && outcome === "reset") {
            incoming.socket.destroy();
            return;
          }
          response.end(
            JSON.stringify({ result: { data: { json: { published: "projectChanged" } } } }),
          );
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing signal fixture port");
      const origin = `http://127.0.0.1:${address.port}`;
      const pageRequest = await playwrightRequest.newContext({ baseURL: origin });
      const page = {
        request: pageRequest,
        context: () => ({ cookies: async () => (await pageRequest.storageState()).cookies }),
      } as Page;
      try {
        expect((await pageRequest.get("/prime")).ok()).toBe(true);
        expect((await pageRequest.get("/observe")).ok()).toBe(true);
        await vi.mocked(resolveBaseURL).withImplementation(
          () => origin,
          async () => {
            const write = publishUserSignal(page, { kind: "projectChanged", projectId: "fixture" });
            if (outcome === "reset")
              await expect(write).rejects.toThrow(/ECONNRESET|socket hang up/);
            else await write;
          },
        );

        expect(observed.map(({ path, method, cookie }) => ({ path, method, cookie }))).toEqual([
          { path: "/prime", method: "GET", cookie: undefined },
          { path: "/observe", method: "GET", cookie },
          { path: "/api/trpc/e2e.publishUserSignal", method: "POST", cookie },
        ]);
        // The two reads establish that a reusable idle socket exists.
        expect(observed[1]?.socket).toBe(observed[0]?.socket);
        expect(observed[2]?.socket).not.toBe(observed[1]?.socket);
      } finally {
        await pageRequest.dispose();
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) =>
          server.close((error) => {
            if (error) reject(error);
            else resolve();
          }),
        );
      }
    },
  );
});

describe("native fixture RPC socket lifetime", () => {
  it.each([undefined, "fixture-session=exact-cookie"])(
    "closes query and mutation sockets with cookie %s",
    async (cookie) => {
      const requests: {
        connection: string | undefined;
        cookie: string | undefined;
        body: string;
        socket: object;
      }[] = [];
      const server = createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
          requests.push({
            connection: request.headers.connection,
            cookie: request.headers.cookie,
            body: Buffer.concat(chunks).toString(),
            socket: request.socket,
          });
          response.setHeader("Content-Type", "application/json");
          response.end(JSON.stringify([{ result: { data: superjson.serialize([]) } }]));
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Missing fixture RPC port");
        const client = createTrpcClient(`http://127.0.0.1:${address.port}/`, cookie);
        await client.task.list.query({ projectId: "fixture-project" });
        await client.workflow.update.mutate({
          projectId: "fixture-project",
          id: "fixture-workflow",
          name: "Updated",
        });

        expect(requests).toHaveLength(2);
        for (const request of requests) {
          expect(request.connection).toBe("close");
          expect(request.cookie).toBe(cookie);
        }
        expect(requests[0]?.socket).not.toBe(requests[1]?.socket);
        expect(JSON.parse(requests[1]?.body ?? "")).toEqual({
          "0": { json: { projectId: "fixture-project", id: "fixture-workflow", name: "Updated" } },
        });
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) =>
          server.close((error) => {
            if (error) reject(error);
            else resolve();
          }),
        );
      }
    },
  );

  it("surfaces a failed mutation after one fetch attempt", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("ECONNRESET"));
    try {
      const client = createTrpcClient("http://127.0.0.1:24775", "fixture-session=exact-cookie");

      await expect(
        client.workflow.update.mutate({
          projectId: "fixture-project",
          id: "fixture-workflow",
          name: "Updated",
        }),
      ).rejects.toThrow("ECONNRESET");
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      fetch.mockRestore();
    }
  });
});
