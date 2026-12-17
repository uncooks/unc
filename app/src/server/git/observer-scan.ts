import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { AppDb } from "@/server/db/client";
import { requireEvidence, type Tx } from "./backfill-evidence";
import { digest } from "./legacy-authority";
import {
  earliest,
  lockedObserverAdmin,
  observerClock,
  observerInventory,
  type Observer,
} from "./observer-inventory";
import { checkInventory, observerRunSchema, withObserverJournal } from "./observer-journal";
import { matchesRepositoryRoute, type RepositoryObservation } from "./repository-conflict";
import { refreshGitPat } from "./pat-lifecycle";
import { refreshGitlabBot } from "./gitlab-bot/lifecycle";
import { syncInstallation } from "./github-app/installation-sync";
import { withMaintenanceRead } from "@/server/runtime/maintenance";

export interface ObserverHooks {
  beginEnumeration(): void;
  observe(rows: readonly RepositoryObservation[], accounted?: boolean): Promise<void>;
  before(tx: Tx): Promise<void>;
  after(
    tx: Tx,
    result: "complete" | "denied" | "incomplete",
    proof?: { paths: { identity: string; outcome: string }[]; deadline: number | null },
  ): Promise<void>;
}

const target = observerRunSchema.extend({
  accountId: z.string().min(1),
  integrationId: z.string().min(1),
});
export const observerAction = z.discriminatedUnion("action", [
  target.extend({ action: z.literal("scan") }),
  target.extend({ action: z.literal("retire"), receiptId: z.uuid() }),
]);

async function refresh(db: AppDb, observer: Observer, userId: string, hooks: ObserverHooks) {
  const { accountId, id: integrationId, lifecycleRevision, accessRevision } = observer;
  switch (observer.provider) {
    case "github_app":
      await syncInstallation(db, {
        installationId: Number(observer.externalId),
        trigger: "refresh",
        expect: { accountId, integrationId },
        github: {},
        observer: hooks,
      });
      break;
    case "gitlab_bot":
      await refreshGitlabBot(db, { integrationId, observer: hooks });
      break;
    case "git_pat":
      await refreshGitPat(
        db,
        { accountId, integrationId, actorUserId: userId, lifecycleRevision, accessRevision },
        hooks,
      );
      break;
  }
}

