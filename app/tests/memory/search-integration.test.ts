import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ulid } from "ulid";
import { eq } from "drizzle-orm";
import { type PGlite } from "@electric-sql/pglite";
import {
  memories,
  memoryKinds,
  projects,
  MEMORY_VISIBILITY_ALL,
  MEMORY_VISIBILITY_MANAGER,
  memoryChunks,
} from "@/server/db/schema";
import { UNC_KIND_NAME } from "@/server/engine/prompts/unc";
import { reindexProject } from "@/server/engine/memory/embedding/reindex";
import { searchMemoriesForRole } from "@/server/engine/memory/search";
import { resolveMemorySettings } from "@/server/engine/memory/embedding/settings";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { randomUUID } from "node:crypto";
import { resolveRrfFloor } from "@/server/engine/memory/embedding/rrf-floor";
import {
  DEFAULT_RRF_WEIGHTS,
  DEFAULT_RRF_K,
  DEFAULT_TIE_BREAK_EPSILON,
} from "@/server/engine/memory/embedding/config";

describe("search-embedding", () => {
  // Embedding-mode search embeds the query, so this suite needs the model.
  const run = process.env.SKIP_EMBED_TESTS ? describe.skip : describe;

  interface SeedRow {
    seq: number;
    description: string;
    content: string;
    visibility?: number;
    readOnly?: boolean;
    unc?: boolean;
  }

  async function seed(db: TestDb, rows: SeedRow[]): Promise<{ projectId: string }> {
    const { projectId } = await scaffoldTask(db);
    const entityKindId = ulid();
    const uncKindId = ulid();
    await db.insert(memoryKinds).values([
      { id: entityKindId, projectId, name: "entity", description: "Entity memories." },
      { id: uncKindId, projectId, name: UNC_KIND_NAME, description: "System guidance." },
    ]);
    const now = new Date();
    await db.insert(memories).values(
      rows.map((r) => ({
        id: ulid(),
        projectId,
        seq: r.seq,
        kindId: r.unc ? uncKindId : entityKindId,
        description: r.description,
        content: r.content,
        readOnly: r.readOnly ?? false,
        visibility: r.visibility ?? MEMORY_VISIBILITY_ALL,
        createdByAgentId: null,
        createdAt: now,
        updatedAt: now,
      })),
    );
    await reindexProject(db, projectId);
    return { projectId };
  }

  run("searchMemoriesForRole embedding mode", () => {
    let db: TestDb;
    let pglite: PGlite | undefined;

    beforeEach(async () => {
      ({ db, pglite } = await createTestDatabase());
    }, 60_000);
    afterEach(async () => {
      if (pglite) await destroyTestDatabase(pglite);
      pglite = undefined;
    }, 60_000);

    it("ranks by max(description, best content-chunk) — surfaces content-only matches", async () => {
      const { projectId } = await seed(db, [
        {
          seq: 1,
          description: "Database connection pooling configuration and limits",
          content: "This entry is about something else entirely, gardening tips and recipes.",
        },
        {
          seq: 2,
          description: "Widget rendering pipeline internals",
          content:
            "To raise throughput, tune the database connection pool size and the idle timeout.",
        },
        {
          seq: 3,
          description: "Holiday calendar and office closure dates",
          content: "The office is closed on public holidays and the last week of December.",
        },
      ]);

      // Embedding ON: seq 1 matches via description, seq 2 via a content chunk.
      // With limit 2, both must outrank the unrelated seq 3.
      const top2 = await searchMemoriesForRole(db, {
        projectId,
        roleKind: "coordinator",
        query: "connection pooling",
        embeddingSearch: true,
        limit: 2,
        skip: 0,
      });
      expect(new Set(top2.map((r) => r.seq))).toEqual(new Set([1, 2]));
    });

    it("tsquery mode (flag off) matches description only — misses content-only matches", async () => {
      const { projectId } = await seed(db, [
        {
          seq: 1,
          description: "Database connection pooling configuration and limits",
          content: "This entry is about something else entirely, gardening tips and recipes.",
        },
        {
          seq: 2,
          description: "Widget rendering pipeline internals",
          content:
            "To raise throughput, tune the database connection pool size and the idle timeout.",
        },
      ]);

      const rows = await searchMemoriesForRole(db, {
        projectId,
        roleKind: "coordinator",
        query: "connection pooling",
        embeddingSearch: false,
        limit: 20,
        skip: 0,
      });
      const seqs = rows.map((r) => r.seq);
      expect(seqs).toContain(1);
      expect(seqs).not.toContain(2); // description "Widget rendering" doesn't match
    });

    it("chunk-driven hit carries an original-span snippet; description-driven hit does not", async () => {
      const seq2Content =
        "To raise throughput, tune the database connection pool size and the idle timeout.";
      const { projectId } = await seed(db, [
        {
          seq: 1,
          description: "Database connection pooling configuration and limits",
          content: "This entry is about something else entirely, gardening tips and recipes.",
        },
        {
          seq: 2,
          description: "Widget rendering pipeline internals",
          content: seq2Content,
        },
      ]);

      const rows = await searchMemoriesForRole(db, {
        projectId,
        roleKind: "coordinator",
        query: "connection pooling",
        embeddingSearch: true,
        epsilon: 0,
        limit: 20,
        skip: 0,
      });
      const bySeq = new Map(rows.map((r) => [r.seq, r]));

      // seq 1 matched via its description → no snippet.
      expect(bySeq.get(1)?.matchedChunk).toBeNull();

      // seq 2 matched via a content chunk → snippet present and an original-span
      // slice of the raw content (whitespace-collapsed substring, not embedded text).
      const snippet = bySeq.get(2)?.matchedChunk;
      expect(snippet).toBeTruthy();
      expect(seq2Content.replace(/\s+/g, " ")).toContain(snippet ?? "<none>");
    });

    it("ε head-start flips a near-tie toward the description (suppresses the snippet)", async () => {
      const { projectId } = await seed(db, [
        {
          seq: 1,
          description: "Database connection pooling configuration and limits",
          content: "This entry is about something else entirely, gardening tips and recipes.",
        },
        {
          seq: 2,
          description: "Widget rendering pipeline internals",
          content:
            "To raise throughput, tune the database connection pool size and the idle timeout.",
        },
      ]);

      const base = {
        projectId,
        roleKind: "coordinator" as const,
        query: "connection pooling",
        embeddingSearch: true,
        limit: 20,
        skip: 0,
      };

      // No head-start: seq 2 surfaces via its content chunk → snippet present.
      const noEps = await searchMemoriesForRole(db, { ...base, epsilon: 0 });
      expect(noEps.find((r) => r.seq === 2)?.matchedChunk).toBeTruthy();

      // Large head-start: every description cosine gets +1, dwarfing any chunk
      // cosine → seq 2 is reclassified description-driven (no snippet) and the
      // description-matching seq 1 outranks it.
      const bigEps = await searchMemoriesForRole(db, { ...base, epsilon: 1 });
      expect(bigEps.find((r) => r.seq === 2)?.matchedChunk).toBeNull();
      const order = bigEps.map((r) => r.seq);
      expect(order.indexOf(1)).toBeLessThan(order.indexOf(2));
    });

    it("lexical mode returns null snippets", async () => {
      const { projectId } = await seed(db, [
        {
          seq: 1,
          description: "Database connection pooling configuration and limits",
          content: "Tune the database connection pool size and the idle timeout for throughput.",
        },
      ]);

      const rows = await searchMemoriesForRole(db, {
        projectId,
        roleKind: "coordinator",
        query: "connection pooling",
        embeddingSearch: false,
        limit: 20,
        skip: 0,
      });
      expect(rows.length).toBeGreaterThan(0);
      for (const r of rows) expect(r.matchedChunk).toBeNull();
    });

    it("preserves visibility, unc, and read-only exclusion in embedding mode", async () => {
      const { projectId } = await seed(db, [
        {
          seq: 1,
          description: "Visible worker memory about deployment runbooks",
          content: "Deployment runbooks describe the rollout and rollback steps.",
        },
        {
          seq: 2,
          description: "Manager-only secret about deployment runbooks",
          content: "Manager deployment runbooks with sensitive escalation contacts.",
          visibility: MEMORY_VISIBILITY_MANAGER,
        },
        {
          seq: 3,
          description: "Read-only injected memory about deployment runbooks",
          content: "Read-only deployment runbooks already in the prompt.",
          readOnly: true,
        },
        {
          seq: 4,
          description: "Unc guidance about deployment runbooks",
          content: "System unc guidance covering deployment runbooks should never surface.",
          unc: true,
        },
      ]);

      const rows = await searchMemoriesForRole(db, {
        projectId,
        roleKind: "worker",
        query: "deployment runbooks",
        embeddingSearch: true,
        limit: 20,
        skip: 0,
      });
      const seqs = rows.map((r) => r.seq);
      expect(seqs).toContain(1);
      expect(seqs).not.toContain(2); // manager-only, not visible to worker
      expect(seqs).not.toContain(3); // read-only excluded
      expect(seqs).not.toContain(4); // unc excluded
    });
  });

  // ---------------------------------------------------------------------------
  // Group 2: relevance floor — recall and rejection
  // ---------------------------------------------------------------------------

  run("searchMemoriesForRole — relevance floor recall and rejection", () => {
    let db: TestDb;
    let pglite: PGlite | undefined;

    beforeEach(async () => {
      ({ db, pglite } = await createTestDatabase());
    }, 60_000);
    afterEach(async () => {
      if (pglite) await destroyTestDatabase(pglite);
      pglite = undefined;
    }, 60_000);

    it("on-topic query with corpus floor returns matching memories", async () => {
      // A topically tight corpus so cross-memory cosines are high and the floor
      // is set well above the score of a completely off-topic query.
      const { projectId } = await seed(db, [
        {
          seq: 1,
          description: "Continuous integration pipeline configuration and triggers",
          content:
            "CI pipelines run on every pull request. Configure triggers, cache, and artifact uploads in ci.yml.",
        },
        {
          seq: 2,
          description: "Deployment rollback strategy and runbook",
          content:
            "To roll back a broken deployment, revert the merge commit and re-trigger the pipeline.",
        },
        {
          seq: 3,
          description: "Staging environment promotion workflow",
          content:
            "Promote a build from staging to production by approving the deploy gate in the pipeline dashboard.",
        },
      ]);

      // reindexProject (called inside seed) persists search_resolvedFloor.
      const [projRow] = await db
        .select({ memorySettings: projects.memorySettings })
        .from(projects)
        .where(eq(projects.id, projectId))
        .limit(1);
      const settings = resolveMemorySettings(projRow?.memorySettings);
      const floor = settings.search_resolvedFloor;

      // The floor must have been resolved (corpus has ≥ 2 indexable memories).
      expect(floor).not.toBeNull();

      // On-topic query: should survive the floor filter.
      const onTopic = await searchMemoriesForRole(db, {
        projectId,
        roleKind: "coordinator",
        query: "deployment pipeline rollback",
        embeddingSearch: true,
        floor,
        limit: 20,
        skip: 0,
      });
      expect(onTopic.length).toBeGreaterThan(0);
      // At least one of the deployment-related memories must be returned.
      expect(onTopic.some((r) => r.seq === 2)).toBe(true);
    });

    it("off-topic/nonsense query with corpus floor returns empty (floor filters noise)", async () => {
      const { projectId } = await seed(db, [
        {
          seq: 1,
          description: "Continuous integration pipeline configuration and triggers",
          content:
            "CI pipelines run on every pull request. Configure triggers, cache, and artifact uploads in ci.yml.",
        },
        {
          seq: 2,
          description: "Deployment rollback strategy and runbook",
          content:
            "To roll back a broken deployment, revert the merge commit and re-trigger the pipeline.",
        },
        {
          seq: 3,
          description: "Staging environment promotion workflow",
          content:
            "Promote a build from staging to production by approving the deploy gate in the pipeline dashboard.",
        },
      ]);

      const [projRow] = await db
        .select({ memorySettings: projects.memorySettings })
        .from(projects)
        .where(eq(projects.id, projectId))
        .limit(1);
      const settings = resolveMemorySettings(projRow?.memorySettings);
      const floor = settings.search_resolvedFloor;
      expect(floor).not.toBeNull();

      // Off-topic query: cosine against all CI/deploy memories is far below the floor.
      const offTopic = await searchMemoriesForRole(db, {
        projectId,
        roleKind: "coordinator",
        query: "chocolate cake baking recipe",
        embeddingSearch: true,
        floor,
        limit: 20,
        skip: 0,
      });
      expect(offTopic).toHaveLength(0);
    });
  });

  // ---------------------------------------------------------------------------
  // Group 3: null-floor parity — floor: null and omitted floor equal today's behavior
  // ---------------------------------------------------------------------------

  run("searchMemoriesForRole — null-floor parity", () => {
    let db: TestDb;
    let pglite: PGlite | undefined;

    beforeEach(async () => {
      ({ db, pglite } = await createTestDatabase());
    }, 60_000);
    afterEach(async () => {
      if (pglite) await destroyTestDatabase(pglite);
      pglite = undefined;
    }, 60_000);

    it("off-topic query with floor: null returns the full ranked set (cold-start parity)", async () => {
      const { projectId } = await seed(db, [
        {
          seq: 1,
          description: "Continuous integration pipeline configuration and triggers",
          content:
            "CI pipelines run on every pull request. Configure triggers, cache, and artifact uploads in ci.yml.",
        },
        {
          seq: 2,
          description: "Deployment rollback strategy and runbook",
          content:
            "To roll back a broken deployment, revert the merge commit and re-trigger the pipeline.",
        },
        {
          seq: 3,
          description: "Staging environment promotion workflow",
          content:
            "Promote a build from staging to production by approving the deploy gate in the pipeline dashboard.",
        },
      ]);

      // null floor = no filter applied (byte-identical to pre-floor behavior).
      const noFloor = await searchMemoriesForRole(db, {
        projectId,
        roleKind: "coordinator",
        query: "chocolate cake baking recipe",
        embeddingSearch: true,
        floor: null,
        limit: 20,
        skip: 0,
      });
      expect(noFloor.length).toBeGreaterThan(0);
    });

    it("off-topic query with floor omitted returns the full ranked set (cold-start parity)", async () => {
      const { projectId } = await seed(db, [
        {
          seq: 1,
          description: "Continuous integration pipeline configuration and triggers",
          content:
            "CI pipelines run on every pull request. Configure triggers, cache, and artifact uploads in ci.yml.",
        },
        {
          seq: 2,
          description: "Deployment rollback strategy and runbook",
          content:
            "To roll back a broken deployment, revert the merge commit and re-trigger the pipeline.",
        },
        {
          seq: 3,
          description: "Staging environment promotion workflow",
          content:
            "Promote a build from staging to production by approving the deploy gate in the pipeline dashboard.",
        },
      ]);

      // floor omitted entirely = same as null (cold-start parity).
      const noFloor = await searchMemoriesForRole(db, {
        projectId,
        roleKind: "coordinator",
        query: "chocolate cake baking recipe",
        embeddingSearch: true,
        limit: 20,
        skip: 0,
      });
      expect(noFloor.length).toBeGreaterThan(0);
    });

    it("null-floor and omitted-floor return identical results", async () => {
      const { projectId } = await seed(db, [
        {
          seq: 1,
          description: "Continuous integration pipeline configuration and triggers",
          content: "CI pipelines run on every pull request and deployment commit.",
        },
        {
          seq: 2,
          description: "Deployment rollback strategy and runbook",
          content: "To roll back a broken deployment, revert the merge commit.",
        },
      ]);

      const base = {
        projectId,
        roleKind: "coordinator" as const,
        query: "chocolate cake baking recipe",
        embeddingSearch: true,
        limit: 20,
        skip: 0,
      };
      const withNull = await searchMemoriesForRole(db, { ...base, floor: null });
      const withOmit = await searchMemoriesForRole(db, { ...base });
      expect(withNull.map((r) => r.seq)).toEqual(withOmit.map((r) => r.seq));
    });
  });
});

