import { z } from "zod";
import type { AppDb } from "@/server/db/client";
import { startContentionRetry } from "@/server/db/retry";
import { probeForgeTaskLocks, restartBatch, restartItem } from "@/server/git/forge-recovery";
import { retryDirectById } from "@/server/git/remote-hook-delivery";
import type { DueWorkJob } from "@/server/scheduler/due-work";
import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import { availableCiReaders } from "./ci-pinned-owners";
import type { createForgeMachine } from "./machine";
import { discover, type Candidate, type Lane, type Round } from "./machine-discovery";
import { REQUEST_KEY } from "./machine-inbox";
import { deliverMachineCi } from "./machine-receipts";

import { pollRequest } from "./request-work";
import { recoverMachineFacts } from "./staged-repository-facts";
import { recoverTagReservations } from "./tag-stage";

type Machine = ReturnType<typeof createForgeMachine>;
const name = (lane: Lane) => "forge-pinned-" + lane;
const sources = ["hint", "retry", "page", "front", "recent"] as const;
function offer(queue: Set<string>, id: string) {
  if (queue.size < 64) queue.add(id);
}
function first(queue: Set<string>): string | undefined {
  return queue.values().next().value;
}

// A reader is advisory here. The owner locks and revalidates the complete
// participant set. No structural candidate means retirement, not reader loss.
const readerRefs = z.array(
  z.object({ accountId: z.string(), projectId: z.string(), remoteId: z.string() }),
);
async function filterReaders(db: AppDb, rows: Candidate[], signal?: AbortSignal) {
  const participants = new Map<string, z.infer<typeof readerRefs>[number]>();
  const byRow = new Map<Candidate, string[]>();
  for (const row of rows) {
    if (!row.action || !row.readers) continue;
    const refs = readerRefs.parse(JSON.parse(row.readers));
    for (const ref of refs) participants.set(ref.remoteId, ref);
    byRow.set(
      row,
      refs.map((r) => r.remoteId),
    );
  }
  signal?.throwIfAborted();
  const available = await availableCiReaders(db, [...participants.values()]);
  for (const [row, ids] of byRow) if (!ids.some((id) => available.has(id))) row.action = null;
}

function laneJob(db: AppDb, lane: Lane, run: (item: Candidate) => Promise<boolean>) {
  const hints = new Set<string>(),
    retries = new Set<string>(),
    active = new Set<string>();
  let round: Round | undefined;
  let turn = 0;
  const job: DueWorkJob<Candidate> = {
    name: name(lane),
    concurrency: 4,
    pollMs: 2000,
    planCases: () => [{ key: `${name(lane)}:discover`, build: () => discover(lane) }],
    async claim(db, { limit }, signal) {
      const hint = first(hints),
        retry = first(retries);
      // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Read-only keyset windows.
      const { rows } = await db.execute<Candidate>(discover(lane, round, hint, retry));
      await filterReaders(db, rows, signal);
      signal?.throwIfAborted();
      const page = rows.filter((r) => r.source === "page");
      const fullPage = page.length === 32;
      const recent = rows.filter((r) => r.source === "recent").reverse();
      const end = round?.end ?? recent[0];
      const picked = new Map<string, Candidate>();
      const queues = {
        page,
        front: round || lane === "parked" ? rows.filter((r) => r.source === "front") : [...page],
        recent: lane === "retention" ? [] : recent,
        hint: rows.filter((r) => r.source === "hint"),
        retry: rows.filter((r) => r.source === "retry"),
      };
      // Advance through ineligible rows, but never past an actionable row
      // left behind by a short claim. Each source gets a turn even at limit 1.
      let after = round?.after;
      let misses = 0;
      while (picked.size < Math.min(limit, 4) && misses < sources.length) {
        const source = sources[turn] ?? "page";
        turn = (turn + 1) % sources.length;
        if (source === "hint" && hint) hints.delete(hint);
        if (source === "retry" && retry) retries.delete(retry);
        misses++;
        const queue = queues[source];
        while (queue.length) {
          const row = queue.shift();
          if (!row) break;
          if (source === "page") after = row;
          if (!row.action || active.has(row.id) || picked.has(row.id)) continue;
          picked.set(row.id, row);
          misses = 0;
          break;
        }
      }
      if (after && end && (page.length || (after.id !== end.id && fullPage)))
        round = { after, end };
      else if (!page.length) round = undefined;
      return [...picked.values()];
    },
    async run(item, signal) {
      signal?.throwIfAborted();
      active.add(item.id);
      const progress = { done: false };
      const attempt = () =>
        restartBatch(
          () =>
            restartItem(async () => {
              progress.done = await run(item);
            }),
          signal,
        );
      try {
        // Lanes poll on one shared cadence and take the same task row without
        // waiting. Left for the next poll, colliding items would collide again.
        const retry = startContentionRetry();
        let result = await attempt();
        while (result.contended && !signal?.aborted && (await retry.next()) && !signal?.aborted) {
          if (result.taskLocks?.length) {
            const waiting = await probeForgeTaskLocks(db, result.taskLocks);
            if (signal?.aborted || !retry.hasTimeLeft()) break;
            if (waiting) continue;
          }
          progress.done = false;
          result = await attempt();
        }
        return { next: null };
      } finally {
        active.delete(item.id);
        if (!progress.done && item.source !== "retry") offer(retries, item.id);
      }
    },
    // The by-ID owner commits the result under the same recovery context as its read.
    complete: () => Promise.resolve(),
  };
  return {
    job,
    retry: (id: string) => {
      offer(retries, id);
    },
    hint: (id: string) => {
      offer(hints, id);
    },
  };
}

