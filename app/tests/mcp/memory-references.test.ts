/* eslint-disable @typescript-eslint/no-restricted-types -- tests parse JSON-RPC responses and assert on loose shapes */
import { describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { JsonObject, JsonValue } from "@/lib/json-value";
import { memories, memoryConnections, memoryKinds, projects } from "@/server/db/schema";
import { registerMemoryTools } from "@/server/mcp/tools/memory";
import { okJson, errText } from "@/server/mcp/register-tools";
import { McpToolError } from "@/server/engine/delivery";
import {
  UNC_KIND_DESCRIPTION,
  UNC_KIND_NAME,
  UNC_SEED_MEMORIES,
} from "@/server/engine/prompts/unc";
import { must } from "../helpers/assert";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import type { TestDb } from "../helpers/db";
import { buildMcpSession, scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";

type ToolInput = Record<string, JsonValue>;

interface ToolResult {
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

type ToolHandler = (input: ToolInput) => Promise<ToolResult>;

interface MockServer {
  handlers: Map<string, ToolHandler>;
  server: McpServer;
}

function makeMockServer(): MockServer {
  const handlers = new Map<string, ToolHandler>();
  const fake = {
    registerTool(name: string, _config: object, handler: ToolHandler) {
      handlers.set(name, handler);
      return {
        enable() {
          /* noop */
        },
        disable() {
          /* noop */
        },
      };
    },
  };
  return { handlers, server: fake as unknown as McpServer };
}

function callHandler(
  handlers: Map<string, ToolHandler>,
  name: string,
  input: ToolInput,
): Promise<ToolResult> {
  const handler = must(handlers.get(name), `handler ${name}`);
  return handler(input);
}

function parseToolJson(result: ToolResult): JsonObject {
  const text = result.content[0]?.text ?? "{}";
  const parsed = JSON.parse(text) as JsonValue;
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`expected JSON object in tool result, got ${typeof parsed}`);
  }
  return parsed;
}

function expectOk(result: ToolResult): JsonObject {
  expect(result.isError ?? false).toBe(false);
  return parseToolJson(result);
}

function expectErr(result: ToolResult): string {
  expect(result.isError ?? false).toBe(true);
  const data = parseToolJson(result);
  const err = data.error;
  if (typeof err !== "string") throw new Error("expected string error field");
  return err;
}

function asNumber(v: JsonValue | undefined, name: string): number {
  if (typeof v !== "number") throw new Error(`expected number for ${name}`);
  return v;
}

function asStringArray(v: JsonValue | undefined): string[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v)) return undefined;
  return v.filter((x): x is string => typeof x === "string");
}

/** Emulates register-tools.ts runTool wrapper — swallows McpToolError into errText. */
function makeRunTool() {
  const runTool = async <T>(_toolName: string, _input: object, fn: () => Promise<T>) => {
    try {
      const data = await fn();
      // Mirror the production runTool's `withMcpMeta` unwrap so handlers that
      // return `withMcpMeta(wire, meta)` emit only `wire` on the JSON-RPC
      // response. Without this, the JSON shape on the wire becomes the
      // sentinel wrapper and downstream parsers break.
      const isObj = typeof data === "object" && data !== null;
      const brand = isObj ? (data as { _brand?: string })._brand : undefined;
      const wireData: JsonValue =
        brand === "__unc_with_meta__" ? (data as { data: JsonValue }).data : (data as JsonValue);
      return okJson(wireData);
    } catch (e) {
      const msg = e instanceof McpToolError ? e.message : e instanceof Error ? e.message : "error";
      return errText(msg);
    }
  };
  return runTool;
}

