import { describe, expect, it, vi } from "vitest";
import {
  buildEffectAmbiguityDetail,
  type EffectAmbiguityContextValue,
  sanitizeEffectDiagnostic,
} from "@/server/task-state/effects/sanitize";

function expectSecretRemoved(output: string, secret: string, tail: string): void {
  expect(output).toContain("[REDACTED]");
  expect(output).not.toContain(secret);
  expect(output).not.toContain(tail);
}

function jsonStringBody(value: string): string {
  return JSON.stringify(value).slice(1, -1);
}

describe("task effect persisted diagnostic sanitization", () => {
  it("redacts every quoted JSON secret key while retaining its name", () => {
    const secrets = {
      password: "quoted-password-value",
      passwd: "quoted-passwd-value",
      apiKey: "quoted-api-key-value",
      api_key: "quoted-api-underscore-value",
      "api-key": "quoted-api-hyphen-value",
      accessToken: "quoted-access-token-value",
      access_token: "quoted-access-underscore-value",
      refreshToken: "quoted-refresh-token-value",
      clientSecret: "quoted-client-secret-value",
      signing_secret: "quoted-signing-secret-value",
      bot_token: "quoted-bot-token-value",
      secret: "quoted-generic-secret-value",
      token: "quoted-token-value",
      authorization: "Basic QWxhZGRpbjpvcGVuIHNlc2FtZQ==",
    };

    const sanitized = sanitizeEffectDiagnostic(JSON.stringify({ provider: { secrets } }));

    for (const [key, secret] of Object.entries(secrets)) {
      expect(sanitized).toContain(`"${key}"`);
      expect(sanitized).not.toContain(secret);
    }
  });

  it("redacts single-quoted, unquoted, and non-string assigned values", () => {
    const sanitized = sanitizeEffectDiagnostic(
      "{'password': 'single-quoted-value', api_key=unquoted-value, token: null, passwd: 12345}",
    );

    expect(sanitized).not.toContain("single-quoted-value");
    expect(sanitized).not.toContain("unquoted-value");
    expect(sanitized).not.toContain("null");
    expect(sanitized).not.toContain("12345");
    expect(sanitized).toContain("password");
    expect(sanitized).toContain("api_key");
  });

  it("redacts nested and escaped JSON assignments at depth", () => {
    const nestedSecret = "nested-password-value";
    const escapedSecret = "escaped-password-value";
    const input =
      `provider={"outer":{"items":[{"metadata":{"password":"${nestedSecret}"}}]}} ` +
      String.raw`embedded={\"password\":\"${escapedSecret}\",\"token\":null}`;

    const sanitized = sanitizeEffectDiagnostic(input);

    expect(sanitized).not.toContain(nestedSecret);
    expect(sanitized).not.toContain(escapedSecret);
    expect(sanitized).not.toContain(String.raw`\"token\":null`);
    expect(sanitized).toContain("outer");
  });

  it("consumes escape pairs until the real closing quote", () => {
    const cases = [
      {
        key: "password",
        secret: String.raw`password-\"ESCAPEDQUOTETAIL`,
        tail: "ESCAPEDQUOTETAIL",
      },
      {
        key: "authorization",
        secret: String.raw`Basic authorization-\"AUTHORIZATIONTAIL`,
        tail: "AUTHORIZATIONTAIL",
      },
      {
        key: "password",
        secret: String.raw`path\\segment-BACKSLASHTAIL`,
        tail: "BACKSLASHTAIL",
      },
      {
        key: "password",
        secret: String.raw`trailing-TRAILINGBACKSLASHTAIL\\`,
        tail: "TRAILINGBACKSLASHTAIL",
      },
      {
        key: "password",
        secret: String.raw`unicode-\u0041-UNICODETAIL`,
        tail: "UNICODETAIL",
      },
      {
        key: "password",
        secret: String.raw`mixed-\"quote\\slash\nline\tstep\/end\u0041-COMBINEDTAIL\\\\`,
        tail: "COMBINEDTAIL",
      },
    ];

    for (const { key, secret, tail } of cases) {
      const sanitized = sanitizeEffectDiagnostic(`{"${key}":"${secret}"}`);
      expectSecretRemoved(sanitized, secret, tail);
    }
  });

  it("redacts every secret key through escaped and multiply escaped JSON", () => {
    const keys = [
      "password",
      "passwd",
      "apiKey",
      "api_key",
      "api-key",
      "accessToken",
      "access_token",
      "refreshToken",
      "clientSecret",
      "signing_secret",
      "bot_token",
      "secret",
      "token",
      "authorization",
    ];

    for (const key of keys) {
      const tail = `${key.replaceAll(/[^a-z]/gi, "")}VOCABTAIL`;
      const secret = `prefix-"${tail}`;
      const json = JSON.stringify({ [key]: secret });
      const escapedJson = JSON.stringify(json);
      const multiplyEscapedJson = JSON.stringify(escapedJson);
      const escapedSecret = jsonStringBody(jsonStringBody(secret));
      const multiplyEscapedSecret = jsonStringBody(escapedSecret);

      expectSecretRemoved(sanitizeEffectDiagnostic(escapedJson), escapedSecret, tail);
      expectSecretRemoved(
        sanitizeEffectDiagnostic(multiplyEscapedJson),
        multiplyEscapedSecret,
        tail,
      );
    }
  });

  it("redacts escaped values inside nested objects and array elements", () => {
    const nestedSecret = String.raw`nested-\"NESTEDOBJECTTAIL\\segment`;
    const arraySecret = String.raw`Basic array-\"ARRAYELEMENTTAIL\\`;
    const input =
      `{"outer":{"payload":{"password":"${nestedSecret}"}},` +
      `"responses":[{"authorization":"${arraySecret}"}]}`;

    const sanitized = sanitizeEffectDiagnostic(input);

    expectSecretRemoved(sanitized, nestedSecret, "NESTEDOBJECTTAIL");
    expectSecretRemoved(sanitized, arraySecret, "ARRAYELEMENTTAIL");
  });

  it("fails closed for an unterminated quoted secret", () => {
    const secret = String.raw`truncated-\"TRUNCATEDSECRETTAIL`;
    const sanitized = sanitizeEffectDiagnostic(`provider={"password":"${secret}`);

    expectSecretRemoved(sanitized, secret, "TRUNCATEDSECRETTAIL");
  });

  it("redacts quoted Basic authorization and signed query values", () => {
    const basicSecret = "QWxhZGRpbjpvcGVuIHNlc2FtZQ==";
    const signatureSecret = "signed-query-value-123456";
    const tokenSecret = "query-token-value-123456";
    const sanitized = sanitizeEffectDiagnostic(
      `{"authorization":"Basic ${basicSecret}","url":"https://files.test/a?X-Amz-Signature=${signatureSecret}&access_token=${tokenSecret}"}`,
    );

    expect(sanitized).not.toContain(basicSecret);
    expect(sanitized).not.toContain(signatureSecret);
    expect(sanitized).not.toContain(tokenSecret);
    expect(sanitized).toContain("authorization");
    expect(sanitized).toContain("https://files.test/a?");
  });

  it("redacts ambiguity context values before the structured detail is serialized", () => {
    const contextSecret = "context-password-value";
    const authorizationSecret = "context-basic-value";
    const detail = buildEffectAmbiguityDetail({
      kind: "provider_delivery_timeout",
      summary: "Provider delivery timed out after 30 seconds",
      context: {
        responseBody: `{"nested":{"password":"${contextSecret}"}}`,
        authorization: `Basic ${authorizationSecret}`,
        password: 12345,
        token: null,
        provider: "mail-service",
      },
    });
    const persisted = JSON.stringify(detail);

    expect(persisted).not.toContain(contextSecret);
    expect(persisted).not.toContain(authorizationSecret);
    expect(persisted).not.toContain("12345");
    expect(detail.context).toMatchObject({
      authorization: "[REDACTED]",
      password: "[REDACTED]",
      token: "[REDACTED]",
      provider: "mail-service",
    });
    expect(detail.kind).toBe("provider_delivery_timeout");
    expect(detail.summary).toContain("Provider delivery timed out");
  });

  it("redacts escaped quoted values throughout ambiguity detail context", () => {
    const objectSecret = String.raw`context-\"CONTEXTOBJECTTAIL\\segment`;
    const arraySecret = String.raw`Basic context-array-\"CONTEXTARRAYTAIL\\`;
    const detail = buildEffectAmbiguityDetail({
      kind: "dispatch_outcome_unresolved",
      summary: "Provider returned encoded diagnostics",
      context: {
        nested: { responseBody: `{"password":"${objectSecret}"}` },
        responses: [{ responseBody: `{"authorization":"${arraySecret}"}` }],
      },
    });
    const persisted = JSON.stringify(detail);

    expectSecretRemoved(persisted, objectSecret, "CONTEXTOBJECTTAIL");
    expectSecretRemoved(persisted, arraySecret, "CONTEXTARRAYTAIL");
  });

  it("recursively redacts structured context objects and array elements", () => {
    const depthTwoSecret = "depth-two-password-value";
    const depthThreeSecret = "depth-three-api-key-value";
    const arraySecret = "array-authorization-value";
    const detail = buildEffectAmbiguityDetail({
      kind: "dispatch_outcome_unresolved",
      summary: "Provider response was structurally ambiguous",
      context: {
        depthTwo: { password: depthTwoSecret },
        depthThree: { response: { apiKey: depthThreeSecret } },
        responses: [{ headers: { authorization: `Basic ${arraySecret}` } }],
        mixed: { a: { password: 12345, token: null, secret: false } },
        readable: { provider: "mail-service" },
      },
    });
    const persisted = JSON.stringify(detail);

    for (const secret of [depthTwoSecret, depthThreeSecret, arraySecret, "12345", "false"]) {
      expect(persisted).not.toContain(secret);
    }
    expect(persisted).not.toContain('"token":null');
    expect(persisted).toContain('"provider":"mail-service"');
    expect(detail.kind).toBe("dispatch_outcome_unresolved");
  });

  it("terminates on cyclic structured context without leaking nested secrets", () => {
    const cyclicSecret = "cyclic-api-key-value";
    const cyclic: Record<string, EffectAmbiguityContextValue> = {
      apiKey: cyclicSecret,
    };
    cyclic.self = cyclic;

    const detail = buildEffectAmbiguityDetail({
      kind: "dispatch_outcome_unresolved",
      summary: "Cyclic provider response",
      context: { nested: cyclic },
    });
    const persisted = JSON.stringify(detail);

    expect(persisted).not.toContain(cyclicSecret);
    expect(persisted).toContain("[CIRCULAR]");
    expect(detail.kind).toBe("dispatch_outcome_unresolved");
  });

  it("bounds hostile structured context depth and breadth before serialization", () => {
    const depthSecret = "beyond-depth-password-value";
    const breadthSecret = "beyond-breadth-password-value";
    let deeplyNested: EffectAmbiguityContextValue = { password: depthSecret };
    for (let depth = 0; depth < 1_000; depth += 1) {
      deeplyNested = { next: deeplyNested };
    }
    const broad: Record<string, EffectAmbiguityContextValue> = {};
    for (let index = 0; index < 1_000; index += 1) {
      broad[`item${String(index)}`] = `diagnostic-${String(index)}`;
    }
    broad.password = breadthSecret;

    const detail = buildEffectAmbiguityDetail({
      kind: "dispatch_outcome_unresolved",
      summary: "Hostile provider response was bounded",
      context: { deeplyNested, broad },
    });
    const persisted = JSON.stringify(detail);

    expect(persisted.length).toBeLessThanOrEqual(4_096);
    expect(persisted).not.toContain(depthSecret);
    expect(persisted).not.toContain(breadthSecret);
    expect(persisted).toContain("[TRUNCATED]");
  });

  it("redacts before bounding so no truncated secret prefix survives", () => {
    const secret = "Z9LEAKFRAGMENT-tail";
    const input = `${"x".repeat(2_028)} "password":"${secret}"`;

    const sanitized = sanitizeEffectDiagnostic(input);

    expect(sanitized).toHaveLength(2_048);
    expect(sanitized).not.toContain(secret);
    expect(sanitized).not.toContain(secret.slice(0, 7));
  });

  it("keeps non-secret diagnostics readable and preserves the classification kind", () => {
    const detail = buildEffectAmbiguityDetail({
      kind: "Dispatch Outcome Unresolved",
      summary: "Provider accepted the request but no receipt was returned",
      context: { provider: "mail-service", attempt: 2 },
    });

    expect(detail).toEqual({
      version: 1,
      kind: "dispatch_outcome_unresolved",
      summary: "Provider accepted the request but no receipt was returned",
      context: { provider: "mail-service", attempt: 2 },
    });
    expect(sanitizeEffectDiagnostic("Provider accepted request id receipt-123")).toBe(
      "Provider accepted request id receipt-123",
    );
  });

  it("does not regress standalone tokens, credentialed URLs, or Authorization headers", () => {
    const bearerSecret = "standalone-bearer-token-123456";
    const repositorySecret = "ghp_abcdefghijklmnopqrstuvwxyz";
    const jwtSecret = "eyJheader1.eyJpayload1.signature1";
    const basicSecret = "QWxhZGRpbjpvcGVuIHNlc2FtZQ==";
    const sanitized = sanitizeEffectDiagnostic(
      `Bearer ${bearerSecret} ${repositorySecret} ${jwtSecret} ` +
        `redis://operator:credential-value@cache.test/0 Authorization: Basic ${basicSecret}`,
    );

    for (const secret of [
      bearerSecret,
      repositorySecret,
      jwtSecret,
      "credential-value",
      basicSecret,
    ]) {
      expect(sanitized).not.toContain(secret);
    }
  });
});

