import { parse as parseYaml } from "yaml";
import ts from "@typescript/typescript6";
import path from "node:path";
import { tmpdir } from "node:os";
import { builtinModules } from "node:module";
import { readdirSync, mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { buildRuntimeConnectUrls } from "@/lib/public-app-origin";
import {
  normalizePublicOrigin,
  resolvePublicOrigin,
  validatePublicOriginConfiguration,
} from "@/server/lib/public-origin";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import {
  resolveExternalPublicOrigin,
  resolveUsableExternalPublicOrigin,
} from "@/server/lib/external-origin";
import { resetServerEnvCache, serverEnv } from "@/env/server";
import { getMcpJwtSecret } from "@/server/mcp/auth";
import { createECDH, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import * as hostedKbs from "@/lib/hosted-kbs-anchor";
import { createTestTrusteeKeyPair, TEST_TRUSTEE_URL } from "../fixtures/kbs";
import { isNextImageOptimizerRequest } from "@/server/routing/next-image";

describe("public-origin", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });
  describe("canonical runtime public origin", () => {
    it("canonicalizes the configured public origin", () => {
      expect(
        resolvePublicOrigin({
          NODE_ENV: "production",
          UNC_PUBLIC_URL: "https://APP.example:443/",
        }),
      ).toBe("https://app.example");
    });
    it("requires the canonical key rather than a legacy alias", () => {
      expect(() =>
        resolvePublicOrigin({
          NODE_ENV: "production",
          MCP_PUBLIC_ORIGIN: "https://deploy.example",
        }),
      ).toThrow("required");
    });
    it("requires production configuration and accepts explicit production localhost", () => {
      expect(() => resolvePublicOrigin({ NODE_ENV: "production" })).toThrow("required");
      expect(
        resolvePublicOrigin({ NODE_ENV: "production", UNC_PUBLIC_URL: "http://localhost:3000" }),
      ).toBe("http://localhost:3000");
      expect(resolvePublicOrigin({ UNC_PUBLIC_URL: "" })).toBe("http://localhost:3000");
    });
    it.each([
      " https://example.com",
      "ftp://example.com",
      "https://user:secret@example.com",
      "https://example.com/a/..",
      "https://example.com?",
      "https://example.com#",
      "https://example.com\\",
      "https:///example.com",
      "https://.",
    ])("rejects malformed origin %s without leaking values", (value) => {
      expect(normalizePublicOrigin(value)).toBeNull();
      expect(() => resolvePublicOrigin({ UNC_PUBLIC_URL: value })).toThrow(
        "Invalid UNC_PUBLIC_URL: expected an HTTP(S) origin",
      );
    });
    it("validates runtime origin configuration at startup", () => {
      vi.stubEnv("UNC_PUBLIC_URL", "https://deploy.example");
      expect(validatePublicOriginConfiguration).not.toThrow();
      vi.stubEnv("UNC_PUBLIC_URL", "invalid");
      expect(validatePublicOriginConfiguration).toThrow("Invalid UNC_PUBLIC_URL");
    });
    it("renders server hints from the passed runtime origin and keeps browser helpers free of build URLs", () => {
      expect(buildRuntimeConnectUrls("https://deploy.example")).toEqual({
        wsUrl: "wss://deploy.example/ws/runtime",
        mcpUrl: "https://deploy.example/mcp",
      });
      for (const file of [
        "lib/public-app-origin.ts",
        "lib/auth-client.ts",
        "lib/trpc.ts",
        "components/providers.tsx",
      ]) {
        expect(readFileSync(`src/${file}`, "utf8")).not.toContain("NEXT_PUBLIC_APP_URL");
      }
    });
  });
});