export async function runObserverAction(
  db: AppDb,
  userId: string,
  input: z.infer<typeof observerAction>,
) {
  const directory = process.env.UNC_OBSERVER_DIR;
  const { accountId, integrationId, runId, original } = input;
  requireEvidence(
    directory &&
      process.env.UNC_OBSERVER_RUN === runId &&
      process.env.UNC_OBSERVER_ORIGINAL === original &&
      process.env.UNC_GIT_MAINTENANCE === "activation",
    "activation disabled",
    "observer",
  );
  await db.transaction((tx) => lockedObserverAdmin(tx, accountId, userId));
  return withObserverJournal(directory, input, "use", async (state, save) => {
    const index = state.duties.findIndex(
      (d) => d.id === integrationId && d.accountId === accountId,
    );
    const duty = state.duties[index];
    requireEvidence(
      duty && !state.pending && duty.status !== "complete" && duty.status !== "retired",
      "not scannable",
      "observer",
    );
    const current = async (tx: Tx) => {
      const membership = await lockedObserverAdmin(tx, accountId, userId);
      const live = await observerInventory(tx);
      checkInventory(state, live);
      const source = live.observers[index];
      requireEvidence(source, "observer changed", integrationId);
      return { membership, source };
    };
    const missingMarkers = (row: Observer) =>
      row.candidates.filter(
        (r) =>
          Object.hasOwn(state.markers, r.id) && (!r.marker || r.marker === state.markers[r.id]),
      );
    if (input.action === "retire")
      return db.transaction(async (tx) => {
        const { membership, source } = await current(tx);
        requireEvidence(
          duty.provider === "git_pat" &&
            duty.status === "confirm" &&
            duty.receiptId === input.receiptId &&
            duty.first &&
            duty.last &&
            duty.first.attempt !== duty.last.attempt &&
            duty.first.vector === duty.last.vector &&
            missingMarkers(source).length === 0 &&
            duty.unknown.length === 0,
          "stale confirmation",
          integrationId,
        );
        const deadline = earliest(source.expires, duty.first.deadline, duty.last.deadline);
        const at = await observerClock(tx);
        requireEvidence(deadline === null || at < deadline, "expired confirmation", integrationId);
        duty.status = "retired";
        duty.disposition = { actor: userId, membership, at };
        await save();
        return { status: duty.status, receiptId: duty.receiptId };
      });
    const { source, membership } = await db.transaction(current);
    delete state.signingReceipts;
    const attempt = randomUUID();
    const previous = duty.status === "denied" || duty.status === "confirm" ? duty.last : undefined;
    delete duty.receiptId;
    delete duty.first;
    delete duty.last;
    duty.status = "pending";
    const pending = { id: integrationId, attempt, routes: source.candidates.map((r) => r.id) };
    state.pending = pending;
    await save();

    // A crash leaves the full pending checkpoint. A returning producer can
    // distinguish a failed prerequisite from a possibly lost repository read.
    let enumerating = false;
    const seen = new Set<string>();
    const observations: string[] = [];
    const result: {
      row?: Observer;
      paths?: { identity: string; outcome: string }[];
      outcome?: "complete" | "denied" | "incomplete";
      deadline?: number | null;
    } = {};
    const hooks: ObserverHooks = {
      beginEnumeration() {
        enumerating = true;
      },
      async observe(rows, accounted = true) {
        for (const row of rows)
          observations.push(digest([row.gitProvider, row.repoUrl, row.repoId]));
        for (const remote of source.candidates) {
          const exact = rows.filter((row) => matchesRepositoryRoute(remote, row));
          if (exact.length) seen.add(remote.id);
          if (exact.some((row) => row.repoId !== remote.forgeRepoId))
            state.markers[remote.id] = remote.marker;
        }
        // The producer has accounted for the whole response, including partial
        // lists. Replace the broad crash veto with the exact marker obligations.
        if (accounted) pending.routes = [];
        await save();
      },
      async before(tx) {
        const admitted = await current(tx);
        requireEvidence(membership === admitted.membership, "admin changed", integrationId);
      },
      async after(tx, outcome, proof) {
        const live = await observerInventory(tx);
        const row = live.observers[index];
        requireEvidence(row && source.binding === row.binding, "binding changed", integrationId);
        if (row.provider === "github_app")
          requireEvidence(
            row.checked !== null &&
              row.checked > (source.checked ?? 0) &&
              row.size !== null &&
              !row.overflow,
            "App permissions not refreshed",
            integrationId,
          );
        if (proof) result.paths = proof.paths;
        result.row = row;
        result.outcome = outcome;
        result.deadline = earliest(
          source.provider === "git_pat" ? source.expires : null,
          row.expires,
          proof?.deadline ?? null,
        );
      },
    };
    let committed = false;
    try {
      const scan = () => refresh(db, source, userId, hooks);
      if (source.provider === "github_app") await scan();
      else
        await withMaintenanceRead(
          {
            kind: "observer",
            accountId,
            integrationId,
            runId,
            provider: source.provider,
            accessRevision: source.accessRevision,
            lifecycleRevision: source.lifecycleRevision,
          },
          scan,
        );
      committed = !!result.row;
    } catch {
      // Only a returned transaction can advance the admitted generation. Keep
      // independent observation obligations even on an ordinary refresh failure.
    }
    return db.transaction(async (tx) => {
      if (committed && result.row) duty.generation = result.row.generation;
      const settled = await current(tx);
      requireEvidence(membership === settled.membership, "admin changed", integrationId);
      // A transport failure may hide a positive observation even if no
      // integration write committed. Never discard unknowns from prior attempts.
      if (enumerating) duty.unknown = [...new Set([...duty.unknown, ...pending.routes])];
      delete state.pending;
      duty.status = "incomplete";
      const unresolvedMarkers = missingMarkers(settled.source).map((r) => r.id);
      const deadline = result.deadline ?? null;
      const at = await observerClock(tx);
      if (committed && result.outcome !== "incomplete" && (deadline === null || at < deadline)) {
        duty.unknown = duty.unknown.filter((id) => !seen.has(id));
        if (!duty.unknown.length && !unresolvedMarkers.length) {
          const last = {
            actor: userId,
            attempt,
            at,
            deadline,
            admitted: source.generation,
            observations,
            paths: result.paths,
            vector: digest([observations, result.paths ?? null]),
          };
          duty.last = last;
          if (result.outcome === "complete") duty.status = "complete";
          else if (result.outcome === "denied" && source.provider === "git_pat") {
            duty.status = "denied";
            if (
              previous?.vector === last.vector &&
              (previous.deadline === null || previous.deadline > at)
            ) {
              duty.status = "confirm";
              duty.first = previous;
              duty.receiptId = randomUUID();
            }
          }
        }
      }
      await save();
      return {
        status: duty.status,
        receiptId: duty.receiptId,
        unresolved: duty.unknown.length,
        unresolvedMarkers,
      };
    });
  });
}