it("keeps unexpected exception details out of persisted diagnostics and ambiguity summaries", () => {
  const failure = new Error("Failed query: private-marker /srv/schema.ts params: secret-value", {
    cause: Object.assign(new Error("database-private-detail"), { code: "40P01" }),
  });
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    expect(sanitizeEffectDiagnostic(failure)).toBe("Internal server error");
    const detail = buildEffectAmbiguityDetail({
      kind: "dispatch_outcome_unresolved",
      summary: failure,
    });
    expect(detail.summary).toBe("Internal server error");
    expect(JSON.stringify(detail)).not.toContain("private-marker");
    expect(log.mock.calls[0]).toContain(failure);
  } finally {
    log.mockRestore();
  }
});

describe("proven-unsent contention", () => {
  it("classifies cause chains without broadening other failures or prior sends", async () => {
    const { createSendWitness, classifyUnsentContention, isLockContention } =
      await import("@/server/task-state/effects/lock-contention");
    const { LifecyclePolicyBusyError } = await import("@/server/db/lifecycle-policy-busy");
    const { LockContentionBusyError } = await import("@/server/db/lock-contention-busy");
    const busy = new Error("query", {
      cause: Object.assign(new Error("lock timeout"), { code: "55P03" }),
    });
    const witness = createSendWitness();
    for (const error of [
      busy,
      new LockContentionBusyError(),
      new Error("wrapped", { cause: new LifecyclePolicyBusyError() }),
    ]) {
      expect(isLockContention(error)).toBe(true);
      expect(classifyUnsentContention(error, { witness, claimedDispatchedAt: null })).toBe(true);
      expect(classifyUnsentContention(error, { witness, claimedDispatchedAt: new Date() })).toBe(
        false,
      );
    }
    witness.sendStarted = true;
    expect(classifyUnsentContention(busy, { witness, claimedDispatchedAt: null })).toBe(false);
    expect(isLockContention(Object.assign(new Error("deadlock"), { code: "40P01" }))).toBe(false);
    expect(isLockContention(new Error("busy, try again"))).toBe(false);
  });

  it.each(["before", "fence"] as const)(
    "certifies a failed %s hook but never post-dispatch contention",
    async (mode) => {
      const { withUnsentDispatchContention, createSendWitness } =
        await import("@/server/task-state/effects/lock-contention");
      const { UnsentDispatchContentionError } =
        await import("@/server/db/unsent-dispatch-contention");
      const busy = Object.assign(new Error("lock timeout"), { code: "55P03" });
      const send = vi.fn();
      const witness = createSendWitness();
      await expect(
        withUnsentDispatchContention(
          "stop policy",
          () => Promise.reject(busy),
          mode === "fence" ? send : undefined,
          witness,
        ),
      ).rejects.toBeInstanceOf(UnsentDispatchContentionError);
      expect(send).not.toHaveBeenCalled();
      expect(witness.sendStarted).toBe(false);
      await expect(
        withUnsentDispatchContention(
          "stop policy",
          (dispatch) => {
            dispatch?.();
            return Promise.reject(busy);
          },
          send,
          witness,
        ),
      ).rejects.toBe(busy);
      expect(witness.sendStarted).toBe(true);
      expect(send).toHaveBeenCalledOnce();
    },
  );

  it("retries historical NOWAIT reads only before the socket send", async () => {
    const { withUnsentDispatchContentionRetry } =
      await import("@/server/task-state/effects/lock-contention");
    const { contentionRetryClock } = await import("@/server/db/retry");
    using sleep = vi.spyOn(contentionRetryClock, "sleep").mockResolvedValue(undefined);
    const busy = Object.assign(new Error("row lock busy"), { code: "55P03" });
    const send = vi.fn();
    const run = vi
      .fn((dispatch: (() => void) | undefined) => {
        dispatch?.();
        return Promise.reject(busy);
      })
      .mockRejectedValueOnce(busy);
    await expect(
      withUnsentDispatchContentionRetry("historical read", run, send, "nowait_read"),
    ).rejects.toBe(busy);
    expect(run).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledOnce();
    expect(sleep).toHaveBeenCalledOnce();
  });

  it("names the innermost explicit lock site only for expected retry diagnostics", async () => {
    const { withLockSite } = await import("@/server/db/error");
    const busy = Object.assign(new Error("canceling statement due to lock timeout"), {
      code: "55P03",
    });
    await expect(
      withLockSite("outer", () => withLockSite("runtime capacity", () => Promise.reject(busy))),
    ).rejects.toBe(busy);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect(sanitizeEffectDiagnostic(busy, { expectedContention: true })).toContain(
        "lock contention at runtime capacity",
      );
      expect(log).not.toHaveBeenCalled();
      expect(sanitizeEffectDiagnostic(busy)).toBe("Internal server error");
      expect(log).toHaveBeenCalled();
      expect(Object.keys(busy)).not.toContain("lockSite");
    } finally {
      log.mockRestore();
    }
  });
});