/** @public Exclusive scheduler composition. Construct once per database; no registration here. */
export function createForgeMachineJobs(db: AppDb, machine: Machine) {
  const { ci, tags } = machine;
  async function offline({ id }: Candidate) {
    await ci.offline(id);
    // Preflight can skip a locked head. Successful checks and retirements
    // filter themselves out on the single exact recheck.
    return false;
  }
  async function check({ id, action, source }: Candidate): Promise<boolean> {
    const claim = await ci.scheduledClaim(id);
    if (!claim) return false;
    const done = await ci.scheduledComplete(claim, await ci.run(claim, true));
    // Once claimed, an expired or parked head restores demand in the due
    // range, not the range that discovered the interrupted work.
    if (!done && action !== "ci") {
      if (source !== "retry") lanes.ci.retry(id);
      return true;
    }
    return done;
  }
  async function deliver({ id, action, source }: Candidate): Promise<boolean> {
    if (action === REQUEST_KEY) {
      const result = await pollRequest(db, id, true);
      if (typeof result === "boolean") return result;
      if (source !== "retry") lanes[result].retry(id);
      return true;
    }
    await deliverMachineCi(db, id, true);
    return true;
  }
  const lanes = {
    direct: laneJob(
      db,
      "direct",
      async ({ id }) => !!(await retryDirectById(db, machine.consumer, id)),
    ),
    facts: laneJob(db, "facts", async ({ id }) => {
      await recoverMachineFacts(db, id);
      return false;
    }),
    reservations: laneJob(db, "reservations", async ({ id }) => {
      await recoverTagReservations(db, id);
      return false;
    }),
    tags: laneJob(db, "tags", async ({ id }) => {
      const claim = await tags.claim(id);
      if (!claim) return false;
      return tags.run(claim);
    }),
    ciWake: laneJob(db, "ciWake", offline),
    ciLeaseWake: laneJob(db, "ciLeaseWake", offline),
    ci: laneJob(db, "ci", check),
    ciLease: laneJob(db, "ciLease", check),
    parked: laneJob(db, "parked", check),
    delivery: laneJob(db, "delivery", deliver),
    deliveryLease: laneJob(db, "deliveryLease", deliver),
    retention: laneJob(
      db,
      "retention",
      async ({ id }) => !!(await machine.expireRemoteHookDeliveries(db, { id })),
    ),
  };
  function committed(lane: Lane, id: string) {
    if (lane === "ci" || lane === "ciLease") {
      const wake = lane === "ci" ? "ciWake" : "ciLeaseWake";
      lanes[wake].hint(id);
      wakeDueWorkJobs([name(wake)]);
    }
    lanes[lane].hint(id);
    wakeDueWorkJobs([name(lane)]);
  }
  return {
    jobs: Object.values(lanes).map((l) => l.job),
    committed,
    reconnect(account: string) {
      committed("parked", account);
      wakeDueWorkJobs(
        (["ci", "ciLease", "delivery", "deliveryLease", "tags", "facts"] as const).map(name),
      );
    },
  };
}
