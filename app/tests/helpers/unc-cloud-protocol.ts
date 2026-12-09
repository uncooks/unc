import { once } from "node:events";
import { readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { expect, vi } from "vitest";
import { z } from "zod";
import { resetServerEnvCache } from "@/env/server";
import { GET as proveInstance } from "@/app/api/unc-cloud/v1/instance/route";
import { getAuth, resetAuthForTests } from "@/server/auth/auth";
import { handleUncCloudCallback } from "@/server/unc-cloud/callback";
import { UNC_CLOUD_PATHS } from "@/server/unc-cloud/protocol";
import { createFakeGitLabCertificateAuthority } from "../../e2e/helpers/fake-gitlab";
import {
  FAKE_UNC_CLOUD_IDENTITY_COOKIE,
  startFakeUncCloud,
} from "../../e2e/helpers/fake-unc-cloud";
import { must } from "./assert";

export const cloudProvider = "unc_cloud";
export const cloudOwner = { id: "remote-owner", slug: "remote-alpha", role: "owner" };
export const cloudMember = { id: "remote-member", slug: "remote-beta", role: "member" };
export const cloudIdentity = {
  sub: "remote-user",
  email: "remote@example.test",
  orgs: [cloudOwner, cloudMember],
  consentOrgId: cloudOwner.id,
};
type Identity = Parameters<
  Awaited<ReturnType<typeof startFakeUncCloud>>["control"]["scriptIdentity"]
>[0];

export async function startCloudProtocolFixture() {
  const ca = createFakeGitLabCertificateAuthority();
  const previousCAs = getCACertificates("default");
  const close: (() => Promise<void>)[] = [];
  const proofs: { origin: string; status: number }[] = [];
  const unavailableProofs = new Set<string>();

  async function startProofListener() {
    const server = createServer((req, res) => {
      const origin = `http://127.0.0.1:${String(req.socket.localPort)}`;
      const url = new URL(req.url ?? "/", origin);
      if (url.pathname !== UNC_CLOUD_PATHS.proof) {
        res.writeHead(404).end();
        return;
      }
      if (unavailableProofs.has(origin)) {
        proofs.push({ origin, status: 503 });
        res.writeHead(503).end();
        return;
      }
      void (async () => {
        const reply = await proveInstance(new Request(url));
        proofs.push({ origin, status: reply.status });
        res.writeHead(reply.status, Object.fromEntries(reply.headers));
        res.end(await reply.text());
      })().catch(() => {
        res.writeHead(500).end();
      });
    });
    close.push(
      () =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => {
            if (error) reject(error);
            else resolve();
          });
          server.closeAllConnections();
        }),
    );
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No proof listener");
    return `http://127.0.0.1:${String(address.port)}`;
  }

  async function shutdown() {
    try {
      const results = await Promise.allSettled(close.map((cleanup) => cleanup()));
      const failure = results.find((result) => result.status === "rejected");
      if (failure)
        throw new Error("Could not close cloud protocol fixtures", { cause: failure.reason });
    } finally {
      setDefaultCACertificates(previousCAs);
      rmSync(ca.directory, { recursive: true, force: true });
    }
  }

  try {
    setDefaultCACertificates([...previousCAs, readFileSync(ca.certificatePath, "utf8")]);
    const a = await startProofListener();
    const b = await startProofListener();
    const fake = await startFakeUncCloud(ca.directory);
    close.push(() => fake.close());
    let publicOrigin = a;

    function boot(origin = a, access = "all", mode: "pglite" | "postgres" = "pglite") {
      publicOrigin = origin;
      vi.stubEnv("E2E_DB", mode);
      vi.stubEnv("UNC_CLOUD_URL", fake.origin);
      vi.stubEnv("UNC_PUBLIC_URL", origin);
      vi.stubEnv("UNC_CLOUD_ACCESS", access);
      vi.stubEnv("DO_NOT_TRACK", undefined);
      resetServerEnvCache();
      resetAuthForTests();
    }

    function reset() {
      unavailableProofs.clear();
      proofs.length = 0;
      fake.control.reset();
    }

    function endpoints() {
      return fake.control.inspect().requests.map(({ endpoint }) => endpoint);
    }

    async function start(
      headers: Headers,
      additionalData: { reason: "account" | "uncover" | "runtimes"; accountId?: string },
      path = "link-social",
    ) {
      const auth = await getAuth();
      return auth.handler(
        new Request(`${publicOrigin}/api/auth/${path}`, {
          method: "POST",
          headers: {
            Origin: publicOrigin,
            Cookie: headers.get("cookie") ?? "",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            provider: cloudProvider,
            callbackURL: `${publicOrigin}/done`,
            errorCallbackURL: `${publicOrigin}/retry`,
            additionalData,
          }),
        }),
      );
    }

    async function consent(
      headers: Headers,
      identity: Identity = cloudIdentity,
      intent: Parameters<typeof start>[1] = { reason: "account" },
    ) {
      const started = await start(headers, intent);
      if (started.status !== 200)
        throw new Error(
          `Cloud link start failed: ${String(started.status)} ${await started.text()}`,
        );
      const { url } = z.object({ url: z.url() }).parse(await started.json());
      expect(new URL(url).origin).toBe(fake.origin);
      const { key } = fake.control.scriptIdentity(identity);
      const authorized = await fetch(url, {
        redirect: "manual",
        headers: { Cookie: `${FAKE_UNC_CLOUD_IDENTITY_COOKIE}=${key}` },
        signal: AbortSignal.timeout(5_000),
      });
      expect(authorized.status).toBe(302);
      const callback = new URL(must(authorized.headers.get("location"), "Consent redirect"));
      expect(callback.origin).toBe(publicOrigin);
      expect(callback.pathname).toBe(UNC_CLOUD_PATHS.callback);
      const cookies = [
        ...started.headers.getSetCookie().map((value) => value.split(";", 1)[0]),
        headers.get("cookie"),
      ]
        .filter(Boolean)
        .join("; ");
      return { callback, cookies, authorize: new URL(url) };
    }

    async function finish(flow: Awaited<ReturnType<typeof consent>>) {
      const auth = await getAuth();
      const response = await handleUncCloudCallback(() =>
        auth.handler(new Request(flow.callback, { headers: { Cookie: flow.cookies } })),
      );
      expect(response.status).toBe(302);
      const redirect = new URL(must(response.headers.get("location"), "Local callback redirect"));
      expect(redirect.origin).toBe(publicOrigin);
      return redirect;
    }

    function reached(name: string) {
      return fake.control.waitForBarrier(name, AbortSignal.timeout(5_000)).then((arrived) => {
        expect(arrived, `fake barrier ${name}`).toBe(true);
      });
    }

    return {
      a,
      b,
      fake,
      proofs,
      unavailableProofs,
      boot,
      reset,
      endpoints,
      start,
      consent,
      finish,
      reached,
      shutdown,
    };
  } catch (error) {
    await shutdown();
    throw error;
  }
}
