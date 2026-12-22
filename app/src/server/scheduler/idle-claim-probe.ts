import { AsyncLocalStorage } from "node:async_hooks";
import { sql, type SQLWrapper } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

const sharedIdleProbeJobs = new Set([
  "project-quota-policy-publication",
  "followup-recovery",
  "goalie-owner-intents",
  "obsolete-validation-round-repair",
  "review-ready-notification",
  "task-notification-conditions",
  "notification-subject-conditions",
  "runtime-safety-check",
  "null-runtime-stranded-repair",
  "email-outbox",
  "mcp-config-delivery",
  "task-quiescence",
  "fork-spawn-reissue",
  "fork-slot-admission",
  "git-push-deadline",
  "result-input-invalidation",
]);

export function sharesIdleProbeTurn(name: string): boolean {
  return sharedIdleProbeJobs.has(name);
}

export interface IdleProbeScope {
  database?: AppDb;
  explicitBatch?: true;
  submit?: (candidate: SQLWrapper, read: () => Promise<boolean>) => Promise<boolean>;
  candidateMiss?: boolean;
}

export const idleProbeScope = new AsyncLocalStorage<IdleProbeScope | undefined>();

/** Only an opted-in poll's top-level connection may skip the locking claim. */
export function idleClaimProbe(db: AppDbOrTx): boolean {
  return idleProbeScope.getStore()?.database === db;
}

export function explicitBatchClaimProbe(db: AppDbOrTx): boolean {
  const scope = idleProbeScope.getStore();
  return scope?.database === db && scope.explicitBatch === true;
}

export async function readIdleCandidate(
  db: AppDbOrTx,
  candidate: SQLWrapper,
  read: () => Promise<boolean>,
): Promise<boolean> {
  const scope = idleProbeScope.getStore();
  if (scope?.database !== db) return read();
  const present = await (scope.submit ? scope.submit(candidate, read) : read());
  scope.candidateMiss = !present;
  return present;
}

interface ProbeOwner {
  name: string;
  current: () => boolean;
  signal?: AbortSignal;
}

interface ProbeArm {
  name: string;
  candidate: SQLWrapper;
}

interface Request extends ProbeArm {
  owner: ProbeOwner;
  read: () => Promise<boolean>;
  resolve: (present: boolean) => void;
  reject: PromiseWithResolvers<boolean>["reject"];
}

function idleProbeTurnQuery(arms: readonly ProbeArm[]) {
  return sql.join(
    arms.map(
      ({ name, candidate }) =>
        sql`SELECT ${name}::text AS idle_probe_job, EXISTS(${candidate}) AS present`,
    ),
    sql` UNION ALL `,
  );
}

export class IdleProbeTurn {
  private requests = new Map<string, Request>();
  private open = true;

  constructor(
    private readonly database: AppDb,
    private readonly observe?: (verdicts: ReadonlyMap<string, boolean>) => void,
  ) {}

  scope(database: AppDb, owner: ProbeOwner): IdleProbeScope | undefined {
    if (this.database !== database || !sharesIdleProbeTurn(owner.name)) return;
    return {
      database,
      submit: (candidate, read) => {
        if (!this.open || this.requests.has(owner.name)) return this.readCurrent(owner, read);
        return new Promise<boolean>((resolve, reject) => {
          this.requests.set(owner.name, {
            name: owner.name,
            owner,
            candidate,
            // Standalone I/O belongs to the job's span, not the shared timer dispatch.
            read: AsyncLocalStorage.bind(read),
            resolve,
            reject,
          });
        });
      },
    };
  }

  private async readCurrent(owner: ProbeOwner, read: () => Promise<boolean>): Promise<boolean> {
    owner.signal?.throwIfAborted();
    if (!owner.current()) return true; // An intervening wake requires the normal claim, not a miss.
    const present = await read();
    owner.signal?.throwIfAborted();
    return present || !owner.current();
  }

  async flush(): Promise<void> {
    this.open = false;
    const pending = [...this.requests.values()];
    this.requests.clear();
    const active: Request[] = [];
    for (const request of pending) {
      if (request.owner.signal?.aborted) request.reject(request.owner.signal.reason);
      else if (!request.owner.current()) request.resolve(true);
      else active.push(request);
    }
    const separately = () => {
      for (const { owner, read, resolve, reject } of active)
        void this.readCurrent(owner, read).then(resolve, reject);
    };
    if (active.length < 2) {
      separately();
      return;
    }

    let verdicts: Map<string, boolean>;
    try {
      // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- The turn composes read-only candidate probes.
      const { rows } = await this.database.execute<{ idle_probe_job: string; present: boolean }>(
        idleProbeTurnQuery(active),
      );
      verdicts = new Map(rows.map(({ idle_probe_job, present }) => [idle_probe_job, present]));
      if (
        rows.length !== active.length ||
        verdicts.size !== active.length ||
        active.some(({ name }) => typeof verdicts.get(name) !== "boolean")
      )
        throw new Error("idle probe turn returned invalid verdicts");
    } catch {
      // An unavailable or malformed batch must never become a negative witness.
      separately();
      return;
    }
    for (const { name, owner, resolve, reject } of active) {
      if (owner.signal?.aborted) reject(owner.signal.reason);
      else resolve(verdicts.get(name) !== false || !owner.current());
    }
    this.observe?.(verdicts);
  }
}

/** Close collection after watchdogs scheduled by this dispatch have started their claims. */
export function dispatchIdleProbeTurn<T>(
  db: AppDb,
  dispatch: (turn: IdleProbeTurn) => T,
  observe?: (verdicts: ReadonlyMap<string, boolean>) => void,
): T {
  const turn = new IdleProbeTurn(db, observe);
  try {
    return dispatch(turn);
  } finally {
    queueMicrotask(() => void turn.flush());
  }
}
