import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AppDb } from "@/server/db/client";
import {
  RUNTIME_BACKED_MCP_EXTERNAL_WRITE_TOOLS,
  RUNTIME_BACKED_MCP_MUTATION_TOOLS,
  RUNTIME_BACKED_MCP_READ_ONLY_TOOLS,
  RUNTIME_BACKED_MCP_TOOLS,
  RUNTIME_IO_MCP_MUTATION_TOOLS,
  RUNTIME_MCP_MEMORY_MUTATION_TOOLS,
  RUNTIME_RESULT_MCP_MUTATION_TOOLS,
} from "@/server/mcp/mutation-authority";
import { POLL_TOOLS } from "@/server/mcp/poll-loop";
import {
  MCP_PAUSE_TOOL_POLICIES,
  mcpPauseToolPolicy,
  mcpToolBlockedByPause,
  taskPausedToolError,
} from "@/server/mcp/pause-gate";
import { okJson, unfencedMemoryMutationRunner, type RunTool } from "@/server/mcp/register-tools";

function toolSources(): string {
  const mcpDir = path.join(process.cwd(), "src", "server", "mcp");
  const productionRegistry = fs.readFileSync(path.join(mcpDir, "register-tools.ts"), "utf8");
  const modules = captures(productionRegistry, /from\s+["']\.\/tools\/([^"']+)["']/g);
  return [...new Set(modules)]
    .sort()
    .map((name) => fs.readFileSync(path.join(mcpDir, "tools", `${name}.ts`), "utf8"))
    .concat(fs.readFileSync(path.join(mcpDir, "channel-tools.ts"), "utf8"))
    .concat(fs.readFileSync(path.join(mcpDir, "composer-tools.ts"), "utf8"))
    .join("\n");
}

function captures(source: string, expression: RegExp): string[] {
  return [...source.matchAll(expression)].map((match) => match[1] ?? "").sort();
}