async function setupProject(
  db: TestDb,
  scaffold: ScaffoldResult,
): Promise<{ entityKindId: string; uncKindId: string }> {
  // Seed the unc kind (project.create normally does this; scaffoldTask doesn't
  // go through the tRPC caller so we replicate the relevant seed state here).
  const uncKindId = crypto.randomUUID();
  await db.insert(memoryKinds).values({
    id: uncKindId,
    projectId: scaffold.projectId,
    name: UNC_KIND_NAME,
    description: UNC_KIND_DESCRIPTION,
  });
  const now = new Date();
  const seedRows = UNC_SEED_MEMORIES.map((m, i) => ({
    id: crypto.randomUUID(),
    projectId: scaffold.projectId,
    seq: i + 1,
    description: m.description,
    kindId: uncKindId,
    content: m.content,
    readOnly: false,
    visibility: m.visibility,
    createdByAgentId: null,
    createdAt: now,
    updatedAt: now,
  }));
  await db.insert(memories).values(seedRows);

  // Add an "entity" kind so tests can save non-unc memories.
  const entityKindId = crypto.randomUUID();
  await db.insert(memoryKinds).values({
    id: entityKindId,
    projectId: scaffold.projectId,
    name: "entity",
    description: "Entity-type memories for tests.",
  });

  // All tests in this file exercise FTS/lexical behaviour. Pin to lexical mode
  // so the RRF em leg (which returns all indexed memories when the embedding
  // model is available) does not pollute "not.toContain" assertions.
  await db
    .update(projects)
    .set({ memorySettings: { search_mode: "lexical" } })
    .where(eq(projects.id, scaffold.projectId));

  return { entityKindId, uncKindId };
}

async function resolveMemoryId(db: TestDb, projectId: string, seq: number): Promise<string> {
  const rows = await db
    .select()
    .from(memories)
    .where(and(eq(memories.projectId, projectId), eq(memories.seq, seq)))
    .limit(1);
  return must(rows[0], `memory with seq ${String(seq)}`).id;
}