describe("external-origin", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    resetServerEnvCache();
  });

  describe("strict external public origins", () => {
    it.each([
      "",
      " not-an-origin ",
      "/relative",
      "ftp://public.example",
      "file:///etc/passwd",
      "http://.",
      "http://..",
      "https://user@public.example",
      "https://user:password@public.example",
      "https://public.example/path",
      "https://public.example/a/..",
      "https://public.example/.",
      "https://public.example\\path",
      "https://public.example/?query=1",
      "https://public.example/#fragment",
      "https://public.example?",
      "https://public.example#",
      "http://localhost:3000",
      "http://localhost.:3000",
      "http://localhost..:3000",
      "http://api.localhost:3000",
      "http://api.localhost.:3000",
      "http://127.0.0.1:3000",
      "http://127.0.0.0:3000",
      "http://127.1:3000",
      "http://127.1.2.3:3000",
      "http://127.255.255.254:3000",
      "http://127.255.255.255:3000",
      "http://[::1]:3000",
      "http://[::ffff:127.0.0.1]:3000",
      "http://[::ffff:127.255.255.255]:3000",
      "http://[0:0:0:0:0:ffff:7f00:1]:3000",
      "http://0.0.0.0:3000",
      "http://[::]:3000",
    ])("rejects %j", (origin) => {
      vi.stubEnv("UNC_PUBLIC_URL", origin);
      if (origin === "") vi.stubEnv("NODE_ENV", "production");
      if (origin === "http://..") expect(resolvePublicOrigin()).toBe(origin);
      expect(resolveUsableExternalPublicOrigin()).toBeNull();
    });

    it.each([
      ["https://PUBLIC.example:443/", "https://public.example"],
      ["http://public.example:8080", "http://public.example:8080"],
      ["http://10.0.0.1:3000/", "http://10.0.0.1:3000"],
      ["https://[2001:db8::1]/", "https://[2001:db8::1]"],
    ])("accepts and normalizes %s", (origin, normalized) => {
      vi.stubEnv("UNC_PUBLIC_URL", origin);
      expect(resolveUsableExternalPublicOrigin()).toBe(normalized);
    });

    it("keeps the raw resolver for intentional local webhook setup", () => {
      vi.stubEnv("UNC_PUBLIC_URL", "http://localhost:3000");
      expect(resolveExternalPublicOrigin()).toBe("http://localhost:3000");
      expect(resolveUsableExternalPublicOrigin()).toBeNull();
    });

    it("does not fall through a configured but unusable runtime origin", () => {
      vi.stubEnv("UNC_PUBLIC_URL", "not-an-origin");
      expect(resolveUsableExternalPublicOrigin()).toBeNull();
    });
  });

  describe("public-origin server env", () => {
    it("rejects malformed origin configuration at startup", () => {
      vi.stubEnv("UNC_PUBLIC_URL", "not a URL");
      resetServerEnvCache();
      expect(() => serverEnv()).toThrow("Invalid UNC_PUBLIC_URL");
    });
  });
});

describe("signing-secret", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    resetServerEnvCache();
  });
  function production() {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("UNC_PUBLIC_URL", "http://localhost:3000");
    resetServerEnvCache();
  }

  describe("deployment signing secrets", () => {
    it("rejects both published defaults in production without echoing them", () => {
      production();
      const auth = "insecure-local-only-0000000000000000";
      const mcp = "insecure-local-only-0000";
      vi.stubEnv("BETTER_AUTH_SECRET", auth);
      vi.stubEnv("MCP_SESSION_JWT_SECRET", mcp);
      for (const read of [serverEnv, getMcpJwtSecret]) {
        try {
          read();
          throw new Error("unexpected success");
        } catch (error) {
          expect(String(error)).toContain("published defaults are forbidden");
          expect(String(error)).not.toContain(auth);
          expect(String(error)).not.toContain(mcp);
        }
      }
    });
    it("requires both secrets even when a test flag is present in production", () => {
      production();
      vi.stubEnv("VITEST", "true");
      vi.stubEnv("BETTER_AUTH_SECRET", "");
      vi.stubEnv("MCP_SESSION_JWT_SECRET", "");
      expect(() => serverEnv()).toThrow("BETTER_AUTH_SECRET must be set");
      expect(() => getMcpJwtSecret()).toThrow("MCP_SESSION_JWT_SECRET must be set");
    });
    it("accepts independently generated production secrets", () => {
      production();
      const auth = randomBytes(32).toString("hex");
      const mcp = randomBytes(32).toString("hex");
      vi.stubEnv("BETTER_AUTH_SECRET", auth);
      vi.stubEnv("MCP_SESSION_JWT_SECRET", mcp);
      expect(serverEnv().BETTER_AUTH_SECRET).toBe(auth);
      expect(getMcpJwtSecret()).toBe(mcp);
    });
    it("retains test-only fixtures", () => {
      vi.stubEnv("NODE_ENV", "test");
      vi.stubEnv("MCP_SESSION_JWT_SECRET", "");
      expect(getMcpJwtSecret()).toBe("test-mcp-jwt-secret-min-16-chars!!");
    });
    it("requires Compose secrets and keeps local publication loopback-only by default", () => {
      for (const name of ["docker-compose.yml", "docker-compose.prod.yml"]) {
        const yaml = readFileSync(`../${name}`, "utf8");
        for (const key of ["BETTER_AUTH_SECRET", "MCP_SESSION_JWT_SECRET", "POSTGRES_PASSWORD"]) {
          expect(yaml).toContain(`${key}:?`);
        }
        expect(yaml).not.toContain("insecure-local-only");
        expect(yaml).not.toContain("POSTGRES_PASSWORD:-");
      }
      expect(readFileSync("../docker-compose.yml", "utf8")).toContain(
        "${APP_BIND_ADDRESS:-127.0.0.1}:${APP_PORT:-3000}:3000",
      );
      const example = readFileSync("../.env.example", "utf8");
      expect(example).toContain("BETTER_AUTH_SECRET=\n");
      expect(example).toContain("MCP_SESSION_JWT_SECRET=\n");
      expect(example).toContain("POSTGRES_PASSWORD=\n");
      const startup = readFileSync("server.ts", "utf8");
      expect(startup.indexOf("getMcpJwtSecret();")).toBeLessThan(
        startup.indexOf("const app = next("),
      );
    });
  });
});