describe("search-rrf", () => {
  // Embedding-dependent suites: guard with SKIP_EMBED_TESTS
  const run = process.env.SKIP_EMBED_TESTS ? describe.skip : describe;

  // ── Shared types + seed helpers ───────────────────────────────────────────────

  interface SeedRow {
    seq: number;
    description: string;
    content: string;
    visibility?: number;
    readOnly?: boolean;
    unc?: boolean;
  }

  async function seedCorpus(
    db: TestDb,
    rows: SeedRow[],
  ): Promise<{ projectId: string; entityKindId: string; uncKindId: string }> {
    const { projectId } = await scaffoldTask(db);
    const entityKindId = ulid();
    const uncKindId = ulid();
    await db.insert(memoryKinds).values([
      { id: entityKindId, projectId, name: "entity", description: "Entity memories." },
      { id: uncKindId, projectId, name: UNC_KIND_NAME, description: "System guidance." },
    ]);
    const now = new Date();
    await db.insert(memories).values(
      rows.map((r) => ({
        id: ulid(),
        projectId,
        seq: r.seq,
        kindId: r.unc ? uncKindId : entityKindId,
        description: r.description,
        content: r.content,
        readOnly: r.readOnly ?? false,
        visibility: r.visibility ?? MEMORY_VISIBILITY_ALL,
        createdByAgentId: null,
        createdAt: now,
        updatedAt: now,
      })),
    );
    await reindexProject(db, projectId);
    return { projectId, entityKindId, uncKindId };
  }

  // ── RRF integration tests (need real bge-small model) ─────────────────────────

  run("searchMemoriesForRole — RRF mode", () => {
    let db: TestDb;
    let pglite: PGlite | undefined;

    beforeEach(async () => {
      ({ db, pglite } = await createTestDatabase());
    }, 60_000);
    afterEach(async () => {
      if (pglite) await destroyTestDatabase(pglite);
      pglite = undefined;
    }, 60_000);

    // ── Filter parity across modes ──────────────────────────────────────────────

    it("applies identical eligibility filters as embedding and lexical modes", async () => {
      // All four filter axes (readOnly, visibility bit, unc kind, base visibility)
      // must behave the same regardless of mode. Seed one eligible memory and four
      // ineligible ones so a broken filter produces a distinct non-empty set.
      const { projectId } = await seedCorpus(db, [
        {
          seq: 1,
          description: "Deployment pipeline configuration and rollback steps",
          content: "Deploy using the CI pipeline and roll back via the revert command.",
          // eligible: MEMORY_VISIBILITY_ALL, readOnly=false, entity kind
        },
        {
          seq: 2,
          description: "Deployment pipeline configuration and rollback steps",
          content: "Deploy using the CI pipeline and roll back via the revert command.",
          readOnly: true,
          // ineligible: readOnly
        },
        {
          seq: 3,
          description: "Deployment pipeline configuration and rollback steps",
          content: "Deploy using the CI pipeline and roll back via the revert command.",
          visibility: MEMORY_VISIBILITY_MANAGER, // 4 — no worker or coordinator bit
          // ineligible for worker role
        },
        {
          seq: 4,
          description: "Deployment pipeline configuration and rollback steps",
          content: "Deploy using the CI pipeline and roll back via the revert command.",
          unc: true,
          // ineligible: unc kind
        },
        {
          seq: 5,
          description: "Staging environment promotion and canary release",
          content: "Promote the build from staging to production using the deploy gate.",
          // eligible: MEMORY_VISIBILITY_ALL, readOnly=false, entity kind
        },
      ]);

      const base = {
        projectId,
        roleKind: "worker" as const,
        query: "deployment pipeline rollback",
        limit: 20,
        skip: 0,
      };

      const rrfResult = await searchMemoriesForRole(db, { ...base, mode: "rrf" });
      const embeddingResult = await searchMemoriesForRole(db, { ...base, mode: "embedding" });
      const lexicalResult = await searchMemoriesForRole(db, { ...base, mode: "lexical" });

      const rrfSeqs = new Set(rrfResult.map((r) => r.seq));
      const embeddingSeqs = new Set(embeddingResult.map((r) => r.seq));
      const lexicalSeqs = new Set(lexicalResult.map((r) => r.seq));

      // seq=1 matches "deployment pipeline rollback" in all three modes for worker
      expect(rrfSeqs.has(1)).toBe(true);
      expect(embeddingSeqs.has(1)).toBe(true);
      expect(lexicalSeqs.has(1)).toBe(true);

      // seq=2 (readOnly), seq=3 (MEMORY_VISIBILITY_MANAGER — bit 4, worker needs bit 1),
      // seq=4 (unc kind) are excluded in every mode
      for (const excluded of [2, 3, 4]) {
        expect(rrfSeqs.has(excluded)).toBe(false);
        expect(embeddingSeqs.has(excluded)).toBe(false);
        expect(lexicalSeqs.has(excluded)).toBe(false);
      }
    });

    // ── weight=0 drops a leg ────────────────────────────────────────────────────

    it("rrfWeights.title=0 drops the title leg: title-only match loses ranking", async () => {
      // seq=1 has the keyword "kubernetes" only in its title (description).
      // seq=2 has "kubernetes" only in its chunk body (content), not the title.
      const { projectId } = await seedCorpus(db, [
        {
          seq: 1,
          description: "Kubernetes cluster management and scaling policies",
          content: "A general overview of container orchestration and deployment strategies.",
        },
        {
          seq: 2,
          description: "Container orchestration with Docker and resource limits",
          content:
            "Kubernetes pod scheduling, resource allocation, and cluster autoscaling configuration.",
        },
      ]);

      // Title-only leg (weight chunkLexical=0, embedding=0): only seq=1 can score
      // positively via the lt leg (its description contains "kubernetes"). The em leg
      // is still fetched (pool) but contributes 0 to scores; a small rrfFloor
      // (> 0 but below the minimum lt score) filters out zero-score memories so
      // the result set is exactly those with a title-lexical match.
      const minLtScore = 1.0 / (DEFAULT_RRF_K + 1); // minimum achievable when rank=1
      const titleOnly = await searchMemoriesForRole(db, {
        projectId,
        roleKind: "coordinator",
        query: "kubernetes",
        mode: "rrf",
        rrfWeights: { title: 1.0, chunkLexical: 0, embedding: 0 },
        rrfK: DEFAULT_RRF_K,
        rrfFloor: 1e-6, // exclude zero-score memories (those only in the em pool)
        limit: 20,
        skip: 0,
      });
      const titleOnlySeqs = titleOnly.map((r) => r.seq);
      expect(titleOnlySeqs).toContain(1); // title match → positive score from lt leg
      expect(titleOnlySeqs).not.toContain(2); // description lacks "kubernetes" → score=0, filtered
      expect(minLtScore).toBeGreaterThan(1e-6); // guard: floor doesn't accidentally cut valid rows

      // Chunk-lexical-only leg (weight title=0, embedding=0): only seq=2 can score
      // positively via the lc leg (its chunk body contains "kubernetes").
      const chunkOnly = await searchMemoriesForRole(db, {
        projectId,
        roleKind: "coordinator",
        query: "kubernetes",
        mode: "rrf",
        rrfWeights: { title: 0, chunkLexical: 1.0, embedding: 0 },
        rrfK: DEFAULT_RRF_K,
        rrfFloor: 1e-6, // exclude zero-score memories
        limit: 20,
        skip: 0,
      });
      const chunkOnlySeqs = chunkOnly.map((r) => r.seq);
      expect(chunkOnlySeqs).not.toContain(1); // body chunk lacks "kubernetes" → score=0, filtered
      expect(chunkOnlySeqs).toContain(2); // chunk body match → positive score from lc leg
    });

    // ── Deterministic output ordering ──────────────────────────────────────────

    it("returns results in a stable, seq-ascending order for equal-rank memories", async () => {
      // Three memories with identical descriptions and content — the embedding model
      // produces the same vector for identical text. In every leg, the secondary
      // sort is `seq ASC`, so seq=1 consistently ranks first, seq=2 second, seq=3
      // third, and the JS fusion preserves this order. Calling the search twice
      // must return the same result (determinism check).
      const desc = "Task coordination workflow for the coordinator agent";
      const content =
        "The coordinator reviews task assignments and delegates subtasks to worker agents.";
      const { projectId } = await seedCorpus(db, [
        { seq: 1, description: desc, content },
        { seq: 2, description: desc, content },
        { seq: 3, description: desc, content },
      ]);

      const callOnce = await searchMemoriesForRole(db, {
        projectId,
        roleKind: "coordinator",
        query: "task coordination worker agents",
        mode: "rrf",
        limit: 20,
        skip: 0,
      });
      const callTwice = await searchMemoriesForRole(db, {
        projectId,
        roleKind: "coordinator",
        query: "task coordination worker agents",
        mode: "rrf",
        limit: 20,
        skip: 0,
      });

      // Deterministic: same results on repeat calls.
      expect(callOnce.map((r) => r.seq)).toEqual(callTwice.map((r) => r.seq));

      // All three memories returned.
      expect(new Set(callOnce.map((r) => r.seq))).toEqual(new Set([1, 2, 3]));

      // The result list is seq-ascending (lower seq wins ties because it gets better
      // rank in every leg via each leg's secondary `seq ASC` sort, producing the
      // highest fused score for seq=1, then seq=2, then seq=3).
      const seqs = callOnce.map((r) => r.seq);
      expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    });

    // ── RRF floor ───────────────────────────────────────────────────────────────

    it("rrfFloor set to impossibly high value drops all results", async () => {
      const { projectId } = await seedCorpus(db, [
        {
          seq: 1,
          description: "Continuous integration pipeline configuration",
          content: "CI pipelines run on every pull request.",
        },
        {
          seq: 2,
          description: "Deployment rollback runbook",
          content: "Revert the merge commit and re-trigger the pipeline to roll back.",
        },
      ]);

      // Any fused RRF score is at most Σ w_i / k (when rank=0, but rank is 1-based).
      // The actual max is Σ w_i / (k+1). With defaults: (0.25+0.6+1.0)/(10+1) ≈ 0.17.
      // Setting floor=1.0 is above any possible fused score.
      const result = await searchMemoriesForRole(db, {
        projectId,
        roleKind: "coordinator",
        query: "deployment pipeline",
        mode: "rrf",
        rrfFloor: 1.0,
        limit: 20,
        skip: 0,
      });
      expect(result).toHaveLength(0);
    });

    it("rrfFloor=null returns results for an on-topic query (cold-start parity)", async () => {
      const { projectId } = await seedCorpus(db, [
        {
          seq: 1,
          description: "Continuous integration pipeline configuration",
          content: "CI pipelines run on every pull request and push to main.",
        },
        {
          seq: 2,
          description: "Deployment rollback runbook",
          content: "Revert the merge commit and re-trigger the pipeline to roll back.",
        },
      ]);

      const result = await searchMemoriesForRole(db, {
        projectId,
        roleKind: "coordinator",
        query: "deployment pipeline",
        mode: "rrf",
        rrfFloor: null,
        limit: 20,
        skip: 0,
      });
      expect(result.length).toBeGreaterThan(0);
    });

    // ── Snippet attribution ─────────────────────────────────────────────────────

    it("lc-driven hit carries matchedChunk; title-only hit does not", async () => {
      const seq2Content =
        "Tune the connection pool size and idle timeout for higher database throughput.";
      const { projectId } = await seedCorpus(db, [
        {
          seq: 1,
          description: "Database connection pool limits and configuration",
          content: "Generic configuration notes about deployment and monitoring.",
        },
        {
          seq: 2,
          description: "Widget rendering pipeline internals",
          content: seq2Content,
        },
      ]);

      const rows = await searchMemoriesForRole(db, {
        projectId,
        roleKind: "coordinator",
        query: "connection pool",
        mode: "rrf",
        limit: 20,
        skip: 0,
      });

      const bySeq = new Map(rows.map((r) => [r.seq, r]));
      // seq=1 matches via the title (description) lexical leg → no snippet.
      expect(bySeq.has(1)).toBe(true);
      expect(bySeq.get(1)?.matchedChunk).toBeNull();

      // seq=2 matches via the chunk body lexical leg → snippet present and
      // drawn from the original content span.
      expect(bySeq.has(2)).toBe(true);
      const snippet = bySeq.get(2)?.matchedChunk;
      expect(snippet).toBeTruthy();
      if (snippet) {
        expect(seq2Content.replace(/\s+/g, " ")).toContain(snippet.replace(/…$/, "").trim());
      }
    });

    // ── Mode mapping (drawer mapping) ──────────────────────────────────────────

    it("mode:'lexical' gives the same result set as embeddingSearch:false", async () => {
      const { projectId } = await seedCorpus(db, [
        {
          seq: 1,
          description: "Authentication token refresh and rotation policies",
          content: "Rotate tokens every 90 days and revoke on logout.",
        },
        {
          seq: 2,
          description: "Session cookie lifetime and SameSite settings",
          content: "Session cookies expire after 24 hours of inactivity.",
        },
      ]);

      const base = {
        projectId,
        roleKind: "coordinator" as const,
        query: "token rotation",
        limit: 20,
        skip: 0,
      };

      const viaMode = await searchMemoriesForRole(db, { ...base, mode: "lexical" });
      const viaFlag = await searchMemoriesForRole(db, { ...base, embeddingSearch: false });

      expect(viaMode.map((r) => r.seq)).toEqual(viaFlag.map((r) => r.seq));
    });

    it("mode:'embedding' gives the same result set as embeddingSearch:true", async () => {
      const { projectId } = await seedCorpus(db, [
        {
          seq: 1,
          description: "Authentication token refresh and rotation policies",
          content: "Rotate tokens every 90 days and revoke on logout.",
        },
        {
          seq: 2,
          description: "Session cookie lifetime and SameSite settings",
          content: "Session cookies expire after 24 hours of inactivity.",
        },
      ]);

      const base = {
        projectId,
        roleKind: "coordinator" as const,
        query: "token rotation session auth",
        limit: 20,
        skip: 0,
      };

      const viaMode = await searchMemoriesForRole(db, { ...base, mode: "embedding" });
      const viaFlag = await searchMemoriesForRole(db, { ...base, embeddingSearch: true });

      expect(viaMode.map((r) => r.seq)).toEqual(viaFlag.map((r) => r.seq));
    });

    it("neither mode nor embeddingSearch defaults to rrf", async () => {
      // "neither" means omit both; verify results differ from pure lexical (rrf
      // includes the embedding leg which can surface semantic matches).
      const { projectId } = await seedCorpus(db, [
        {
          seq: 1,
          description: "Continuous integration pipeline triggers",
          content: "CI pipelines run on push to main and pull request events.",
        },
        {
          seq: 2,
          description: "Widget rendering pipeline internals",
          content: "Tune the connection pool size and idle timeout for throughput.",
        },
      ]);

      // With no mode/embeddingSearch, the default mode is "rrf".
      const defaultResult = await searchMemoriesForRole(db, {
        projectId,
        roleKind: "coordinator",
        query: "deployment pipeline",
        limit: 20,
        skip: 0,
      });

      const explicitRrf = await searchMemoriesForRole(db, {
        projectId,
        roleKind: "coordinator",
        query: "deployment pipeline",
        mode: "rrf",
        limit: 20,
        skip: 0,
      });

      // Default (no mode) must be byte-identical to explicit mode:"rrf".
      expect(defaultResult.map((r) => r.seq)).toEqual(explicitRrf.map((r) => r.seq));
    });
  });

  // ── resolveRrfFloor — model-free unit tests ───────────────────────────────────
  // These use synthetic embeddings seeded directly into the DB (no model calls).

  /**
   * Unit vector at angle theta in the (axis0, axis1) plane of R^384.
   * Identical helper to the one in health.test.ts / dream-gardening.test.ts.
   */
  function rotVec(theta: number): number[] {
    const v = new Array(384).fill(0) as number[];
    v[0] = Math.cos(theta);
    v[1] = Math.sin(theta);
    return v;
  }

  /**
   * Normalized 384-dim unit vector along axis `axis` with small uniform noise.
   * Same helper used in graph-refresh.test.ts.
   */
  function makeVec(axis: number): number[] {
    const v = Array.from({ length: 384 }, (_, i) => (i === axis ? 1 : 0.01));
    const mag = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
    return v.map((x) => x / mag);
  }

  describe("resolveRrfFloor — model-free", () => {
    it("returns null when there are fewer than 2 indexable memories", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { projectId } = await scaffoldTask(db);
        const kindId = ulid();
        await db.insert(memoryKinds).values({
          id: kindId,
          projectId,
          name: "entity",
          description: "Entity memories.",
        });

        // Zero indexable memories → null
        let floor = await resolveRrfFloor(db, projectId, {
          percentile: 50,
          weights: DEFAULT_RRF_WEIGHTS,
          k: DEFAULT_RRF_K,
          epsilon: DEFAULT_TIE_BREAK_EPSILON,
        });
        expect(floor).toBeNull();

        // Exactly one indexable memory → still null (need ≥ 2)
        const now = new Date();
        await db.insert(memories).values({
          id: ulid(),
          projectId,
          seq: 1,
          kindId,
          description: "Deployment pipeline configuration",
          content: "Deploy via the CI pipeline on every pull request.",
          readOnly: false,
          visibility: MEMORY_VISIBILITY_ALL,
          createdByAgentId: null,
          createdAt: now,
          updatedAt: now,
          descriptionEmbedding: rotVec(0),
        });

        floor = await resolveRrfFloor(db, projectId, {
          percentile: 50,
          weights: DEFAULT_RRF_WEIGHTS,
          k: DEFAULT_RRF_K,
          epsilon: DEFAULT_TIE_BREAK_EPSILON,
        });
        expect(floor).toBeNull();
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("returns a finite positive number for a corpus with ≥ 2 indexable memories", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { projectId } = await scaffoldTask(db);
        const kindId = ulid();
        await db.insert(memoryKinds).values({
          id: kindId,
          projectId,
          name: "entity",
          description: "Entity memories.",
        });

        // Three memories with synthetic embeddings (rotVec) and text that overlaps
        // so the lexical legs (lt/lc) also produce hits during proxy calibration.
        // Memory descriptions share the word "deployment" so toOrQuery will
        // produce cross-memory matches in the lt leg.
        const now = new Date();
        const rows: {
          id: string;
          seq: number;
          description: string;
          content: string;
          theta: number;
          chunkAxis: number;
        }[] = [
          {
            id: ulid(),
            seq: 1,
            description: "Deployment pipeline configuration and triggers",
            content: "Deploy to production using the CI pipeline on push to main.",
            theta: 0,
            chunkAxis: 0,
          },
          {
            id: ulid(),
            seq: 2,
            description: "Deployment rollback strategy and runbook",
            content: "Roll back the deployment by reverting the merge commit.",
            theta: Math.PI / 4,
            chunkAxis: 1,
          },
          {
            id: ulid(),
            seq: 3,
            description: "Staging environment promotion workflow",
            content: "Promote the deployment build from staging to production via the deploy gate.",
            theta: Math.PI / 2,
            chunkAxis: 2,
          },
        ];

        for (const row of rows) {
          await db.insert(memories).values({
            id: row.id,
            projectId,
            seq: row.seq,
            kindId,
            description: row.description,
            content: row.content,
            readOnly: false,
            visibility: MEMORY_VISIBILITY_ALL,
            createdByAgentId: null,
            createdAt: now,
            updatedAt: now,
            descriptionEmbedding: rotVec(row.theta),
          });
          // Seed a chunk so the lc leg can also contribute cross-memory hits.
          await db.insert(memoryChunks).values({
            id: randomUUID(),
            memoryId: row.id,
            chunkIndex: 0,
            kind: "entity",
            text: row.content,
            charStart: 0,
            charEnd: row.content.length,
            vector: makeVec(row.chunkAxis),
          });
        }

        const floor = await resolveRrfFloor(db, projectId, {
          percentile: 50,
          weights: DEFAULT_RRF_WEIGHTS,
          k: DEFAULT_RRF_K,
          epsilon: DEFAULT_TIE_BREAK_EPSILON,
        });

        // A non-null finite positive score (each proxy scores at least the em leg).
        expect(floor).not.toBeNull();
        if (floor === null) throw new Error("floor should be non-null");
        expect(typeof floor).toBe("number");
        expect(Number.isFinite(floor)).toBe(true);
        expect(floor).toBeGreaterThan(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("excludes readOnly and unc-kind memories from the calibration corpus", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { projectId } = await scaffoldTask(db);
        const entityKindId = ulid();
        const uncKindId = ulid();
        await db.insert(memoryKinds).values([
          { id: entityKindId, projectId, name: "entity", description: "Entity memories." },
          { id: uncKindId, projectId, name: UNC_KIND_NAME, description: "System guidance." },
        ]);

        const now = new Date();
        // Only the two entity memories are indexable — readOnly and unc are excluded.
        // If exclusion is broken and the corpus becomes larger, the percentile still
        // comes back non-null; the test just confirms the function runs without error
        // and returns null when the eligible count is too small.
        await db.insert(memories).values([
          {
            id: ulid(),
            projectId,
            seq: 1,
            kindId: entityKindId,
            description: "Deployment pipeline triggers",
            content: "CI runs on push to main.",
            readOnly: true,
            visibility: MEMORY_VISIBILITY_ALL,
            createdByAgentId: null,
            createdAt: now,
            updatedAt: now,
            descriptionEmbedding: rotVec(0),
          },
          {
            id: ulid(),
            projectId,
            seq: 2,
            kindId: uncKindId,
            description: "System unc guidance",
            content: "System guidance memory.",
            readOnly: false,
            visibility: MEMORY_VISIBILITY_ALL,
            createdByAgentId: null,
            createdAt: now,
            updatedAt: now,
            descriptionEmbedding: rotVec(Math.PI / 4),
          },
        ]);

        // Both are excluded (readOnly or unc) → < 2 indexable → null
        const floor = await resolveRrfFloor(db, projectId, {
          percentile: 50,
          weights: DEFAULT_RRF_WEIGHTS,
          k: DEFAULT_RRF_K,
          epsilon: DEFAULT_TIE_BREAK_EPSILON,
        });
        expect(floor).toBeNull();
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("p80 percentile floor is higher than p20 (percentile parameter is respected)", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { projectId } = await scaffoldTask(db);
        const kindId = ulid();
        await db.insert(memoryKinds).values({
          id: kindId,
          projectId,
          name: "entity",
          description: "Entity memories.",
        });

        // Seed 4 diverse memories so the background pool has a range of scores.
        const now = new Date();
        const rows = [
          {
            id: ulid(),
            seq: 1,
            theta: 0,
            axis: 0,
            desc: "Deployment pipeline configuration",
            body: "Deploy via the CI pipeline for every pull request and push to main.",
          },
          {
            id: ulid(),
            seq: 2,
            theta: Math.PI / 4,
            axis: 1,
            desc: "Deployment rollback runbook",
            body: "Roll back the deployment by reverting the merge commit to the prior tag.",
          },
          {
            id: ulid(),
            seq: 3,
            theta: Math.PI / 2,
            axis: 2,
            desc: "Staging environment promotion",
            body: "Promote builds from staging to production using the deploy gate approval.",
          },
          {
            id: ulid(),
            seq: 4,
            theta: (3 * Math.PI) / 4,
            axis: 3,
            desc: "Feature flag configuration",
            body: "Toggle deployment feature flags in the configuration panel.",
          },
        ];

        for (const row of rows) {
          await db.insert(memories).values({
            id: row.id,
            projectId,
            seq: row.seq,
            kindId,
            description: row.desc,
            content: row.body,
            readOnly: false,
            visibility: MEMORY_VISIBILITY_ALL,
            createdByAgentId: null,
            createdAt: now,
            updatedAt: now,
            descriptionEmbedding: rotVec(row.theta),
          });
          await db.insert(memoryChunks).values({
            id: randomUUID(),
            memoryId: row.id,
            chunkIndex: 0,
            kind: "entity",
            text: row.body,
            charStart: 0,
            charEnd: row.body.length,
            vector: makeVec(row.axis),
          });
        }

        const opts = {
          weights: DEFAULT_RRF_WEIGHTS,
          k: DEFAULT_RRF_K,
          epsilon: DEFAULT_TIE_BREAK_EPSILON,
        };
        const p20 = await resolveRrfFloor(db, projectId, { ...opts, percentile: 20 });
        const p80 = await resolveRrfFloor(db, projectId, { ...opts, percentile: 80 });

        expect(p20).not.toBeNull();
        expect(p80).not.toBeNull();
        if (p20 === null || p80 === null) throw new Error("floors should be non-null");
        // Higher percentile → stricter (higher) floor.
        expect(p80).toBeGreaterThanOrEqual(p20);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});