describe("memory-references integration", () => {
  // Merged: all six variants below exercise save_memory/update_memory/delete_memory
  // connection-row bookkeeping against the same scaffold+coordinator session. None
  // do full-text search, so there's no query/vocabulary interference between them —
  // each only asserts on IDs/rows it created itself.
  it("save_memory / update_memory / delete_memory maintain memoryConnections rows", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      await setupProject(db, scaffold);

      // Shared connection bookkeeping exercises the direct PAT writer.
      const session = buildMcpSession(scaffold, "coordinator", { source: "client_mcp" });
      const mock = makeMockServer();
      registerMemoryTools(mock.server, db, session, makeRunTool());

      // variant: save_memory with two references creates two connection rows
      {
        const aData = expectOk(
          await callHandler(mock.handlers, "save_memory", {
            description: "a",
            kind: "entity",
            content: "Plain content.",
          }),
        );
        expect(asStringArray(aData.warnings)).toEqual(["no_references"]);
        const aId = asNumber(aData.id, "a.id");

        const bData = expectOk(
          await callHandler(mock.handlers, "save_memory", {
            description: "b",
            kind: "entity",
            content: "Another plain.",
          }),
        );
        const bId = asNumber(bData.id, "b.id");

        const cData = expectOk(
          await callHandler(mock.handlers, "save_memory", {
            description: "references both",
            kind: "entity",
            content: `See [first](memory://${String(aId)}) and memory://${String(bId)}.`,
          }),
        );
        const cId = asNumber(cData.id, "c.id");

        const cDbId = await resolveMemoryId(db, scaffold.projectId, cId);
        const conns = await db
          .select()
          .from(memoryConnections)
          .where(eq(memoryConnections.fromMemory, cDbId));
        expect(conns).toHaveLength(2);
        const labels = conns
          .map((r) => r.label)
          .sort((x, y) => {
            if (x === null && y === null) return 0;
            if (x === null) return -1;
            if (y === null) return 1;
            return x.localeCompare(y);
          });
        expect(labels).toContain("first");
        expect(labels).toContain(null);
      }

      // variant: save_memory with duplicate target creates two rows disambiguated by position
      {
        const target = expectOk(
          await callHandler(mock.handlers, "save_memory", {
            description: "dup-target",
            kind: "entity",
            content: "Plain.",
          }),
        );
        const targetId = asNumber(target.id, "target.id");

        const dupData = expectOk(
          await callHandler(mock.handlers, "save_memory", {
            description: "references twice",
            kind: "entity",
            content: `First memory://${String(targetId)} then later memory://${String(targetId)}.`,
          }),
        );
        const dupId = asNumber(dupData.id, "dup.id");

        const fromId = await resolveMemoryId(db, scaffold.projectId, dupId);
        const conns = await db
          .select()
          .from(memoryConnections)
          .where(eq(memoryConnections.fromMemory, fromId));
        expect(conns).toHaveLength(2);
        const positions = conns.map((c) => c.position);
        expect(positions[0]).not.toBe(positions[1]);
      }

      // variant: save_memory with unresolved seq throws and inserts nothing
      {
        const before = await db
          .select()
          .from(memories)
          .where(eq(memories.projectId, scaffold.projectId));
        const beforeCount = before.length;

        const err = expectErr(
          await callHandler(mock.handlers, "save_memory", {
            description: "bad",
            kind: "entity",
            content: "See memory://999 for details.",
          }),
        );
        expect(err).toMatch(/memory:\/\/999/);

        const after = await db
          .select()
          .from(memories)
          .where(eq(memories.projectId, scaffold.projectId));
        expect(after.length).toBe(beforeCount);
      }

      // variant: save_memory with no refs returns no_references warning
      {
        const data = expectOk(
          await callHandler(mock.handlers, "save_memory", {
            description: "no refs",
            kind: "entity",
            content: "This content has no references at all.",
          }),
        );
        expect(asStringArray(data.warnings)).toEqual(["no_references"]);
      }

      // variant: update_memory adds and removes connection rows as content changes
      {
        const aData = expectOk(
          await callHandler(mock.handlers, "save_memory", {
            description: "upd-a",
            kind: "entity",
            content: "Plain.",
          }),
        );
        const aId = asNumber(aData.id, "upd-a.id");
        const bData = expectOk(
          await callHandler(mock.handlers, "save_memory", {
            description: "upd-b",
            kind: "entity",
            content: "Plain.",
          }),
        );
        const bId = asNumber(bData.id, "upd-b.id");
        const srcData = expectOk(
          await callHandler(mock.handlers, "save_memory", {
            description: "upd-src",
            kind: "entity",
            content: `memory://${String(aId)} and memory://${String(bId)}`,
          }),
        );
        const srcId = asNumber(srcData.id, "upd-src.id");

        const srcDbId = await resolveMemoryId(db, scaffold.projectId, srcId);
        let conns = await db
          .select()
          .from(memoryConnections)
          .where(eq(memoryConnections.fromMemory, srcDbId));
        expect(conns).toHaveLength(2);

        await callHandler(mock.handlers, "update_memory", {
          id: srcId,
          content: `only memory://${String(aId)} now`,
          rationale: "drop b",
        });
        conns = await db
          .select()
          .from(memoryConnections)
          .where(eq(memoryConnections.fromMemory, srcDbId));
        expect(conns).toHaveLength(1);

        await callHandler(mock.handlers, "update_memory", {
          id: srcId,
          content: `refs memory://${String(aId)} and memory://${String(bId)}`,
          rationale: "re-add b",
        });
        conns = await db
          .select()
          .from(memoryConnections)
          .where(eq(memoryConnections.fromMemory, srcDbId));
        expect(conns).toHaveLength(2);
      }

      // variant: delete_memory blocks on incoming references and succeeds after removal
      {
        const targetData = expectOk(
          await callHandler(mock.handlers, "save_memory", {
            description: "del-target",
            kind: "entity",
            content: "Plain.",
          }),
        );
        const targetId = asNumber(targetData.id, "del-target.id");
        const referrerData = expectOk(
          await callHandler(mock.handlers, "save_memory", {
            description: "del-referrer",
            kind: "entity",
            content: `Points at memory://${String(targetId)}.`,
          }),
        );
        const referrerId = asNumber(referrerData.id, "del-referrer.id");

        const errMsg = expectErr(
          await callHandler(mock.handlers, "delete_memory", { id: targetId }),
        );
        expect(errMsg).toMatch(new RegExp(`referenced by memories \\[${String(referrerId)}\\]`));

        await callHandler(mock.handlers, "update_memory", {
          id: referrerId,
          content: "No longer references anyone.",
          rationale: "cleanup",
        });

        const okResult = await callHandler(mock.handlers, "delete_memory", { id: targetId });
        expect(okResult.isError ?? false).toBe(false);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  // Merged: kind-scoped/vocabulary-isolated memory_search variants (unc default-hide,
  // stemming, pagination, kind+query combo, insertion-order fallback). Each variant's
  // corpus uses disjoint terms (run*/kafka/auth+arch/mcp) so query results can't bleed
  // across variants, including the exact-order toEqual check in the last variant.
  it("memory_search: kind filtering, stemming, pagination, kind+query combo, insertion-order fallback", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      await setupProject(db, scaffold);

      const session = buildMcpSession(scaffold, "coordinator");
      const mock = makeMockServer();
      registerMemoryTools(mock.server, db, session, makeRunTool());

      const save = async (description: string, kind = "entity") => {
        const data = expectOk(
          await callHandler(mock.handlers, "save_memory", {
            description,
            kind,
            content: "placeholder content.",
          }),
        );
        return asNumber(data.id, "save.id");
      };

      const extractIds = (data: JsonObject): number[] => {
        const arr = data.memories;
        if (!Array.isArray(arr)) throw new Error("expected memories array");
        const ids: number[] = [];
        for (const entry of arr) {
          if (entry !== null && typeof entry === "object" && !Array.isArray(entry)) {
            const id = entry.id;
            if (typeof id === "number") ids.push(id);
          }
        }
        return ids;
      };

      const extractKinds = (data: JsonObject): string[] => {
        const arr = data.memories;
        if (!Array.isArray(arr)) throw new Error("expected memories array");
        const kinds: string[] = [];
        for (const entry of arr) {
          if (entry !== null && typeof entry === "object" && !Array.isArray(entry)) {
            const k = entry.kind;
            if (typeof k === "string") kinds.push(k);
          }
        }
        return kinds;
      };

      const search = async (
        query: string,
        extra: Record<string, JsonValue> = {},
      ): Promise<number[]> =>
        extractIds(
          // Ranking assertions read the whole result set, not the default page.
          expectOk(
            await callHandler(mock.handlers, "memory_search", { query, limit: 100, ...extra }),
          ),
        );

      // variant: memory_search hides unc by default and surfaces it with explicit kind
      {
        const defaultKinds = extractKinds(
          expectOk(await callHandler(mock.handlers, "memory_search", {})),
        );
        expect(defaultKinds.every((k) => k !== UNC_KIND_NAME)).toBe(true);

        // Coordinator session sees only the coordinator-audience unc memories.
        const expectedCoordinatorCount = UNC_SEED_MEMORIES.filter(
          (m) => (m.visibility & 2) !== 0, // bit 1 = coordinator
        ).length;
        const uncKinds = extractKinds(
          expectOk(await callHandler(mock.handlers, "memory_search", { kind: UNC_KIND_NAME })),
        );
        expect(uncKinds.length).toBe(expectedCoordinatorCount);
        expect(uncKinds.every((k) => k === UNC_KIND_NAME)).toBe(true);
      }

      // variant: memory_search applies english stemming (running ~ runs ~ run)
      {
        const runningId = await save("running the migrations");
        const runsId = await save("runs on startup");
        const unrelatedId = await save("database schema");

        const hits = await search("run");
        expect(hits).toContain(runningId);
        expect(hits).toContain(runsId);
        expect(hits).not.toContain(unrelatedId);
      }

      // variant: memory_search supports skip/limit pagination with implicit-OR ranking
      {
        await save("kafka topic partition");
        await save("kafka consumer group");
        await save("kafka rebalance");
        await save("kafka offsets commit");
        await save("kafka broker config");

        const page1 = await search("kafka", { limit: 2 });
        const page2 = await search("kafka", { limit: 2, skip: 2 });

        expect(page1).toHaveLength(2);
        expect(page2).toHaveLength(2);
        // Pages are disjoint
        for (const id of page1) expect(page2).not.toContain(id);
      }

      // variant: memory_search combines kind filter with full-text query
      {
        // Add a second kind so we can exercise the kind filter.
        const archKindId = crypto.randomUUID();
        await db.insert(memoryKinds).values({
          id: archKindId,
          projectId: scaffold.projectId,
          name: "arch",
          description: "Architecture memories.",
        });

        const archHitId = await save("auth session token rotation", "arch");
        const archMissId = await save("rendering pipeline details", "arch");
        const entityHitId = await save("auth session storage", "entity");

        // Kind + query: only arch-kind rows matching the query come back.
        const archOnly = await search("auth session", { kind: "arch" });
        expect(archOnly).toContain(archHitId);
        expect(archOnly).not.toContain(archMissId);
        expect(archOnly).not.toContain(entityHitId);

        // Kind without query — returns all arch rows, excludes other kinds.
        const archAll = extractIds(
          expectOk(await callHandler(mock.handlers, "memory_search", { kind: "arch" })),
        );
        expect(archAll).toContain(archHitId);
        expect(archAll).toContain(archMissId);
        expect(archAll).not.toContain(entityHitId);

        // Unknown kind — surfaces a clear error.
        const err = expectErr(
          await callHandler(mock.handlers, "memory_search", { kind: "nonexistent" }),
        );
        expect(err).toMatch(/nonexistent/);
      }

      // variant: memory_search implicit-OR overrides insertion order with rank-based ordering
      // note: "mcp"/"tools"/"registration" vocabulary appears nowhere else in this
      // merged corpus (run*/kafka/auth+arch above), so the exact toEqual assertion on
      // the FULL unfiltered "mcp tools registration" result stays valid.
      {
        // Insertion order is deliberately INVERTED relative to the ideal rank:
        // weakest match first, strongest match last.
        const oneTermId = await save("mcp alone");
        const twoTermsId = await save("mcp tools here");
        const allThreeId = await save("mcp tools registration all");
        expect(oneTermId).toBeLessThan(twoTermsId);
        expect(twoTermsId).toBeLessThan(allThreeId);

        // No query — falls back to seq ASC (insertion order).
        const noQuery = await search("");
        const noQueryFiltered = noQuery.filter((id) =>
          [oneTermId, twoTermsId, allThreeId].includes(id),
        );
        expect(noQueryFiltered).toEqual([oneTermId, twoTermsId, allThreeId]);

        // With implicit OR query — ordering INVERTS to rank-based.
        const ranked = await search("mcp tools registration");
        expect(ranked).toEqual([allThreeId, twoTermsId, oneTermId]);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  // Merged: websearch-operator variants sharing alpha/beta/gamma/audit/foo/tracing and
  // mcp/server vocabulary. Safe together because every assertion here is toContain /
  // not.toContain / relative-length / indexOf-ordering — none depend on an exact,
  // unfiltered result set, so noise from sibling variants can't break them.
  it("memory_search: websearch operators, precedence, stopwords, and multi-term ranking", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      await setupProject(db, scaffold);

      const session = buildMcpSession(scaffold, "coordinator");
      const mock = makeMockServer();
      registerMemoryTools(mock.server, db, session, makeRunTool());

      const save = async (description: string) => {
        const data = expectOk(
          await callHandler(mock.handlers, "save_memory", {
            description,
            kind: "entity",
            content: "placeholder content.",
          }),
        );
        return asNumber(data.id, "save.id");
      };

      const extractIds = (data: JsonObject): number[] => {
        const arr = data.memories;
        if (!Array.isArray(arr)) throw new Error("expected memories array");
        const ids: number[] = [];
        for (const entry of arr) {
          if (entry !== null && typeof entry === "object" && !Array.isArray(entry)) {
            const id = entry.id;
            if (typeof id === "number") ids.push(id);
          }
        }
        return ids;
      };

      const search = async (query: string): Promise<number[]> =>
        extractIds(
          expectOk(await callHandler(mock.handlers, "memory_search", { query, limit: 100 })),
        );

      // variant: memory_search websearch syntax: phrase, implicit/explicit OR, AND, exclusion, ranking
      {
        // Phrase vs. token ordering
        const auditLogId = await save("audit log pipeline");
        const auditOfLogId = await save("audit of the log");

        // OR / AND corpus
        const alphaId = await save("alpha standalone");
        const betaId = await save("beta standalone");
        const alphaBetaId = await save("alpha and beta together");

        // Exclusion
        const fooId = await save("foo without b");
        const fooBarId = await save("foo bar together");

        // Ranking — more occurrences of token
        const rankHighId = await save("tracing tracing deep dive");
        const rankLowId = await save("tracing surface mention");

        // Phrase match — only the exact-phrase description matches
        const phraseHits = await search('"audit log"');
        expect(phraseHits).toContain(auditLogId);
        expect(phraseHits).not.toContain(auditOfLogId);

        // Explicit OR — both singletons + the combined one all match
        const orHits = await search("alpha OR beta");
        expect(orHits).toContain(alphaId);
        expect(orHits).toContain(betaId);
        expect(orHits).toContain(alphaBetaId);

        // Implicit OR (space-separated) — same recall as explicit OR
        const implicitOrHits = await search("alpha beta");
        expect(implicitOrHits).toContain(alphaId);
        expect(implicitOrHits).toContain(betaId);
        expect(implicitOrHits).toContain(alphaBetaId);

        // Explicit uppercase AND — only the combined one matches
        const andHits = await search("alpha AND beta");
        expect(andHits).toContain(alphaBetaId);
        expect(andHits).not.toContain(alphaId);
        expect(andHits).not.toContain(betaId);

        // Exclusion — "foo -bar" excludes anything with "bar"
        const excludeHits = await search("foo -bar");
        expect(excludeHits).toContain(fooId);
        expect(excludeHits).not.toContain(fooBarId);

        // Ranking — repeated term ranks above single occurrence
        const rankHits = await search("tracing");
        const highIdx = rankHits.indexOf(rankHighId);
        const lowIdx = rankHits.indexOf(rankLowId);
        expect(highIdx).toBeGreaterThanOrEqual(0);
        expect(lowIdx).toBeGreaterThanOrEqual(0);
        expect(highIdx).toBeLessThan(lowIdx);

        // Non-matching query — returns empty
        const noMatchHits = await search("zzz_nomatch_term");
        expect(noMatchHits).toHaveLength(0);

        // Quoted phrase + additional term — quote flips to AND (explicit mode).
        const phraseAndTermHits = await search('"audit log" pipeline');
        expect(phraseAndTermHits).toContain(auditLogId);
        expect(phraseAndTermHits).not.toContain(auditOfLogId);
      }

      // variant: memory_search respects operator precedence: AND-chain vs AND-then-OR
      {
        // Corpus chosen so each query produces a distinct result set.
        const abcId = await save("alpha beta gamma together"); // has all three
        const abId = await save("alpha beta pair"); // has alpha + beta only
        const cId = await save("gamma alone"); // has gamma only
        const aId = await save("alpha only"); // has alpha only
        const bId = await save("beta only"); // has beta only
        const unrelatedId = await save("completely unrelated"); // none

        // `a AND b AND c` — all three required. Only the all-three doc matches.
        const andChain = await search("alpha AND beta AND gamma");
        expect(andChain).toContain(abcId);
        expect(andChain).not.toContain(abId);
        expect(andChain).not.toContain(cId);
        expect(andChain).not.toContain(aId);
        expect(andChain).not.toContain(bId);
        expect(andChain).not.toContain(unrelatedId);

        // `a AND b OR c` — websearch precedence is AND > OR.
        const andThenOr = await search("alpha AND beta OR gamma");
        expect(andThenOr).toContain(abcId);
        expect(andThenOr).toContain(abId);
        expect(andThenOr).toContain(cId);
        expect(andThenOr).not.toContain(aId);
        expect(andThenOr).not.toContain(bId);
        expect(andThenOr).not.toContain(unrelatedId);

        // The two queries return different result sets — proves precedence matters.
        expect(andThenOr.length).toBeGreaterThan(andChain.length);
      }

      // variant: memory_search treats lowercase and/or as stopwords, not operators
      {
        const alphaId = await save("alpha solo");
        const betaId = await save("beta solo");
        const gammaId = await save("gamma unrelated");

        // Lowercase "or" is a stopword; the query becomes an implicit-OR of alpha/beta.
        const lowerOrHits = await search("alpha or beta");
        expect(lowerOrHits).toContain(alphaId);
        expect(lowerOrHits).toContain(betaId);
        expect(lowerOrHits).not.toContain(gammaId);

        // Lowercase "and" likewise — does NOT flip to AND semantics.
        const lowerAndHits = await search("alpha and beta");
        expect(lowerAndHits).toContain(alphaId);
        expect(lowerAndHits).toContain(betaId);
        expect(lowerAndHits).not.toContain(gammaId);
      }

      // variant: memory_search implicit-OR ranks documents matching more terms higher
      {
        // Mimics a real agent query like "mcp tools registration" — partial matches
        // should all come back, with the full match ranked highest.
        const allThreeId = await save("mcp tools registration overview");
        const twoTermsId = await save("mcp tools configuration");
        const oneTermId = await save("server registration flow");
        const unrelatedId = await save("completely unrelated content");

        const hits = await search("mcp tools registration");

        // All three partial matches appear; unrelated does not.
        expect(hits).toContain(allThreeId);
        expect(hits).toContain(twoTermsId);
        expect(hits).toContain(oneTermId);
        expect(hits).not.toContain(unrelatedId);

        // Ranking order: full-match > two-term > one-term
        const allIdx = hits.indexOf(allThreeId);
        const twoIdx = hits.indexOf(twoTermsId);
        const oneIdx = hits.indexOf(oneTermId);
        expect(allIdx).toBeLessThan(twoIdx);
        expect(twoIdx).toBeLessThan(oneIdx);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  // note: kept isolated per consolidation rules — this is an authorization/kind-gating
  // denial test (worker role blocked from unc-kind mutations + visibility filtering);
  // sharing a DB with unrelated variants risks masking a real authz regression.
  it("non-manager cannot create/update/delete unc memories", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      await setupProject(db, scaffold);

      const workerSession = buildMcpSession(scaffold, "worker");
      const mock = makeMockServer();
      registerMemoryTools(mock.server, db, workerSession, makeRunTool());

      const createErr = expectErr(
        await callHandler(mock.handlers, "save_memory", {
          description: "sneaky",
          kind: UNC_KIND_NAME,
          content: "Should not work.",
        }),
      );
      expect(createErr).toMatch(/manager/i);

      // Locate the worker-visible unc seed (Memory(worker)) and the
      // manager-visible one (Memory(manager)) by their seed order.
      const workerSeedIdx = UNC_SEED_MEMORIES.findIndex((m) => (m.visibility & 1) !== 0);
      const managerSeedIdx = UNC_SEED_MEMORIES.findIndex((m) => m.visibility === 4);
      expect(workerSeedIdx).toBeGreaterThanOrEqual(0);
      expect(managerSeedIdx).toBeGreaterThanOrEqual(0);
      const workerVisibleSeq = workerSeedIdx + 1;
      const managerOnlySeq = managerSeedIdx + 1;

      // Worker can get_memory on the worker-audience unc memory.
      const getOk = await callHandler(mock.handlers, "get_memory", { id: workerVisibleSeq });
      expect(getOk.isError ?? false).toBe(false);

      // Worker cannot see manager-audience unc memories — they look "not found".
      const getHidden = expectErr(
        await callHandler(mock.handlers, "get_memory", { id: managerOnlySeq }),
      );
      expect(getHidden).toMatch(/not found/i);

      // Worker cannot mutate the worker-visible unc memory either — kind guard rejects.
      const updErr = expectErr(
        await callHandler(mock.handlers, "update_memory", {
          id: workerVisibleSeq,
          content: "hijacked",
          rationale: "hijack",
        }),
      );
      expect(updErr).toMatch(/manager/i);

      const delErr = expectErr(
        await callHandler(mock.handlers, "delete_memory", { id: workerVisibleSeq }),
      );
      expect(delErr).toMatch(/manager/i);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  // Merged: both variants only exercise get_memory's linked_by rendering and don't
  // touch search/ranking, so there's no state-bleed risk between them.
  it("get_memory renders linked_by CSV for referenced and unreferenced memories", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      await setupProject(db, scaffold);

      const session = buildMcpSession(scaffold, "coordinator");
      const mock = makeMockServer();
      registerMemoryTools(mock.server, db, session, makeRunTool());

      // variant: get_memory lists inbound linking seqs as an ascending CSV
      {
        const target = expectOk(
          await callHandler(mock.handlers, "save_memory", {
            description: "target",
            kind: "entity",
            content: "Plain content.",
          }),
        );
        const targetSeq = asNumber(target.id, "target.id");

        // Two referrers created in order → their seqs are ascending; the CSV must
        // preserve ascending order regardless of anything else.
        const firstRef = expectOk(
          await callHandler(mock.handlers, "save_memory", {
            description: "first referrer",
            kind: "entity",
            content: `Points at memory://${String(targetSeq)}.`,
          }),
        );
        const secondRef = expectOk(
          await callHandler(mock.handlers, "save_memory", {
            description: "second referrer",
            kind: "entity",
            content: `Also points at [t](memory://${String(targetSeq)}).`,
          }),
        );
        const firstSeq = asNumber(firstRef.id, "firstRef.id");
        const secondSeq = asNumber(secondRef.id, "secondRef.id");

        const getRes = await callHandler(mock.handlers, "get_memory", { id: targetSeq });
        expect(getRes.isError ?? false).toBe(false);
        const text = getRes.content[0]?.text ?? "";
        expect(text).toContain(`linked_by: ${String(firstSeq)}, ${String(secondSeq)}`);
      }

      // variant: get_memory renders linked_by: NONE when nothing links to the memory
      {
        const lonely = expectOk(
          await callHandler(mock.handlers, "save_memory", {
            description: "lonely",
            kind: "entity",
            content: "Nothing references me.",
          }),
        );
        const lonelySeq = asNumber(lonely.id, "lonely.id");

        const getRes = await callHandler(mock.handlers, "get_memory", { id: lonelySeq });
        expect(getRes.isError ?? false).toBe(false);
        const text = getRes.content[0]?.text ?? "";
        expect(text).toContain("linked_by: NONE");
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
