import superjson from "superjson";
import { mcpStdioEnvValueSchema } from "@/lib/mcp-stdio";
import { mcpSecretBinding, mcpStdioSecretBinding } from "@/lib/sealed-secret";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { accountIntegrations, secrets } from "@/server/db/schema";
import { listEnvelopes, listProjection } from "@/server/kbs/secrets-store";
import { directoryRouter } from "@/server/trpc/routers/directory";
import { accountMcpRouter } from "@/server/trpc/routers/account-mcp";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { sealTestSecret, seedAccount } from "../helpers/secrets";

const URL = "https://mcp.example.test/api";
const REPLACEMENT_URL = "https://replacement.example.test/api";

async function setup() {
  const { db, pglite } = await createTestDatabase();
  const s = await scaffoldTask(db, { withWorker: false, repository: false });
  const now = new Date();
  const context = {
    db,
    session: {
      session: {
        id: "mcp-secrets-session",
        userId: s.userId,
        token: "synthetic-session-token",
        expiresAt: new Date(now.getTime() + 86400_000),
        createdAt: now,
        updatedAt: now,
        activeOrganizationId: s.accountId,
      },
      user: {
        id: s.userId,
        name: "MCP secrets",
        email: "mcp-secrets@example.test",
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
    },
  };
  const caller = accountMcpRouter.createCaller(context);
  const directory = directoryRouter.createCaller(context);
  const bearer = await sealTestSecret(
    db,
    s.accountId,
    "synthetic-bearer-1234",
    mcpSecretBinding("mcp-bearer", URL, ""),
  );
  const header = await sealTestSecret(
    db,
    s.accountId,
    "synthetic-header-5678",
    mcpSecretBinding("mcp-header", URL, "X-Token"),
  );
  const extraHeader = await sealTestSecret(
    db,
    s.accountId,
    "synthetic-extra-9012",
    mcpSecretBinding("mcp-header", URL, "X-Extra"),
  );
  const input = {
    accountId: s.accountId,
    alias: "synthetic-mcp",
    url: URL,
    authType: "bearer" as const,
    bearerToken: bearer,
    staticHeaders: { "X-Token": header, "X-Extra": extraHeader, "X-Absent": null },
  };
  return {
    db,
    pglite,
    caller,
    directory,
    accountId: s.accountId,
    bearer,
    header,
    extraHeader,
    input,
  };
}

describe("account MCP sealed credentials", () => {
  let s: Awaited<ReturnType<typeof setup>>;
  beforeEach(async () => {
    s = await setup();
  });
  afterEach(async () => {
    await destroyTestDatabase(s.pglite);
  });

  it("stores write-only stdio env and clears it only when launch identity changes", async () => {
    const token = await sealTestSecret(
      s.db,
      s.accountId,
      "synthetic-env-secret-1234",
      mcpStdioSecretBinding("npx", "@example/mcp@1", "API_TOKEN"),
    );
    const created = await s.caller.create({
      accountId: s.accountId,
      alias: "stdio",
      transport: "stdio",
      command: "npx",
      package: "@example/mcp@1",
      env: [["API_TOKEN", token]],
    });
    expect(created).toMatchObject({
      transport: "stdio",
      authType: "none",
      url: null,
      command: "npx",
      package: "@example/mcp@1",
      args: [],
      env: [{ name: "API_TOKEN", last4: token.last4 }],
    });
    const preserved = await s.caller.update({ id: created.id, args: ["--verbose"] });
    expect(preserved.env).toEqual(created.env);
    expect((await listEnvelopes(s.db, "account", created.id))["mcp_env:API_TOKEN"]).toEqual(
      token.envelope,
    );
    const changed = await s.caller.update({ id: created.id, package: "@example/mcp@2" });
    expect(changed.env).toEqual([]);
    expect(await listEnvelopes(s.db, "account", created.id)).toEqual({});
  });

  it("rejects transport changes, HTTP credentials and OAuth on stdio", async () => {
    const created = await s.caller.create({
      accountId: s.accountId,
      alias: "stdio",
      transport: "stdio",
      command: "uvx",
      package: "mcp-server-fetch",
    });
    await expect(s.caller.update({ id: created.id, transport: "http" })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await expect(s.caller.update({ id: created.id, bearerToken: s.bearer })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await expect(s.caller.initiateOAuth({ id: created.id })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await expect(s.caller.revokeOAuth({ id: created.id })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await expect(
      s.caller.create({
        accountId: s.accountId,
        alias: "missing-package",
        transport: "stdio",
        command: "npx",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("rejects invalid packages and args on create and update without changing persisted metadata", async () => {
    const base = {
      accountId: s.accountId,
      alias: "stdio",
      transport: "stdio" as const,
      command: "uvx" as const,
      package: "pkg[extra]",
    };
    const created = await s.caller.create(base);
    const before = await s.db.select().from(accountIntegrations);
    for (const patch of [
      ...["", "-pkg", "pkg name", "pkg\nname", "pkg\u0080", "é".repeat(129)].map((value) => ({
        package: value,
      })),
      { args: Array.from({ length: 65 }, () => "arg") },
      { args: ["é".repeat(513)] },
      { args: ["a\0b"] },
      { args: ["a\nb"] },
      { args: ["a\u007fb"] },
    ]) {
      await expect(s.caller.create({ ...base, alias: "invalid", ...patch })).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
      await expect(s.caller.update({ id: created.id, ...patch })).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
    }
    expect(await s.db.select().from(accountIntegrations)).toEqual(before);
    const boundary = await s.caller.update({
      id: created.id,
      package: "é".repeat(128),
      args: Array.from({ length: 64 }, () => "é".repeat(512)),
    });
    expect(boundary.args).toHaveLength(64);
  });

  it("rejects invalid and reserved env names and both overfull input representations", async () => {
    const base = {
      accountId: s.accountId,
      alias: "stdio",
      transport: "stdio" as const,
      command: "uvx" as const,
      package: "mcp-server-fetch",
    };
    const created = await s.caller.create(base);
    for (const name of [
      "",
      "1TOKEN",
      "HAS-DASH",
      "HAS SPACE",
      "A".repeat(129),
      "PATH",
      "pAtH",
      "HOME",
      "home",
      "XDG_CACHE_HOME",
      "xdg_custom",
      "UNC_TOKEN",
      "unc_custom",
      "LD_PRELOAD",
      "ld_custom",
      "DYLD_INSERT_LIBRARIES",
      "dyld_custom",
      "NODE_OPTIONS",
      "node_options",
    ]) {
      for (const env of [{ [name]: null }, [[name, null]] as [string, null][]]) {
        await expect(s.caller.create({ ...base, alias: "invalid", env })).rejects.toMatchObject({
          code: "BAD_REQUEST",
        });
        await expect(s.caller.update({ id: created.id, env })).rejects.toMatchObject({
          code: "BAD_REQUEST",
        });
      }
    }
    const entries: [string, null][] = Array.from({ length: 33 }, (_, i) => [
      `TOKEN_${String(i)}`,
      null,
    ]);
    for (const env of [entries, Object.fromEntries(entries)]) {
      await expect(s.caller.create({ ...base, alias: "invalid", env })).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
      await expect(s.caller.update({ id: created.id, env })).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
    }
    expect(
      (
        await s.caller.update({
          id: created.id,
          env: {
            _TOKEN: null,
            PATH_SUFFIX: null,
            HOME_TOKEN: null,
            NODE_OPTIONS_EXTRA: null,
            ["A".repeat(128)]: null,
          },
        })
      ).env,
    ).toEqual([]);
  });

  it("rejects all HTTP-only fields on stdio create and update and stdio fields on HTTP", async () => {
    const base = {
      accountId: s.accountId,
      alias: "stdio",
      transport: "stdio" as const,
      command: "npx" as const,
      package: "@example/mcp@1",
    };
    const created = await s.caller.create(base);
    const httpOnlyPatches: Partial<Parameters<typeof s.caller.create>[0]>[] = [
      { url: URL },
      { bearerToken: s.bearer },
      { bearerToken: null },
      { staticHeaders: {} },
      { staticHeaders: { "X-Token": s.header } },
      { oauthClientId: "client" },
      { oauthScopes: "read" },
      { authType: "oauth" as const },
      { authType: "bearer" as const },
    ];
    for (const patch of httpOnlyPatches) {
      await expect(s.caller.create({ ...base, alias: "invalid", ...patch })).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
      await expect(s.caller.update({ id: created.id, ...patch })).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
    }
    const http = await s.caller.create(s.input);
    await expect(s.caller.update({ id: http.id, transport: "stdio" })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    for (const patch of [
      { command: "npx" as const },
      { package: "pkg" },
      { args: [] },
      { env: {} },
    ]) {
      await expect(
        s.caller.create({ ...s.input, alias: "invalid", ...patch }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(s.caller.update({ id: http.id, ...patch })).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
    }
  });

  it.each(["command", "package"] as const)(
    "clears all env on %s changes and applies only newly bound replacements",
    async (field) => {
      const launch = { command: "npx" as const, package: "@example/mcp@1" };
      const env = await Promise.all(
        ["TOKEN_A", "TOKEN_B"].map(
          async (name) =>
            [
              name,
              await sealTestSecret(
                s.db,
                s.accountId,
                `secret-${name}`,
                mcpStdioSecretBinding(launch.command, launch.package, name),
              ),
            ] as const,
        ),
      );
      const created = await s.caller.create({
        accountId: s.accountId,
        alias: "stdio",
        transport: "stdio",
        ...launch,
        env: Object.fromEntries(env),
      });
      const changed =
        field === "command"
          ? { ...launch, command: "uvx" as const }
          : { ...launch, package: "@example/mcp@2" };
      const replacement = await sealTestSecret(
        s.db,
        s.accountId,
        "replacement-5678",
        mcpStdioSecretBinding(changed.command, changed.package, "TOKEN_A"),
      );
      const updated = await s.caller.update({
        id: created.id,
        ...changed,
        env: { TOKEN_A: replacement },
      });
      expect(updated.env).toEqual([{ name: "TOKEN_A", last4: "5678" }]);
      expect(await listEnvelopes(s.db, "account", created.id)).toEqual({
        "mcp_env:TOKEN_A": replacement.envelope,
      });
      expect(updated.lifecycleRevision).toBeGreaterThan(created.lifecycleRevision);
    },
  );

  it("rolls back launch identity changes when env target, purpose, label or account mismatches", async () => {
    const launch = { command: "npx" as const, package: "@example/mcp@1" };
    const token = await sealTestSecret(
      s.db,
      s.accountId,
      "original-secret",
      mcpStdioSecretBinding(launch.command, launch.package, "TOKEN"),
    );
    const created = await s.caller.create({
      accountId: s.accountId,
      alias: "stdio",
      transport: "stdio",
      ...launch,
      env: { TOKEN: token },
    });
    const before = await s.db.select().from(accountIntegrations);
    const other = await seedAccount(s.db, { slug: "foreign-stdio" });
    for (const [accountId, binding] of [
      [s.accountId, mcpStdioSecretBinding("uvx", "@example/mcp@2", "TOKEN")],
      [s.accountId, mcpStdioSecretBinding("npx", "other-package", "TOKEN")],
      [s.accountId, mcpStdioSecretBinding("npx", "@example/mcp@2", "token")],
      [s.accountId, mcpSecretBinding("mcp-header", URL, "TOKEN")],
      [other.id, mcpStdioSecretBinding("npx", "@example/mcp@2", "TOKEN")],
    ] as const) {
      const wrong = await sealTestSecret(s.db, accountId, "wrong-secret", binding);
      await expect(
        s.caller.update({ id: created.id, package: "@example/mcp@2", env: { TOKEN: wrong } }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(
        s.caller.create({
          accountId: s.accountId,
          alias: "invalid",
          transport: "stdio",
          command: "npx",
          package: "@example/mcp@2",
          env: { TOKEN: wrong },
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
    expect(await s.db.select().from(accountIntegrations)).toEqual(before);
    expect(await listEnvelopes(s.db, "account", created.id)).toEqual({
      "mcp_env:TOKEN": token.envelope,
    });
  });

  it("allows 32 stored env entries and rolls back an incremental 33rd entry", async () => {
    const env = Object.fromEntries(
      await Promise.all(
        Array.from({ length: 32 }, async (_, i) => {
          const name = `TOKEN_${String(i)}`;
          return [
            name,
            await sealTestSecret(
              s.db,
              s.accountId,
              `secret-${String(i)}`,
              mcpStdioSecretBinding("uvx", "pkg", name),
            ),
          ] as const;
        }),
      ),
    );
    const created = await s.caller.create({
      accountId: s.accountId,
      alias: "stdio",
      transport: "stdio",
      command: "uvx",
      package: "pkg",
      env,
    });
    expect(created.env).toHaveLength(32);
    const before = await listEnvelopes(s.db, "account", created.id);
    const extra = await sealTestSecret(
      s.db,
      s.accountId,
      "extra-secret",
      mcpStdioSecretBinding("uvx", "pkg", "EXTRA"),
    );
    await expect(
      s.caller.update({ id: created.id, args: ["changed"], env: { EXTRA: extra } }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await listEnvelopes(s.db, "account", created.id)).toEqual(before);
    expect((await s.directory.getAccountIntegration({ id: created.id })).args).toEqual([]);
    expect(
      (await s.caller.update({ id: created.id, env: { TOKEN_0: null, EXTRA: extra } })).env,
    ).toHaveLength(32);
  });

  it("exposes only env names and last4 across mutation, list and detail DTOs", async () => {
    const token = await sealTestSecret(
      s.db,
      s.accountId,
      "sensitive-stdio-secret-1234",
      mcpStdioSecretBinding("uvx", "pkg[extra]", "TOKEN"),
    );
    const created = await s.caller.create({
      accountId: s.accountId,
      alias: "stdio",
      transport: "stdio",
      command: "uvx",
      package: "pkg[extra]",
      env: { TOKEN: token },
    });
    const updated = await s.caller.update({
      id: created.id,
      args: ["--flag", "argument with spaces"],
    });
    const listed = (await s.directory.listAccountIntegrations({ accountId: s.accountId })).find(
      (row) => row.id === created.id,
    );
    const detail = await s.directory.getAccountIntegration({ id: created.id });
    for (const dto of [created, updated, listed, detail]) {
      expect(dto).toMatchObject({ env: [{ name: "TOKEN", last4: "1234" }] });
      const json = JSON.stringify(dto);
      expect(json).not.toContain("sensitive-stdio-secret");
      expect(json).not.toContain(token.envelope.ct);
      expect(json).not.toContain('"envelope"');
    }
    expect((await s.caller.update({ id: created.id, env: { TOKEN: null } })).env).toEqual([]);
  });

  it("validates stdio plaintext byte length and NUL before sealing", () => {
    expect(mcpStdioEnvValueSchema.safeParse("é".repeat(4096)).success).toBe(true);
    expect(mcpStdioEnvValueSchema.safeParse("é".repeat(4097)).success).toBe(false);
    expect(mcpStdioEnvValueSchema.safeParse("secret\0value").success).toBe(false);
  });

  it.each(["__proto__", "constructor", "prototype"])(
    "rejects reserved alias %s on create and rename",
    async (alias) => {
      const creation = s.caller.create({ ...s.input, alias });
      await expect(creation).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(creation).rejects.toThrow("reserved object key");
      expect(await s.db.select().from(accountIntegrations)).toEqual([]);
      const created = await s.caller.create(s.input);
      const rename = s.caller.update({ id: created.id, alias });
      await expect(rename).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(rename).rejects.toThrow("reserved object key");
    },
  );

  it.each(["record", "entries"] as const)(
    "stores and removes prototype-property header names via %s",
    async (format) => {
      const names = ["__proto__", "constructor", "prototype", "toString"];
      const values = await Promise.all(
        names.map(
          async (name) =>
            [
              name,
              await sealTestSecret(
                s.db,
                s.accountId,
                `header-${name}`,
                mcpSecretBinding("mcp-header", URL, name),
              ),
            ] as const,
        ),
      );
      const headerEntries = values.map(([name, secret]): [string, typeof secret] => [name, secret]);
      const input = {
        ...s.input,
        staticHeaders: format === "record" ? Object.fromEntries(values) : headerEntries,
      };
      const created = await s.caller.create(
        format === "record" ? input : superjson.parse<typeof input>(superjson.stringify(input)),
      );
      expect(created.staticHeaders.map((header) => header.name).sort()).toEqual([...names].sort());
      const envelopes = await listEnvelopes(s.db, "account", created.id);
      for (const [name, value] of values)
        expect(envelopes[`mcp_header:${name}`]).toEqual(value.envelope);
      const removals = names.map((name): [string, null] => [name, null]);
      const edit = {
        id: created.id,
        staticHeaders: format === "record" ? Object.fromEntries(removals) : removals,
      };
      const updated = await s.caller.update(
        format === "record" ? edit : superjson.parse<typeof edit>(superjson.stringify(edit)),
      );
      expect(updated.staticHeaders).toEqual([]);
    },
  );

  it("rejects same-account envelopes for a different URL, purpose or header name", async () => {
    const wrongUrl = await sealTestSecret(
      s.db,
      s.accountId,
      "synthetic-wrong-url",
      mcpSecretBinding("mcp-bearer", REPLACEMENT_URL),
    );
    await expect(s.caller.create({ ...s.input, bearerToken: wrongUrl })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await expect(s.caller.create({ ...s.input, bearerToken: s.header })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await expect(
      s.caller.create({ ...s.input, staticHeaders: { "X-Other": s.header } }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await s.db.select().from(secrets)).toEqual(
      expect.not.arrayContaining([expect.objectContaining({ scope: "account" })]),
    );
  });

  it("creates sealed rows and keeps a blank form's omitted bearer at the same URL", async () => {
    const created = await s.caller.create(s.input);
    expect(created).toMatchObject({
      bearerToken: { last4: "1234" },
      env: [],
      staticHeaders: [
        { name: "X-Extra", last4: "9012" },
        { name: "X-Token", last4: "5678" },
      ],
    });
    const envelopes = await listEnvelopes(s.db, "account", created.id);
    expect(envelopes).toEqual({
      mcp_bearer_token: s.bearer.envelope,
      "mcp_header:X-Extra": s.extraHeader.envelope,
      "mcp_header:X-Token": s.header.envelope,
    });
    const projection = await listProjection(s.db, "account", created.id);
    // A blank bearer input in the settings form submits undefined.
    const updated = await s.caller.update({ id: created.id, url: URL, bearerToken: undefined });
    expect(updated.bearerToken).toEqual({ last4: "1234" });
    expect(await listEnvelopes(s.db, "account", created.id)).toEqual(envelopes);
    expect(await listProjection(s.db, "account", created.id)).toEqual(projection);
    expect(JSON.stringify(updated)).not.toContain("synthetic-bearer-1234");
  });

  it("removes all bearer and header rows when the URL changes without replacements", async () => {
    const created = await s.caller.create(s.input);
    const updated = await s.caller.update({ id: created.id, url: REPLACEMENT_URL });
    expect(updated).toMatchObject({
      url: REPLACEMENT_URL,
      bearerToken: null,
      staticHeaders: [],
      env: [],
    });
    expect(await listProjection(s.db, "account", created.id)).toEqual([]);
  });

  it("keeps only supplied replacements when the URL changes", async () => {
    const created = await s.caller.create(s.input);
    const bearer = await sealTestSecret(
      s.db,
      s.accountId,
      "synthetic-new-bearer-2222",
      mcpSecretBinding("mcp-bearer", REPLACEMENT_URL, ""),
    );
    const header = await sealTestSecret(
      s.db,
      s.accountId,
      "synthetic-new-header-3333",
      mcpSecretBinding("mcp-header", REPLACEMENT_URL, "X-Token"),
    );
    const updated = await s.caller.update({
      id: created.id,
      url: REPLACEMENT_URL,
      bearerToken: bearer,
      staticHeaders: { "X-Token": header },
    });
    expect(updated).toMatchObject({
      bearerToken: { last4: "2222" },
      env: [],
      staticHeaders: [{ name: "X-Token", last4: "3333" }],
    });
    expect(await listEnvelopes(s.db, "account", created.id)).toEqual({
      mcp_bearer_token: bearer.envelope,
      "mcp_header:X-Token": header.envelope,
    });
  });

  it("deletes a null header and preserves the other credentials", async () => {
    const created = await s.caller.create(s.input);
    await s.caller.update({ id: created.id, staticHeaders: { "X-Token": null } });
    expect(await listEnvelopes(s.db, "account", created.id)).toEqual({
      mcp_bearer_token: s.bearer.envelope,
      "mcp_header:X-Extra": s.extraHeader.envelope,
    });
  });

  it("clears an explicitly null bearer without deleting headers", async () => {
    const created = await s.caller.create(s.input);
    await s.caller.update({ id: created.id, bearerToken: null });
    expect(await listEnvelopes(s.db, "account", created.id)).toEqual({
      "mcp_header:X-Extra": s.extraHeader.envelope,
      "mcp_header:X-Token": s.header.envelope,
    });
  });

  it.each(["none", "oauth"] as const)(
    "removes the bearer when authType changes to %s",
    async (authType) => {
      const created = await s.caller.create(s.input);
      const updated = await s.caller.update({ id: created.id, authType });
      expect(updated).toMatchObject({ authType, bearerToken: null, env: [] });
      expect(await listEnvelopes(s.db, "account", created.id)).toEqual({
        "mcp_header:X-Extra": s.extraHeader.envelope,
        "mcp_header:X-Token": s.header.envelope,
      });
    },
  );

  it.each(["bearer", "header"] as const)(
    "rejects another account's %s envelope on create and rolls back",
    async (field) => {
      const other = await seedAccount(s.db, { slug: "foreign-account" });
      const foreign = await sealTestSecret(
        s.db,
        other.id,
        "synthetic-foreign-secret",
        mcpSecretBinding(field === "bearer" ? "mcp-bearer" : "mcp-header", URL, "X-Foreign"),
      );
      const stored = await s.db.select().from(secrets);
      await expect(
        s.caller.create({
          ...s.input,
          ...(field === "bearer"
            ? { bearerToken: foreign }
            : { staticHeaders: { "X-Token": s.header, "X-Foreign": foreign } }),
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(await s.db.select().from(accountIntegrations)).toEqual([]);
      expect(await s.db.select().from(secrets)).toEqual(stored);
    },
  );

  it.each(["bearer", "header"] as const)(
    "rejects another account's %s envelope and rolls back a URL change",
    async (field) => {
      const created = await s.caller.create(s.input);
      const before = await listEnvelopes(s.db, "account", created.id);
      const projection = await listProjection(s.db, "account", created.id);
      const metadata = await s.db
        .select()
        .from(accountIntegrations)
        .where(eq(accountIntegrations.id, created.id));
      const other = await seedAccount(s.db, { slug: "foreign-account" });
      const foreign = await sealTestSecret(
        s.db,
        other.id,
        "synthetic-foreign-secret",
        mcpSecretBinding(
          field === "bearer" ? "mcp-bearer" : "mcp-header",
          REPLACEMENT_URL,
          "X-Foreign",
        ),
      );
      await expect(
        s.caller.update({
          id: created.id,
          url: REPLACEMENT_URL,
          ...(field === "bearer"
            ? { bearerToken: foreign }
            : { staticHeaders: { "X-Token": s.header, "X-Foreign": foreign } }),
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(await listEnvelopes(s.db, "account", created.id)).toEqual(before);
      expect(await listProjection(s.db, "account", created.id)).toEqual(projection);
      expect(
        await s.db.select().from(accountIntegrations).where(eq(accountIntegrations.id, created.id)),
      ).toEqual(metadata);
    },
  );
});
