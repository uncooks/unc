import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer as createHttpServer, get as httpGet } from "node:http";
import { createServer as createHttpsServer, request as httpsRequest } from "node:https";
import { connect } from "node:net";
import type { Duplex } from "node:stream";
import { createLoopbackTlsCertificate, FAKE_GITLAB_CA_DIRECTORY_ENV } from "../helpers/fake-gitlab";

/** Local TLS fixture for canonical GitHub Git URLs: libgit2 retains its origin and credential fences. */
export async function startGithubGitProxy() {
  const caDirectory = process.env[FAKE_GITLAB_CA_DIRECTORY_ENV];
  if (!caDirectory) throw new Error("The GitHub Git fixture requires the run-scoped CA");
  const directory = mkdtempSync(path.join(tmpdir(), "unc-e2e-github-git-"));
  const tls = createLoopbackTlsCertificate(caDirectory, directory, Date.now(), "github.com");
  const ca = readFileSync(path.join(caDirectory, "ca-cert.pem"));
  const apiRoutes = new Map<string, URL>();
  const repositories = new Map<string, URL>();
  const sockets = new Set<Duplex>();
  const failures: string[] = [];
  const requests: { path: string; method: string; status: number }[] = [];
  const secure = createHttpsServer(tls, (request, response) => {
    const incoming = new URL(request.url ?? "/", "https://github.com");
    // Git verifies the canonical repository through REST before transfer.
    // Forward only the bound identity path, without forwarding credentials.
    if (request.headers.host === "api.github.com") {
      // The runtime percent-encodes punctuation within each path segment.
      const route = apiRoutes.get(
        incoming.pathname.replace(/%([a-f0-9]{2})/gi, (encoded: string, hex: string) => {
          const character = String.fromCharCode(parseInt(hex, 16));
          return /^[a-z0-9._~-]$/i.test(character) ? character : encoded;
        }),
      );
      if (
        !route ||
        request.method !== "GET" ||
        incoming.search ||
        (request.headers.authorization !== "Bearer e2e-fixture-token-not-a-credential" &&
          request.headers.authorization !== "Bearer e2e-github-writer-token")
      ) {
        response.writeHead(403).end();
        return;
      }
      httpGet(route, (upstream) => {
        response.writeHead(upstream.statusCode ?? 502, upstream.headers);
        upstream.pipe(response);
      }).on("error", () => {
        failures.push("Repository identity request failed");
        response.writeHead(502).end();
      });
      return;
    }
    const repository = [...repositories].find(([prefix]) =>
      incoming.pathname.startsWith(`${prefix}/`),
    );
    if (!repository || request.headers.host !== "github.com") {
      response.writeHead(404);
      response.end();
      return;
    }
    const [prefix, backing] = repository;
    const suffix = incoming.pathname.slice(prefix.length);
    if (!/^\/(?:info\/refs|git-upload-pack|git-receive-pack)$/.test(suffix)) {
      response.writeHead(404);
      response.end();
      return;
    }
    const target = new URL(backing);
    target.pathname += suffix;
    target.search = incoming.search;
    let upstreamStarted = false;
    const forwarded = httpsRequest(
      target,
      { method: request.method, ca, headers: { ...request.headers, host: target.host } },
      (upstream) => {
        upstreamStarted = true;
        const status = upstream.statusCode ?? 502;
        requests.push({ path: incoming.pathname, method: request.method ?? "GET", status });
        response.writeHead(status, upstream.headers);
        upstream.pipe(response);
      },
    );
    let clientDisconnected = false;
    response.once("close", () => {
      if (
        !response.writableFinished &&
        !upstreamStarted &&
        request.method === "POST" &&
        incoming.pathname.endsWith("/git-receive-pack")
      ) {
        clientDisconnected = true;
        forwarded.destroy();
      }
    });
    forwarded.on("error", () => {
      if (clientDisconnected) return;
      failures.push("Git backing request failed");
      response.writeHead(502);
      response.end();
    });
    request.pipe(forwarded);
  });
  secure.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => {
      sockets.delete(socket);
    });
  });
  secure.listen(0, "127.0.0.1");
  await once(secure, "listening");
  const secureAddress = secure.address();
  if (!secureAddress || typeof secureAddress === "string")
    throw new Error("TLS fixture has no port");
  const proxy = createHttpServer((_request, response) => {
    response.writeHead(403);
    response.end();
  });
  proxy.on("connect", (request, client, head) => {
    if (request.url !== "github.com:443" && request.url !== "api.github.com:443") {
      client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    const upstream = connect({ host: "127.0.0.1", port: secureAddress.port });
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on("error", () => {
        client.destroy();
        upstream.destroy();
      });
      socket.on("close", () => {
        sockets.delete(socket);
        client.destroy();
        upstream.destroy();
      });
    }
    upstream.on("connect", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const address = proxy.address();
  if (!address || typeof address === "string") throw new Error("Git proxy has no port");
  let disposal: Promise<void> | undefined;
  return {
    url: `http://127.0.0.1:${String(address.port)}`,
    requests,
    bindRepository(canonical: string, local: string, apiOrigin?: string) {
      const source = new URL(canonical);
      const target = new URL(local);
      if (
        source.origin !== "https://github.com" ||
        source.username ||
        source.password ||
        source.search ||
        source.hash ||
        target.protocol !== "https:" ||
        target.hostname !== "127.0.0.1" ||
        target.username ||
        target.password ||
        target.search ||
        target.hash
      )
        throw new Error(
          "Git fixture requires credential-free GitHub and HTTPS loopback repositories",
        );
      const existing = repositories.get(source.pathname);
      if (existing && existing.href !== target.href)
        throw new Error("Fixture repository binding is immutable");
      if (apiOrigin) {
        const route = new URL("/repos" + source.pathname, apiOrigin);
        if (
          route.protocol !== "http:" ||
          route.hostname !== "127.0.0.1" ||
          route.username ||
          route.password ||
          (apiRoutes.has(route.pathname) && apiRoutes.get(route.pathname)?.href !== route.href)
        )
          throw new Error("Expected an immutable loopback Forge API binding");
        apiRoutes.set(route.pathname, route);
      }
      repositories.set(source.pathname, target);
      repositories.set(`${source.pathname}.git`, new URL(`${local}.git`));
    },
    assertNoErrors() {
      if (failures.length) throw new Error(failures.join("; "));
    },
    dispose() {
      disposal ??= (async () => {
        for (const socket of sockets) socket.destroy();
        await Promise.all(
          [proxy, secure].map(
            (server) =>
              new Promise<void>((resolve, reject) => {
                server.close((error) => {
                  if (error) reject(error);
                  else resolve();
                });
              }),
          ),
        );
        rmSync(directory, { recursive: true, force: true });
      })();
      return disposal;
    },
  };
}
export type GithubGitProxy = Awaited<ReturnType<typeof startGithubGitProxy>>;