function registeredToolNames(source: string): string[] {
  return [
    ...captures(source, /registerTool\(\s*["']([^"']+)["']/g),
    ...captures(source, /\[\s*["']([^"']+)["'],\s*["'](?:readChannel|listParticipants)["']\s*\]/g),
  ].sort();
}

describe("runtime-backed MCP mutation inventory", () => {
  it("gives every actual registration an explicit pause disposition", () => {
    expect(Object.keys(MCP_PAUSE_TOOL_POLICIES).sort()).toEqual(
      [...new Set(registeredToolNames(toolSources()))].sort(),
    );
    expect(
      Object.entries(MCP_PAUSE_TOOL_POLICIES)
        .filter(([, policy]) => policy === "exception")
        .map(([tool]) => tool)
        .sort(),
    ).toEqual(["ask_user", "cancel_child", "cancel_task", "raise_blocker"]);
    expect(
      Object.entries(MCP_PAUSE_TOOL_POLICIES)
        .filter(([, policy]) => policy === "read_ack")
        .map(([tool]) => tool),
    ).toEqual(["get_todo"]);
    for (const tool of RUNTIME_BACKED_MCP_READ_ONLY_TOOLS) {
      expect(mcpPauseToolPolicy(tool), tool).toBe("read");
      expect(mcpToolBlockedByPause(tool), tool).toBe(false);
    }
    for (const tool of RUNTIME_BACKED_MCP_MUTATION_TOOLS) {
      const exempt = [
        "ask_user",
        "raise_blocker",
        "cancel_task",
        "cancel_child",
        "get_todo",
      ].includes(tool);
      expect(mcpToolBlockedByPause(tool), tool).toBe(!exempt);
      if (!exempt) expect(mcpPauseToolPolicy(tool), tool).toBe("mutation");
    }
  });

  it("fails closed on unknown or misspelled tool names", () => {
    for (const name of ["new_mutation", "", "Assign", "toString", "__proto__"]) {
      expect(() => mcpPauseToolPolicy(name), name).toThrow(/Unclassified MCP pause policy/);
      expect(() => mcpToolBlockedByPause(name), name).toThrow(/Unclassified MCP pause policy/);
    }
  });

  it.each([
    ["coordinator", false, "ask_user"],
    ["coordinator", true, "ask_user"],
    ["manager", false, "ask_user"],
    ["worker", false, "raise_blocker"],
  ] as const)("directs %s (goalie=%s) to the correct unblock tool", (role, isGoalie, tool) => {
    expect(taskPausedToolError({ role, isGoalie })).toBe(
      `Task paused by user. ${tool} if you are blocked`,
    );
  });

  it("classifies every registered tool and routes every mutation through the typed runner", () => {
    const source = toolSources();
    const registered = registeredToolNames(source);
    const routedMutations = [
      ...captures(source, /runMutationTool\(\s*["']([^"']+)["']/g),
      ...captures(source, /runRoleMutationTool\(\s*["']([^"']+)["']/g),
      ...captures(source, /runWorkflowMutationTool\(\s*["']([^"']+)["']/g),
      ...captures(source, /runProjectMutationTool\(\s*["']([^"']+)["']/g),
      ...captures(source, /runPhasedMutationTool\(\s*["']([^"']+)["']/g),
    ].sort();
    const routedMemoryMutations = captures(source, /runMemoryMutationTool\(\s*["']([^"']+)["']/g);
    const routedRuntimeIo = captures(source, /runRuntimeIoMutationTool\(\s*["']([^"']+)["']/g);
    const routedResults = captures(source, /runResultMutationTool\(\s*["']([^"']+)["']/g);
    const mutations = [...RUNTIME_BACKED_MCP_MUTATION_TOOLS].sort();
    const classified = [...RUNTIME_BACKED_MCP_TOOLS].sort();

    expect([...new Set(registered)].sort()).toEqual(classified);
    expect(
      [
        ...new Set([
          ...routedMutations,
          ...routedMemoryMutations,
          ...routedRuntimeIo,
          ...routedResults,
        ]),
      ].sort(),
    ).toEqual(mutations);
    expect(routedMemoryMutations).toEqual([...RUNTIME_MCP_MEMORY_MUTATION_TOOLS].sort());
    expect(routedMutations.filter((name) => routedMemoryMutations.includes(name))).toEqual([]);
    expect([...new Set(routedRuntimeIo)].sort()).toEqual(
      RUNTIME_IO_MCP_MUTATION_TOOLS.filter(
        (name) => name !== "read" && name !== "diff_document",
      ).sort(),
    );
    expect([...new Set(routedResults)].sort()).toEqual(
      [...RUNTIME_RESULT_MCP_MUTATION_TOOLS].sort(),
    );
    expect(
      mutations.filter((name) => RUNTIME_BACKED_MCP_READ_ONLY_TOOLS.includes(name as never)),
    ).toEqual([]);
  });

  it("admits external writes through runTool and refuses them while paused", () => {
    const calls = captures(toolSources(), /runTool\(\s*["']([^"']+)["']/g);
    for (const tool of RUNTIME_BACKED_MCP_EXTERNAL_WRITE_TOOLS) {
      expect(calls, tool).toContain(tool);
      expect(mcpPauseToolPolicy(tool), tool).toBe("mutation");
      expect(mcpToolBlockedByPause(tool), tool).toBe(true);
      expect(RUNTIME_BACKED_MCP_MUTATION_TOOLS, tool).not.toContain(tool);
      expect(RUNTIME_BACKED_MCP_READ_ONLY_TOOLS, tool).not.toContain(tool);
    }
  });

  it("routes every direct runtime command and waiter owner through the two-phase runner", () => {
    const source = toolSources();
    const devServerSource = fs.readFileSync(
      path.join(process.cwd(), "src", "server", "mcp", "tools", "dev-server.ts"),
      "utf8",
    );
    const routed = captures(source, /runRuntimeIoMutationTool\(\s*["']([^"']+)["']/g);
    expect(routed).toEqual(
      RUNTIME_IO_MCP_MUTATION_TOOLS.filter(
        (name) => name !== "read" && name !== "diff_document",
      ).sort(),
    );
    expect(source).toMatch(/withRuntimeMcpIoMutationPhases\(\s*db,\s*session,\s*["']read["']/);
    expect(source).toMatch(
      /withRuntimeMcpMaterializationFence\(\s*db,\s*session,\s*["']diff_document["']/,
    );
    expect(source).toMatch(/withRuntimeMcpMaterializationFence\(\s*db,\s*session,\s*["']read["']/);
    expect(source).not.toMatch(/registerTool\(\s*["']read_thread["']/);
    expect(captures(source, /runPhasedMutationTool\(\s*["']([^"']+)["']/g)).toEqual([
      "complete_todo",
      "create_loop",
      "finish_assignment",
      "fork_agent",
      "repair_memory_conflict",
      "request_channel_attachment",
      "resolve_blocker",
      "stop_agent",
      "update_loop",
    ]);
    expect(source).toMatch(
      /withRuntimeMcpMaterializationFence\(\s*db,\s*session,\s*["']get_loop["']/,
    );
    expect(devServerSource).not.toMatch(
      /runMutationTool\(\s*["'](?:run_dev_server|stop_dev_server|present_file)["']/,
    );
    expect(devServerSource).toContain("await sendCommand(");
    expect(devServerSource).toContain("await waitForDevServer(");
    expect(devServerSource).toContain("await waitForPresentedArtifact(");
    const callbacks = [
      ...source.matchAll(
        /runRuntimeIoMutationTool\(\s*["']([^"']+)["'][\s\S]{0,260}?,\s*async \(([^)]*)\)\s*=>/g,
      ),
    ];
    expect(callbacks.map((match) => match[1]).sort()).toEqual(
      RUNTIME_IO_MCP_MUTATION_TOOLS.filter(
        (name) => name !== "read" && name !== "diff_document",
      ).sort(),
    );
    expect(Object.fromEntries(callbacks.map((match) => [match[1], match[2]?.trim()]))).toEqual({
      accept: "ioDb, authority",
      update_document: "db",
      present_file: "ioDb, authority",
      present_wireframe: "ioDb, authority",
      run_dev_server: "ioDb, authority, setPhase2Expectation",
      stop_dev_server: "ioDb, authority",
    });
  });

  it("fences the poll-guardrail writer for every registered tool", () => {
    const registered = registeredToolNames(toolSources());
    expect([...new Set(registered)].sort()).toEqual([...RUNTIME_BACKED_MCP_TOOLS].sort());
    expect(
      [...POLL_TOOLS].filter((name) => !RUNTIME_BACKED_MCP_TOOLS.includes(name as never)),
    ).toEqual([]);

    const entrypoint = fs.readFileSync(
      path.join(process.cwd(), "src", "server", "mcp", "poll-loop.ts"),
      "utf8",
    );
    expect(entrypoint).toContain("withRuntimeMcpPollGuardrailFence(");
    expect(entrypoint).toContain("GENERATION_FENCED_OBSERVATION,");
  });

  it("passes the fenced transaction handle into each mutation callback", () => {
    const source = toolSources();
    const routedNames = captures(source, /runMutationTool\(\s*["']([^"']+)["']/g);
    const routed = [
      ...source.matchAll(
        /runMutationTool\(\s*["']([^"']+)["'][\s\S]{0,220}?,\s*(?:async )?\(([^)]*)\)\s*=>/g,
      ),
    ];
    expect(routed.map((match) => match[1] ?? "").sort()).toEqual(routedNames);
    expect(
      routed.map((match) => match[2]?.trim()).every((name) => name === "db" || name === "toolDb"),
    ).toBe(true);
  });

  it("routes only reference-writing memory tools through read-only preparation", () => {
    const source = fs.readFileSync(
      path.join(process.cwd(), "src", "server", "mcp", "tools", "memory.ts"),
      "utf8",
    );
    expect(captures(source, /runMemoryMutationTool\(\s*["']([^"']+)["']/g)).toEqual(
      [...RUNTIME_MCP_MEMORY_MUTATION_TOOLS].sort(),
    );
    expect(source).toMatch(/runMutationTool\(\s*["']delete_memory["']/);
    expect(source.match(/async \(db, prepared\)/g)).toHaveLength(3);
    expect(source.match(/computeMemoryIndexSafe\(/g)).toHaveLength(3);
    expect(
      source.match(/const settingsDigest = memoryWriteSettingsDigest\(settings\)/g),
    ).toHaveLength(4);
    for (const tool of RUNTIME_MCP_MEMORY_MUTATION_TOOLS) {
      // Indentation-agnostic: the handler may be nested inside a wrapper.
      const toolAt = source.search(new RegExp(String.raw`runMemoryMutationTool\(\s*"${tool}"`));
      const settingsAt = source.indexOf(
        "const settingsDigest = memoryWriteSettingsDigest(settings)",
        toolAt,
      );
      const computeAt = source.indexOf("computeMemoryIndexSafe(", toolAt);
      const mutationAt = source.indexOf("async (db, prepared)", toolAt);
      expect(toolAt).toBeGreaterThanOrEqual(0);
      expect(settingsAt).toBeGreaterThan(toolAt);
      expect(computeAt).toBeGreaterThan(settingsAt);
      expect(computeAt).toBeGreaterThan(toolAt);
      expect(mutationAt).toBeGreaterThan(computeAt);
    }
  });

  it("locks and validates memory-write settings after the goal advisories and before task and memory rows", () => {
    const memorySource = fs.readFileSync(
      path.join(process.cwd(), "src", "server", "mcp", "tools", "memory.ts"),
      "utf8",
    );
    const referencesSource = fs.readFileSync(
      path.join(process.cwd(), "src", "server", "engine", "memory", "references.ts"),
      "utf8",
    );
    const helperAt = memorySource.indexOf(
      "export async function lockAndValidateMemoryWriteSettings",
    );
    const helperEnd = memorySource.indexOf("function requireLockedMemoryWriteSettings", helperAt);
    const helper = memorySource.slice(helperAt, helperEnd);
    expect(helper).toContain(".from(projects)");
    // NO KEY UPDATE lets the FK KEY SHARE checks of counter and serial writers through.
    expect(helper).toContain('.for("no key update")');
    expect(helper).toContain("memoryWriteSettingsDigest(settings) !== expectedDigest");
    // Every write passes the lock to `writeAndSyncConnections`, none takes it in `writeSources`.
    expect([...memorySource.matchAll(/await lockAndValidateMemoryWriteSettings\(/g)]).toHaveLength(
      1,
    );
    expect([
      ...memorySource.matchAll(
        /lockProjectScope: memoryWriteProjectScopeLock\(\s*tx,\s*session\.projectId,\s*settingsDigest,?\s*\)/g,
      ),
    ]).toHaveLength(4);

    const referencesStart = referencesSource.indexOf(
      "export async function writeAndSyncConnections",
    );
    const referencesEnd = referencesSource.indexOf(
      "async function syncConnectionsLocked",
      referencesStart,
    );
    const referencesBody = referencesSource.slice(referencesStart, referencesEnd);
    const projectAt = referencesBody.lastIndexOf("await options.lockProjectScope?.()");
    const sourceLockAt = referencesBody.indexOf("const lockedSources =");
    const authorizeAt = referencesBody.indexOf("await write.source.authorizeLocked");
    const writerAt = referencesBody.lastIndexOf("await writeSources(allocatedSeqs)");
    expect(projectAt).toBeGreaterThanOrEqual(0);
    expect(sourceLockAt).toBeGreaterThan(projectAt);
    expect(authorizeAt).toBeGreaterThan(sourceLockAt);
    expect(writerAt).toBeGreaterThan(authorizeAt);
  });

  it("runs memory advice once on the root DB after the fenced commit", () => {
    const runnerSource = fs.readFileSync(
      path.join(process.cwd(), "src", "server", "mcp", "register-tools.ts"),
      "utf8",
    );
    const runnerAt = runnerSource.indexOf("const runMemoryMutationTool: RunMemoryMutationTool");
    const runnerEnd = runnerSource.indexOf("const runRuntimeIoMutationTool", runnerAt);
    const runner = runnerSource.slice(runnerAt, runnerEnd);
    const commitAt = runner.indexOf("await withRuntimeMcpMemoryMutationFence(");
    const adviceAt = runner.indexOf("runMemoryPostCommit(db, committed, postCommit)");
    expect(commitAt).toBeGreaterThanOrEqual(0);
    expect(adviceAt).toBeGreaterThan(commitAt);
    expect(runner).not.toContain("withDbRetry");
    const helperAt = runnerSource.indexOf("async function runMemoryPostCommit");
    const helperEnd = runnerSource.indexOf("export type RunRuntimeIoMutationTool", helperAt);
    const helper = runnerSource.slice(helperAt, helperEnd);
    expect(helper).toContain("await postCommit.advise(rootDb, committed)");
    expect(helper).toContain("catch (error)");
    expect(helper).toContain("postCommit.present(committed, advice)");
    expect(helper).not.toContain("withDbRetry");

    const memorySource = fs.readFileSync(
      path.join(process.cwd(), "src", "server", "mcp", "tools", "memory.ts"),
      "utf8",
    );
    const postCommitAt = memorySource.indexOf("function memoryWritePostCommit");
    const postCommitEnd = memorySource.indexOf(
      "async function loadOutgoingReferenceFacts",
      postCommitAt,
    );
    const postCommit = memorySource.slice(postCommitAt, postCommitEnd);
    expect(postCommit).toContain("armMemoryGraphWork(rootDb");
    expect(postCommit).toContain("computeWriteSuggestions(rootDb");
    expect(memorySource).not.toContain("armChunkGraphRefresh");
    // update/patch call it directly; save wraps it to present the reflection refusal.
    expect(memorySource.match(/memoryWritePostCommit(<B>)?\(isMemClient\)/g)).toHaveLength(3);
    expect(memorySource.match(/saveMemoryPostCommit<[^>]+>\(isMemClient\)/g)).toHaveLength(1);

    const computeAt = memorySource.indexOf("async function computeWriteSuggestions");
    const computeEnd = memorySource.indexOf("function memoryWritePostCommit", computeAt);
    const compute = memorySource.slice(computeAt, computeEnd);
    const captureAt = compute.indexOf("captureMemoryAdviceSnapshot(db, opts)");
    const rankAt = compute.indexOf("suggestRelatedForWrite(db, rankingInput)");
    const recaptureAt = compute.indexOf(
      "recaptureRelatedReadSet(db, rankingInput, ranking.readSet)",
    );
    expect(captureAt).toBeGreaterThanOrEqual(0);
    expect(compute).toContain("before.sourceChunks");
    expect(compute).not.toContain("changedRegionVectors");
    expect(rankAt).toBeGreaterThan(captureAt);
    expect(recaptureAt).toBeGreaterThan(rankAt);
    expect(compute.match(/captureMemoryAdviceSnapshot\(db, opts\)/g)).toHaveLength(3);
    expect(compute).toContain("visibilityBit: opts.visibilityBit");
    expect(compute).toContain("sameRelatedReadSet(ranking.readSet, currentReadSet)");
    const planAt = memorySource.indexOf("interface MemoryWriteSuggestionPlan");
    const planEnd = memorySource.indexOf("interface CommittedMemoryWrite", planAt);
    const plan = memorySource.slice(planAt, planEnd);
    expect(plan).toContain("indexApplied: boolean");
    expect(plan).not.toContain("ComputedIndex");

    const relatedSource = fs.readFileSync(
      path.join(process.cwd(), "src", "server", "engine", "memory", "embedding", "related.ts"),
      "utf8",
    );
    const loaderAt = relatedSource.indexOf("async function loadRelatedCorpus");
    const rankerAt = relatedSource.indexOf("function rankLoadedRelatedCorpus");
    const loader = relatedSource.slice(loaderAt, rankerAt);
    expect(loader).toContain("vector: memoryChunks.vector");
    expect(loader).toContain("candidates: [...candidateById.values()]");
    expect(loader).toContain("edges,");
    expect(loader).toContain("ann,");
    expect(relatedSource).toContain("export async function recaptureRelatedReadSet");
  });

  it("returns the committed base result when post-commit advice fails", async () => {
    const rootDb = {} as AppDb;
    const runTool: RunTool = async (_toolName, _input, fn) => {
      await fn();
      return okJson({ ok: true });
    };
    const runner = unfencedMemoryMutationRunner(rootDb, runTool);
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let commitCount = 0;
    let adviceCount = 0;
    let presented: { committed: string; advice: string | null } | null = null;
    try {
      await runner(
        "save_memory",
        {},
        () => Promise.resolve({ goalIds: [], value: "prepared" }),
        (commitDb, prepared) => {
          expect(commitDb).toBe(rootDb);
          expect(prepared).toBe("prepared");
          commitCount += 1;
          return Promise.resolve("committed");
        },
        {
          advise: (adviceDb) => {
            expect(adviceDb).toBe(rootDb);
            adviceCount += 1;
            return Promise.reject(new Error("ranking unavailable"));
          },
          present: (committed, advice) => {
            presented = { committed, advice };
            return { ok: true };
          },
        },
      );
    } finally {
      errorLog.mockRestore();
    }

    expect(commitCount).toBe(1);
    expect(adviceCount).toBe(1);
    expect(presented).toEqual({ committed: "committed", advice: null });
  });

  it("filters every related-suggestion candidate query by caller visibility", () => {
    const relatedSource = fs.readFileSync(
      path.join(process.cwd(), "src", "server", "engine", "memory", "embedding", "related.ts"),
      "utf8",
    );
    expect(relatedSource.match(/visibilityFilterSql\(input\.visibilityBit\)/g)).toHaveLength(4);
    expect(relatedSource).toContain("(m.visibility & ${input.visibilityBit}) <> 0");
    const trpcSource = fs.readFileSync(
      path.join(process.cwd(), "src", "server", "trpc", "routers", "memory.ts"),
      "utf8",
    );
    expect(trpcSource).toContain("visibilityBit: MEMORY_VISIBILITY_MANAGER");
    const trpcAdviceAt = trpcSource.indexOf("async function relatedSuggestionsForWrite");
    const trpcAdviceEnd = trpcSource.indexOf("interface HumanMemoryAdviceOptions", trpcAdviceAt);
    const trpcAdvice = trpcSource.slice(trpcAdviceAt, trpcAdviceEnd);
    expect(trpcAdvice).toContain("before.sourceChunks");
    expect(trpcAdvice).not.toContain("changedRegionVectors");
    expect(trpcAdvice).toContain("recaptureRelatedReadSet(db, input, ranking.readSet)");
  });

  it("takes project authority before the shared task and generation fence", () => {
    const source = fs.readFileSync(
      path.join(process.cwd(), "src", "server", "mcp", "mutation-authority.ts"),
      "utf8",
    );
    const start = source.indexOf("export async function withRuntimeMcpMemoryMutationFence");
    const end = source.indexOf("async function readRuntimeMcpIoAuthority", start);
    const body = source.slice(start, end);
    const prepareAt = body.indexOf("await prepare(db)");
    const delegateAt = body.indexOf("return withRuntimeMcpExecutionGenerationFence(");
    expect(prepareAt).toBeGreaterThanOrEqual(0);
    expect(delegateAt).toBeGreaterThan(prepareAt);
    expect(body.slice(delegateAt).replace(/\s+/g, " ")).toContain(
      "prelock: mergePrelocks(reviewExitOwnerPrelock(session.taskId),",
    );
    expect(body).toContain("await lockMemoryStageOwnerGroups(tx, session, route)");
    expect(body).toContain('"no key update"');
    expect(body).toContain("route.goalTaskId !== lockedGoalTaskId");
    expect(body).toContain('route.kind !== "shared"');
    expect(body.slice(delegateAt).replace(/\s+/g, " ")).toContain('"no key update",');

    const sharedStart = source.indexOf("async function withRuntimeMcpExecutionGenerationFence");
    const sharedEnd = source.indexOf(
      "export async function withRuntimeMcpPollGuardrailFence",
      sharedStart,
    );
    expect(sharedStart).toBeGreaterThanOrEqual(0);
    expect(sharedEnd).toBeGreaterThan(sharedStart);
    const shared = source.slice(sharedStart, sharedEnd).replace(/\s+/g, "");
    // The advisory hook executes inside each retry transaction, ahead of owner locks.
    const orderedCalls = [
      "withDbRetry(() =>",
      "withResultInputInvalidationDrain(db, () =>",
      "withDeferredSpawnDispatch(db, () =>",
      "db.transaction(async (rawTx) =>",
      "return runWithLockedRuntimeMcpExecutionGeneration(",
    ];
    let previous = -1;
    for (const call of orderedCalls) {
      const at = shared.indexOf(call.replace(/\s+/g, ""));
      expect(at, call).toBeGreaterThan(previous);
      previous = at;
    }
    expect(body).not.toContain("lockGoalMemoryScopes");
  });

  it("has no goal-memory advisory or cross-scope reference guard", () => {
    const source = fs.readFileSync(
      path.join(process.cwd(), "src/server/engine/memory/references.ts"),
      "utf8",
    );
    expect(source).not.toContain("lockGoalMemoryScope");
    expect(source).not.toContain("prelockedGoalIds");
    expect(source).not.toContain("MemoryReferenceScopeError");
  });

  it("routes manager and coordinator setup-only edits through locked composite authority", () => {
    for (const file of ["manager.ts", "coordinator.ts"]) {
      const source = fs.readFileSync(
        path.join(process.cwd(), "src", "server", "mcp", "tools", file),
        "utf8",
      );
      expect(source.match(/commitSetupTaskEdit\(\s*db,/g)).toHaveLength(2);
      expect(source).not.toContain("commitTaskCardMutation(db,");
    }
  });
});