describe("Web Push deployment", () => {
  const vapid = ["VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "VAPID_SUBJECT"];
  const secrets = [
    "BETTER_AUTH_SECRET",
    "MCP_SESSION_JWT_SECRET",
    "LOCAL_KBS_MASTER_KEY",
    "APP_SECRETS_KEYRING",
    "POSTGRES_PASSWORD",
  ];
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "init-env-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.unstubAllEnvs();
    resetServerEnvCache();
  });
  const initEnv = (file: string) =>
    spawnSync("sh", [path.resolve("../scripts/init-env.sh"), file], { encoding: "utf8" });
  // Effective values as Compose reads them: an export prefix, blanks around
  // the name and "=", CRLF endings, and the last assignment wins.
  const entries = (file: string): Record<string, string> =>
    Object.fromEntries(
      readFileSync(file, "utf8")
        .split(/\r?\n/)
        .flatMap((line) => {
          const match = /^\s*(?:export\s+)?([A-Z_]+)\s*=(.*)$/.exec(line);
          return match?.[1] ? [[match[1], (match[2] ?? "").trim()]] : [];
        }),
    );
  const expectSecrets = (env: Record<string, string>) => {
    for (const key of secrets) expect(env[key]).toMatch(/^(key1:)?[0-9a-f]{64}$/);
  };
  const vapidLines = (file: string) =>
    readFileSync(file, "utf8")
      .split("\n")
      .filter((line) => line.startsWith("VAPID_"));
  const expectVapidPair = (env: Record<string, string>) => {
    const publicKey = env.VAPID_PUBLIC_KEY ?? "";
    const privateKey = env.VAPID_PRIVATE_KEY ?? "";
    expect(publicKey).toMatch(/^[A-Za-z0-9_-]{87}$/);
    expect(privateKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const ecdh = createECDH("prime256v1");
    ecdh.setPrivateKey(Buffer.from(privateKey, "base64url"));
    expect(ecdh.getPublicKey().toString("base64url")).toBe(publicKey);
  };

  it.each(["docker-compose.yml", "docker-compose.prod.yml"])(
    "forwards VAPID settings through %s and reads empty values as unset",
    (file) => {
      const compose = parseYaml(readFileSync(`../${file}`, "utf8")) as {
        services: { app: { environment: Record<string, string> } };
      };
      for (const key of vapid) {
        expect(compose.services.app.environment[key]).toBe(`\${${key}:-}`);
        vi.stubEnv(key, "");
      }
      resetServerEnvCache();
      expect(serverEnv()).toMatchObject({
        VAPID_PUBLIC_KEY: undefined,
        VAPID_PRIVATE_KEY: undefined,
        VAPID_SUBJECT: undefined,
      });
    },
  );

  it("creates the env file with every secret and a matching VAPID pair, then keeps them", () => {
    const file = path.join(dir, ".env");
    expect(initEnv(file).status).toBe(0);
    const env = entries(file);
    expectSecrets(env);
    expectVapidPair(env);
    const before = readFileSync(file, "utf8");
    const rerun = initEnv(file);
    expect(rerun.status).toBe(0);
    expect(rerun.stdout).toContain("Kept VAPID_PUBLIC_KEY\nKept VAPID_PRIVATE_KEY\n");
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it.each([
    ["no VAPID entries", "APP_HOST=example.test\nX=1"],
    [
      "quoted-empty VAPID entries",
      `APP_HOST=example.test\nVAPID_PUBLIC_KEY=""\nVAPID_PRIVATE_KEY=''\nX=1`,
    ],
    [
      "commented empty VAPID entries",
      `APP_HOST=example.test\nVAPID_PUBLIC_KEY="" # generated\nVAPID_PRIVATE_KEY= # generated\nX=1`,
    ],
  ])("fills a VAPID pair into an env file with %s and no final newline", (_, content) => {
    const file = path.join(dir, ".env");
    writeFileSync(file, content);
    expect(initEnv(file).status).toBe(0);
    const lines = readFileSync(file, "utf8").split("\n");
    expect(lines[0]).toBe("APP_HOST=example.test");
    expect(lines).toContain("X=1");
    expect(lines.at(-1)).toBe("");
    expectVapidPair(entries(file));
  });

  it.each([
    ["a missing private key", "VAPID_PUBLIC_KEY=BAAA\nVAPID_PRIVATE_KEY=\n"],
    [
      "a key appended after blank placeholders",
      "VAPID_PUBLIC_KEY=\nVAPID_PRIVATE_KEY=\nVAPID_PUBLIC_KEY=BAAA\n",
    ],
  ])("leaves a half-set VAPID pair with %s unchanged", (_, content) => {
    const file = path.join(dir, ".env");
    writeFileSync(file, content);
    const run = initEnv(file);
    expect(run.status).toBe(0);
    expect(run.stderr).toContain("VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY must be set together");
    expect(vapidLines(file)).toEqual(content.trimEnd().split("\n"));
    expectSecrets(entries(file));
  });

  it.each([
    ["blanks around the equals sign", "", " = "],
    ["an export prefix", "export ", "="],
  ])("keeps a VAPID pair written with %s", (_, prefix, equals) => {
    const ecdh = createECDH("prime256v1");
    ecdh.generateKeys();
    const pair = {
      VAPID_PUBLIC_KEY: ecdh.getPublicKey().toString("base64url"),
      VAPID_PRIVATE_KEY: ecdh.getPrivateKey().toString("base64url"),
    };
    const content = Object.entries(pair)
      .map(([key, value]) => `${prefix}${key}${equals}${value}\n`)
      .join("");
    const file = path.join(dir, ".env");
    writeFileSync(file, content);
    const run = initEnv(file);
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("Kept VAPID_PUBLIC_KEY\nKept VAPID_PRIVATE_KEY\n");
    expect(readFileSync(file, "utf8").startsWith(content)).toBe(true);
    expect(entries(file)).toMatchObject(pair);
  });

  it("fills blank CRLF assignments copied from the template", () => {
    const file = path.join(dir, ".env");
    writeFileSync(file, readFileSync("../.env.example", "utf8").replaceAll("\n", "\r\n"));
    expect(initEnv(file).status).toBe(0);
    const env = entries(file);
    expectSecrets(env);
    expectVapidPair(env);
  });
});

describe("file storage configuration", () => {
  const keys = [
    "UNC_REDIS_URL",
    "UNC_REDIS_PREFIX",
    "FILE_STORAGE_BACKEND",
    "FILE_STORAGE_PROXY_PREVIEWS",
    "S3_ENDPOINT",
    "S3_PUBLIC_ENDPOINT",
    "S3_BUCKET",
    "S3_REGION",
    "S3_FORCE_PATH_STYLE",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "S3_DOWNLOAD_URL_TTL_SECONDS",
    "S3_PREVIEW_URL_TTL_SECONDS",
  ];
  beforeEach(() => {
    for (const key of keys) vi.stubEnv(key, undefined);
    resetServerEnvCache();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    resetServerEnvCache();
  });
  function s3() {
    vi.stubEnv("FILE_STORAGE_BACKEND", "s3");
    for (const [key, value] of Object.entries({
      S3_ENDPOINT: "http://internal.test:3900",
      S3_PUBLIC_ENDPOINT: "https://objects.test",
      S3_BUCKET: "files",
      S3_REGION: "garage",
      AWS_ACCESS_KEY_ID: "synthetic-key",
      AWS_SECRET_ACCESS_KEY: "synthetic-secret",
    }))
      vi.stubEnv(key, value);
  }
  it("requires S3 only when Redis is configured", () => {
    vi.stubEnv("UNC_REDIS_URL", "redis://redis.test:6379");
    expect(() => serverEnv()).toThrow("UNC_REDIS_URL requires FILE_STORAGE_BACKEND=s3");
    s3();
    expect(serverEnv().UNC_REDIS_URL).toBe("redis://redis.test:6379");
    resetServerEnvCache();
    vi.stubEnv("UNC_REDIS_URL", "");
    expect(serverEnv().FILE_STORAGE_BACKEND).toBe("s3");
  });
  it.each(["redis://:secret@redis.test:6379", "rediss://redis.test:6380"])(
    "accepts Redis URL %s",
    (url) => {
      s3();
      vi.stubEnv("UNC_REDIS_URL", url);
      expect(serverEnv().UNC_REDIS_URL).toBe(url);
    },
  );
  it.each(["http://secret.test", "redis-invalid-secret"])(
    "refuses invalid Redis URL without disclosing it",
    (url) => {
      s3();
      vi.stubEnv("UNC_REDIS_URL", url);
      expect(() => serverEnv()).toThrow("UNC_REDIS_URL");
      try {
        serverEnv();
      } catch (error) {
        expect(String(error)).not.toContain(url);
      }
    },
  );
  it.each(["docker-compose.yml", "docker-compose.prod.yml"])(
    "runs pgvector pg18 with the volume on its PGDATA parent in %s",
    (file) => {
      const compose = parseYaml(readFileSync(`../${file}`, "utf8")) as {
        services: { db: { image: string; volumes: string[] } };
      };
      expect(compose.services.db.image).toBe("pgvector/pgvector:pg18");
      expect(compose.services.db.volumes).toEqual(["db-data:/var/lib/postgresql"]);
    },
  );
  it.each(["docker-compose.yml", "docker-compose.prod.yml"])(
    "forwards effective storage settings through %s",
    (file) => {
      const compose = parseYaml(readFileSync(`../${file}`, "utf8")) as {
        services: { app: { environment: Record<string, string> } };
      };
      const mapping = compose.services.app.environment;
      const defaults: Record<string, string> = {
        UNC_REDIS_URL: "",
        UNC_REDIS_PREFIX: "unc",
        FILE_STORAGE_BACKEND: "local",
        FILE_STORAGE_PROXY_PREVIEWS: "false",
        S3_ENDPOINT: "",
        S3_PUBLIC_ENDPOINT: "",
        S3_BUCKET: "",
        S3_REGION: "",
        S3_FORCE_PATH_STYLE: "true",
        AWS_ACCESS_KEY_ID: "",
        AWS_SECRET_ACCESS_KEY: "",
        S3_DOWNLOAD_URL_TTL_SECONDS: "300",
        S3_PREVIEW_URL_TTL_SECONDS: "3600",
      };
      const apply = (input: Record<string, string>) => {
        resetServerEnvCache();
        for (const [key, fallback] of Object.entries(defaults)) {
          expect(mapping[key]).toBe(`\${${key}:-${fallback}}`);
          vi.stubEnv(key, input[key] === "" ? fallback : (input[key] ?? fallback));
        }
      };
      apply({});
      expect(serverEnv()).toMatchObject({
        FILE_STORAGE_BACKEND: "local",
        UNC_REDIS_URL: undefined,
      });
      apply(Object.fromEntries(Object.keys(defaults).map((key) => [key, ""])));
      expect(serverEnv().FILE_STORAGE_BACKEND).toBe("local");
      const configured = {
        FILE_STORAGE_BACKEND: "s3",
        S3_ENDPOINT: "http://internal.test:3900",
        S3_PUBLIC_ENDPOINT: "https://objects.test",
        S3_BUCKET: "files",
        S3_REGION: "garage",
        AWS_ACCESS_KEY_ID: "key",
        AWS_SECRET_ACCESS_KEY: "secret",
      };
      apply(configured);
      expect(serverEnv().UNC_REDIS_URL).toBeUndefined();
      apply({
        ...configured,
        UNC_REDIS_URL: "redis://redis.test:6379",
        UNC_REDIS_PREFIX: "example",
        S3_FORCE_PATH_STYLE: "false",
        FILE_STORAGE_PROXY_PREVIEWS: "true",
        S3_DOWNLOAD_URL_TTL_SECONDS: "60",
        S3_PREVIEW_URL_TTL_SECONDS: "120",
      });
      expect(serverEnv()).toMatchObject({
        UNC_REDIS_PREFIX: "example",
        S3_FORCE_PATH_STYLE: false,
        FILE_STORAGE_PROXY_PREVIEWS: true,
        S3_DOWNLOAD_URL_TTL_SECONDS: 60,
        S3_PREVIEW_URL_TTL_SECONDS: 120,
      });
      apply({ UNC_REDIS_URL: "redis://redis.test:6379" });
      expect(() => serverEnv()).toThrow("FILE_STORAGE_BACKEND");
      apply({ ...configured, UNC_REDIS_URL: "redis://redis.test:6379", S3_BUCKET: "" });
      expect(() => serverEnv()).toThrow("S3_BUCKET");
    },
  );
  it("defaults to local and bounded signing lifetimes", () => {
    expect(serverEnv()).toMatchObject({
      FILE_STORAGE_BACKEND: "local",
      FILE_STORAGE_PROXY_PREVIEWS: false,
      S3_FORCE_PATH_STYLE: true,
      S3_DOWNLOAD_URL_TTL_SECONDS: 300,
      S3_PREVIEW_URL_TTL_SECONDS: 3600,
    });
  });
  it.each([
    "S3_ENDPOINT",
    "S3_PUBLIC_ENDPOINT",
    "S3_BUCKET",
    "S3_REGION",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
  ])("requires %s for s3", (key) => {
    s3();
    vi.stubEnv(key, undefined);
    expect(() => serverEnv()).toThrow(key);
  });
  it.each([
    ["true", true],
    ["1", true],
    ["false", false],
    ["0", false],
  ])("parses boolean %s", (value, expected) => {
    s3();
    vi.stubEnv("S3_FORCE_PATH_STYLE", value);
    vi.stubEnv("FILE_STORAGE_PROXY_PREVIEWS", value);
    expect(serverEnv()).toMatchObject({
      S3_FORCE_PATH_STYLE: expected,
      FILE_STORAGE_PROXY_PREVIEWS: expected,
    });
  });
  it.each([
    ["S3_FORCE_PATH_STYLE", "yes"],
    ["FILE_STORAGE_PROXY_PREVIEWS", "no"],
    ["S3_DOWNLOAD_URL_TTL_SECONDS", "3601"],
    ["S3_DOWNLOAD_URL_TTL_SECONDS", "0"],
    ["S3_PREVIEW_URL_TTL_SECONDS", "59"],
    ["S3_PREVIEW_URL_TTL_SECONDS", "86401"],
    ["S3_ENDPOINT", "ftp://private-secret.test"],
    ["S3_PUBLIC_ENDPOINT", "http://user:password@private.test"],
  ])("rejects invalid %s without its value", (key, value) => {
    s3();
    vi.stubEnv(key, value);
    let error = "";
    try {
      serverEnv();
    } catch (cause) {
      error = String(cause);
    }
    expect(error).toContain(key);
    expect(error).not.toContain(value);
  });
});

// Module specifiers a file loads at runtime: static imports and re-exports, plus
// import() and require() calls. Type-only imports and exports are erased. Only
// import() is `dynamic`: a require() can run as eagerly as a static import.
function runtimeSpecifiers(source: ts.SourceFile): { specifier: string; dynamic: boolean }[] {
  const imports: { specifier: string; dynamic: boolean }[] = [];
  function visit(node: ts.Node) {
    if (ts.isImportTypeNode(node)) return;
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      const named = clause?.namedBindings;
      if (
        clause?.phaseModifier === ts.SyntaxKind.TypeKeyword ||
        (clause &&
          !clause.name &&
          named &&
          ts.isNamedImports(named) &&
          named.elements.length > 0 &&
          named.elements.every((part) => part.isTypeOnly))
      )
        return;
      imports.push({ specifier: node.moduleSpecifier.text, dynamic: false });
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      if (
        node.isTypeOnly ||
        (node.exportClause &&
          ts.isNamedExports(node.exportClause) &&
          node.exportClause.elements.length > 0 &&
          node.exportClause.elements.every((part) => part.isTypeOnly))
      )
        return;
      imports.push({ specifier: node.moduleSpecifier.text, dynamic: false });
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    ) {
      const argument = node.arguments[0];
      if (argument && ts.isStringLiteralLike(argument))
        imports.push({
          specifier: argument.text,
          dynamic: node.expression.kind === ts.SyntaxKind.ImportKeyword,
        });
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return imports;
}

// Runtime imports, including re-exports and dynamic imports, must not carry server credentials into a client module.
function clientRuntimeLeaks(root: string, clients?: string[]): string[] {
  const sources = new Map<string, ts.SourceFile>();
  const files = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.[cm]?[jt]sx?$/.test(entry.name))
    .map((entry) => path.resolve(entry.parentPath, entry.name));
  for (const file of files)
    sources.set(
      file,
      ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true),
    );
  function resolve(from: string, specifier: string) {
    if (!specifier.startsWith(".") && !specifier.startsWith("@/")) return null;
    const base = specifier.startsWith("@/")
      ? path.join(root, specifier.slice(2))
      : path.resolve(path.dirname(from), specifier);
    return (
      [
        base,
        `${base}.ts`,
        `${base}.tsx`,
        `${base}.js`,
        `${base}.jsx`,
        path.join(base, "index.ts"),
        path.join(base, "index.tsx"),
      ].find((candidate) => sources.has(candidate)) ?? null
    );
  }
  function edges(source: ts.SourceFile): string[] {
    return runtimeSpecifiers(source)
      .map(({ specifier }) => resolve(source.fileName, specifier))
      .filter((file): file is string => file !== null);
  }
  const roots =
    clients ??
    [...sources]
      .filter(([, source]) =>
        source.statements.some(
          (statement) =>
            ts.isExpressionStatement(statement) &&
            ts.isStringLiteral(statement.expression) &&
            statement.expression.text === "use client",
        ),
      )
      .map(([file]) => file);
  const leaks: string[] = [];
  const visited = new Set<string>();
  function walk(file: string, chain: string[]) {
    if (visited.has(file)) return;
    visited.add(file);
    const relative = path.relative(root, file).replaceAll(path.sep, "/");
    if (relative === "env/server.ts" || relative.startsWith("server/storage/")) {
      leaks.push([...chain, relative].join(" -> "));
      return;
    }
    const source = sources.get(file);
    if (source) for (const target of edges(source)) walk(target, [...chain, relative]);
  }
  for (const file of roots) walk(file, []);
  return leaks;
}

describe("client storage import boundary", () => {
  it("keeps all client runtime import chains outside storage and server env", () => {
    expect(clientRuntimeLeaks(path.resolve("src"))).toEqual([]);
  });
  it("detects transitive runtime exports and dynamic imports, and erases type-only imports", () => {
    const root = mkdtempSync(path.join(tmpdir(), "unc-client-guard-"));
    try {
      mkdirSync(path.join(root, "server/storage"), { recursive: true });
      writeFileSync(
        path.join(root, "server/storage/secret.ts"),
        "export const secret = 'fixture'; export interface Secret { key: string }",
      );
      writeFileSync(
        path.join(root, "barrel.ts"),
        "export { secret } from '@/server/storage/secret';",
      );
      const client = path.join(root, "client.ts");
      writeFileSync(
        client,
        "'use client'; import type { Secret } from './server/storage/secret'; export type { Secret as Other } from './server/storage/secret'; import { type Secret as Third } from './server/storage/secret';",
      );
      expect(clientRuntimeLeaks(root, [client])).toEqual([]);
      writeFileSync(client, "'use client'; export { secret } from './barrel';");
      expect(clientRuntimeLeaks(root, [client])).toHaveLength(1);
      for (const statement of [
        "const load = () => import('./server/storage/secret');",
        "const load = () => import(`./server/storage/secret`);",
        "import {} from './server/storage/secret';",
        "export {} from './server/storage/secret';",
      ]) {
        writeFileSync(client, `'use client'; ${statement}`);
        expect(clientRuntimeLeaks(root, [client])).toHaveLength(1);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// The image installs `dependencies` only, so code the server runs (the compiled custom server,
// the Next bundle, and the operational scripts run in the image) must not load a devDependency.
// `drizzle-orm/pglite` loads `@electric-sql/pglite`; the e2e PGlite bootstrap alone may import
// PGlite, and only lazily.
const PEER_LOADING_SPECIFIERS: Record<string, string> = {
  "drizzle-orm/pglite": "@electric-sql/pglite",
};
const E2E_PGLITE_MODULE = "src/server/db/e2e-pglite.ts";
const E2E_PGLITE_SPECIFIERS = new Set([
  "@electric-sql/pglite",
  "@electric-sql/pglite-pgvector",
  "drizzle-orm/pglite",
]);
const IMAGE_SCRIPTS = [
  "check-embed-model",
  "db-migrate",
  "app-secrets-rotate",
  "storage-migrate",
  "reindex-memories",
];

function productionSources(appRoot: string): string[] {
  const src = readdirSync(path.join(appRoot, "src"), { recursive: true, withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() &&
        /\.[cm]?[jt]sx?$/.test(entry.name) &&
        !/\.d\.[cm]?ts$/.test(entry.name) &&
        !/\.(test|spec)\.[cm]?[jt]sx?$/.test(entry.name),
    )
    .map((entry) => path.join(entry.parentPath, entry.name));
  return [
    path.join(appRoot, "server.ts"),
    ...src,
    ...IMAGE_SCRIPTS.map((name) => path.join(appRoot, "scripts", `${name}.ts`)),
  ];
}

function devDependencyLoads(appRoot: string, files: string[]): string[] {
  const manifest = JSON.parse(readFileSync(path.join(appRoot, "package.json"), "utf8")) as {
    dependencies: Record<string, string>;
  };
  const builtins = new Set(builtinModules);
  const violations: string[] = [];
  for (const file of files) {
    const relative = path.relative(appRoot, file).replaceAll(path.sep, "/");
    const source = ts.createSourceFile(
      file,
      readFileSync(file, "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    for (const { specifier, dynamic } of runtimeSpecifiers(source)) {
      if (specifier.startsWith(".") || specifier.startsWith("@/")) continue;
      if (specifier.startsWith("node:") || builtins.has(specifier.split("/")[0] ?? "")) continue;
      const parts = specifier.split("/");
      const name = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
      const needs = PEER_LOADING_SPECIFIERS[specifier] ?? name;
      if (needs && Object.hasOwn(manifest.dependencies, needs)) continue;
      if (dynamic && relative === E2E_PGLITE_MODULE && E2E_PGLITE_SPECIFIERS.has(specifier))
        continue;
      violations.push(`${relative}: ${dynamic ? "import()" : "import"} ${specifier}`);
    }
  }
  return violations;
}

describe("production dependency boundary", () => {
  it("bakes the default embedding model and checks it offline as the runner user", () => {
    const dockerfile = readFileSync("../Dockerfile.app", "utf8");
    expect(dockerfile).toContain("target=/hf-cache,sharing=locked");
    expect(dockerfile).toContain(
      "HF_HOME=/hf-cache node --import tsx scripts/bake-embed-model.ts /app/models",
    );
    expect(dockerfile).toContain("COPY --from=builder /app/models ./models");
    expect(dockerfile).toContain("ENV MEMORY_EMBED_MODEL_DIR=/app/models");
    expect(dockerfile).toContain("ENV HF_HOME=/app/.cache/huggingface");
    expect(dockerfile).toMatch(
      /USER nextjs\s+RUN --network=none node --import tsx scripts\/check-embed-model\.ts/,
    );
  });

  it("launches the compiled custom server directly with source maps", () => {
    const manifest = JSON.parse(readFileSync("package.json", "utf8")) as {
      scripts: Record<string, string>;
    };
    const compileDev = "node scripts/build-server.mjs --dev";
    const launchDev = "exec node --enable-source-maps build/custom-server-dev/server.cjs";
    expect(manifest.scripts.dev).toBe(`${compileDev} && ${launchDev}`);
    expect(manifest.scripts["dev:pglite"]).toMatch(
      /^node scripts\/build-server\.mjs --dev && E2E_DB=pglite DEV_SEED=1 /,
    );
    expect(manifest.scripts["dev:pglite"]?.endsWith(launchDev)).toBe(true);
    expect(manifest.scripts.start).toBe(
      "NODE_ENV=production exec node --enable-source-maps .next/unc-server/server.cjs",
    );
    expect(manifest.scripts).not.toHaveProperty("dev:next-only");
    expect(manifest.scripts).not.toHaveProperty("start:next-only");
    const dockerfile = readFileSync("../Dockerfile.app", "utf8");
    expect(dockerfile).toContain(
      'CMD ["node", "--enable-source-maps", ".next/unc-server/server.cjs"]',
    );
    expect(dockerfile).toContain("COPY --from=builder /app/.next ./.next");
    expect(dockerfile).toContain(
      "find .next -name '*.map' ! -path '.next/unc-server/server.cjs.map' -delete",
    );
  });

  it("loads env, installs Next request storage, and starts tracing before the app graph", () => {
    const source = ts.createSourceFile(
      "server.ts",
      readFileSync("server.ts", "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    expect(runtimeSpecifiers(source).slice(0, 3)).toEqual([
      { specifier: "@/server/load-env", dynamic: false },
      { specifier: "next/dist/server/node-environment-baseline", dynamic: false },
      { specifier: "@/server/tracing/boot", dynamic: false },
    ]);
  });

  it("loads only production dependencies from server, src and image scripts", () => {
    const appRoot = path.resolve(".");
    expect(devDependencyLoads(appRoot, productionSources(appRoot))).toEqual([]);
  });
  it("flags devDependency loads and allows type-only imports and the lazy e2e PGlite bootstrap", () => {
    const root = mkdtempSync(path.join(tmpdir(), "unc-prod-deps-"));
    try {
      writeFileSync(
        path.join(root, "package.json"),
        JSON.stringify({
          dependencies: { prod: "1", "drizzle-orm": "1" },
          devDependencies: { dev: "1", "@scope/dev": "1", "@electric-sql/pglite": "1" },
        }),
      );
      mkdirSync(path.join(root, "src/server/db"), { recursive: true });
      const ok = path.join(root, "src/ok.ts");
      writeFileSync(
        ok,
        [
          "import prod from 'prod/sub';",
          "import type { Dev } from 'dev';",
          "import { type Other } from '@scope/dev';",
          "export type { Third } from 'dev';",
          "import fs from 'node:fs';",
          "import path from 'path';",
          "import { readFile } from 'fs/promises';",
          "import { local } from '@/local';",
          "import './sibling';",
          "import { drizzle } from 'drizzle-orm/node-postgres';",
        ].join("\n"),
      );
      const bootstrap = path.join(root, E2E_PGLITE_MODULE);
      writeFileSync(
        bootstrap,
        "const load = () => Promise.all([import('@electric-sql/pglite'), import('drizzle-orm/pglite')]);",
      );
      expect(devDependencyLoads(root, [ok, bootstrap])).toEqual([]);
      const bad = path.join(root, "src/bad.ts");
      for (const statement of [
        "import dev from 'dev';",
        "export { x } from '@scope/dev/sub';",
        "const dev = require('dev');",
        "import { drizzle } from 'drizzle-orm/pglite';",
        "const load = () => import('@electric-sql/pglite');",
      ]) {
        writeFileSync(bad, statement);
        expect(devDependencyLoads(root, [bad])).toHaveLength(1);
      }
      for (const statement of [
        "import { PGlite } from '@electric-sql/pglite';",
        "const { PGlite } = require('@electric-sql/pglite');",
      ]) {
        writeFileSync(bootstrap, statement);
        expect(devDependencyLoads(root, [bootstrap])).toEqual([
          `${E2E_PGLITE_MODULE}: import @electric-sql/pglite`,
        ]);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("published hosted KBS configuration", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetServerEnvCache();
  });

  it.each(["matching", "url", "anchor", "unpublished"] as const)(
    "checks deployment configuration against the published authority (%s)",
    (mode) => {
      const published = {
        url: TEST_TRUSTEE_URL,
        trustAnchor: createTestTrusteeKeyPair().publicKey,
      };
      vi.spyOn(hostedKbs, "HOSTED_KBS_AUTHORITY", "get").mockReturnValue(
        mode === "unpublished" ? null : published,
      );
      const configured = {
        url: mode === "url" ? "https://different.example" : published.url,
        trustAnchor:
          mode === "anchor" ? createTestTrusteeKeyPair().publicKey : published.trustAnchor,
      };
      vi.stubEnv("UNC_HOSTED_KBS", JSON.stringify(configured));
      resetServerEnvCache();
      if (mode === "url" || mode === "anchor") expect(() => serverEnv()).toThrow("UNC_HOSTED_KBS");
      else expect(serverEnv().UNC_HOSTED_KBS).toEqual(configured);
    },
  );
});

describe("Next image optimizer", () => {
  it.each([
    "/_next/image",
    "/_next/image?url=http%3A%2F%2F169.254.169.254%2Flatest%2Fmeta-data%2F&w=256&q=75",
    "/_next/image/",
    "/_next/imagefoo",
    "http://docs.unc.sh/_next/image?url=%2Ficon.png&w=64&q=75",
  ])("is answered by the custom server: %s", (url) => {
    expect(isNextImageOptimizerRequest(url)).toBe(true);
  });

  it.each([undefined, "/", "/home", "/_next/static/chunks/main.js", "/api/health"])(
    "leaves other requests to Next: %s",
    (url) => {
      expect(isNextImageOptimizerRequest(url)).toBe(false);
    },
  );
});
