import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { instanceSettings } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { releaseReceipt, type ReleaseReceipt } from "./upgrade-state";
import { digest } from "./legacy-authority";
import {
  tagRepoKey,
  unboundTagKey,
  type TagRepository,
} from "@/server/integrations/forge/tag-identity";

type Loss = boolean | string | { unbound: string };
type Intake = NonNullable<ReleaseReceipt["intake"]>;
type Slot = Intake["peers"][string]["slots"][number];
function sequence(slot: Slot) {
  return typeof slot === "number" ? slot : slot.seq;
}
const current = new AsyncLocalStorage<{
  listener: VerifiedListener;
  seq?: number;
  authenticated?: Loss;
  failedBody?: boolean;
  registration?: Pick<Intake, "gap" | "sources"> & { earliest: number };
}>();

function earliestPeer(i: Intake) {
  return Math.min(...Object.values(i.peers).map((p) => p.start));
}

function replaceSource(i: Intake, repo: string, now: number, source?: Intake["sources"][string]) {
  (i.displaced ??= []).push({ until: now, repo, source: i.sources[repo] ?? null });
  if (source) i.sources[repo] = source;
  else Reflect.deleteProperty(i.sources, repo);
}

// A peer cannot checkpoint past a local entry waiting for registration.
// Undo only changes that overtook this entry; live settlement never rolls back.
function atEntry(i: Intake, at: number) {
  const sources = { ...i.sources };
  let gap = i.gap,
    earliest = earliestPeer(i);
  for (const change of (i.displaced ?? []).toReversed()) {
    if (change.until <= at) continue;
    if ("repo" in change) {
      if (change.source) sources[change.repo] = change.source;
      else Reflect.deleteProperty(sources, change.repo);
    } else {
      gap = change.gap;
      earliest = change.earliest;
    }
  }
  return { gap, earliest, sources };
}

// The locked clearance row serializes all serving generations. An idle registration
// cannot attest beyond its own last sample, regardless of liveness elsewhere.
async function underCut<T>(tx: Tx, clearance: string, apply: (i: Intake, now: number) => T) {
  const [row] = await tx
    .select()
    .from(instanceSettings)
    .where(eq(instanceSettings.key, "git_release"))
    .for("update");
  const release = releaseReceipt.parse(row?.value);
  if (release.clearance !== clearance) throw Error("Intake clearance changed");
  // Transaction start can precede both the lock and an overtaken request.
  const [sample] = (await tx.execute<{ at: string }>(sql`select clock_timestamp() as at`)).rows;
  if (!sample) throw Error("Missing intake clock");
  const now = new Date(sample.at).getTime();
  const i: Intake = release.intake ?? { version: 1, gap: now, peers: {}, sources: {} };
  const earliest = earliestPeer(i),
    gap = i.gap;
  const result = apply(i, now);
  if (Number.isFinite(earliest) && (gap !== i.gap || earliest !== earliestPeer(i)))
    (i.displaced ??= []).push({ until: now, gap, earliest });
  if (i.displaced) {
    const through = Math.min(...Object.values(i.peers).map((p) => p.through));
    i.displaced = i.displaced.filter((change) => change.until >= through);
    if (!i.displaced.length) delete i.displaced;
  }
  // A slow first receipt can straddle marker expiry. Keep the 24h window
  // relative to the oldest unresolved server entry, not its later commit.
  if (i.unbound) {
    let oldest = now;
    for (const peer of Object.values(i.peers))
      for (const slot of peer.slots)
        oldest = Math.min(oldest, typeof slot === "number" ? peer.start : slot.at);
    for (const [repo, at] of Object.entries(i.unbound))
      if (at <= oldest - 86400000) Reflect.deleteProperty(i.unbound, repo);
  }
  await tx
    .update(instanceSettings)
    .set({ value: { ...release, intake: i } })
    .where(eq(instanceSettings.key, "git_release"));
  return result;
}

export class VerifiedListener {
  readonly id = randomUUID();
  private ready = false;
  private origin = 0;
  private sequence = 0;
  private pending = new Set<number>();
  constructor(
    private db: AppDb,
    private clearance: string,
  ) {}
  async start() {
    if (this.origin) throw Error("Listener generations cannot restart");
    await this.db.transaction((tx) =>
      underCut(tx, this.clearance, (i, now) => {
        this.origin = now - performance.now();
        i.peers[this.id] = { start: now, through: now, slots: [] };
      }),
    );
    this.ready = true;
  }
  private sample(i: Intake, now: number) {
    const peer = i.peers[this.id];
    if (!this.ready || !peer || peer.through > now) throw Error("Lost verified intake");
    if (!this.pending.size) peer.through = now;
    return peer;
  }
  run<T>(job: () => T) {
    return current.run({ listener: this }, job);
  }
  async checkpoint() {
    return this.db.transaction((tx) =>
      underCut(tx, this.clearance, (i, now) => this.sample(i, now).through),
    );
  }
  // Called by the held coverage owner under its source lock. A new source or
  // unexplained change starts prospective coverage, never retrospective credit.
  async source(tx: Tx, target: TagRepository, epoch: string | null) {
    const repo = tagRepoKey(target);
    const repository = unboundTagKey(target);
    await underCut(tx, this.clearance, (i, now) => {
      this.sample(i, now);
      if (epoch === null) replaceSource(i, repo, now);
      else if (
        i.sources[repo]?.epoch !== digest([epoch]) ||
        i.sources[repo].repository !== repository
      )
        replaceSource(i, repo, now, { epoch: digest([epoch]), repository, start: now });
    });
  }
  // A generation declared lost cannot subsequently attest, even when its
  // process resumes. Resolving its possible holes resets the coverage window.
  async lostPeer(id: string) {
    await this.db.transaction((tx) =>
      underCut(tx, this.clearance, (i, now) => {
        this.sample(i, now);
        if (i.peers[id]) {
          Reflect.deleteProperty(i.peers, id);
          i.gap = now;
        }
      }),
    );
  }
  async stop(lost = false) {
    this.ready = false;
    await this.db.transaction((tx) =>
      underCut(tx, this.clearance, (i, now) => {
        const peer = i.peers[this.id];
        if (!peer) return;
        if (lost || peer.slots.length || this.pending.size) i.gap = now;
        for (const other of Object.values(i.peers))
          if (other.start <= peer.through && other.through >= peer.start)
            other.start = Math.min(other.start, peer.start);
        Reflect.deleteProperty(i.peers, this.id);
      }),
    );
  }
  async enter(handle: (time: Date) => Promise<Response>) {
    const time = new Date(this.origin + performance.now());
    const seq = ++this.sequence;
    this.pending.add(seq);
    let registration;
    try {
      registration = await this.db.transaction((tx) =>
        underCut(tx, this.clearance, (i, now) => {
          const peer = this.sample(i, now);
          if (+time > now + 1 || +time < peer.start) i.gap = now;
          peer.slots.push({ seq, at: +time });
          // This parsed snapshot stays request-local. Only authenticated
          // admission can select a source; later resets still fence settlement.
          return atEntry(i, +time);
        }),
      );
    } catch (error) {
      // A failed commit response cannot tell us whether the slot exists.
      // Keep local checkpoints behind it until the gap is durable.
      try {
        await this.db.transaction((tx) =>
          underCut(tx, this.clearance, (i, now) => {
            const peer = this.sample(i, now);
            peer.slots = peer.slots.filter((s) => sequence(s) !== seq);
            i.gap = now;
          }),
        );
      } catch {
        // Only a new generation or lostPeer can resume coverage.
        this.ready = false;
      }
      throw error;
    } finally {
      this.pending.delete(seq);
    }
    const entry = {
      listener: this,
      seq,
      authenticated: false as Loss,
      failedBody: false,
      registration,
    };
    let result: Response;
    try {
      result = await current.run(entry, () => handle(time));
    } catch (error) {
      // Only a failed body read is conclusively pre-authentication. A journal
      // commit removes its slot atomically, so a later throw cannot undo it.
      await this.db.transaction((tx) =>
        this.resolve(tx, entry.authenticated || !entry.failedBody, seq),
      );
      throw error;
    }
    // Authentication failures close an untrusted slot. A verified request that
    // missed the atomic journal handoff cannot certify continued coverage.
    await this.db.transaction((tx) =>
      this.resolve(tx, entry.authenticated || result.status >= 500, seq),
    );
    return result;
  }
  async resolve(tx: Tx, lost: Loss = false, seq = current.getStore()?.seq) {
    if (seq === undefined) return;
    await underCut(tx, this.clearance, (i, now) => {
      const p = this.sample(i, now);
      if (p.slots.some((s) => sequence(s) === seq) && lost) {
        if (typeof lost === "string") {
          const source = i.sources[lost];
          if (source) replaceSource(i, lost, now, { ...source, start: now });
        } else if (typeof lost === "object") {
          (i.unbound ??= {})[lost.unbound] = now;
          for (const [repo, source] of Object.entries(i.sources))
            if (source.repository === lost.unbound)
              replaceSource(i, repo, now, { ...source, start: now });
        } else i.gap = now;
      }
      p.slots = p.slots.filter((s) => sequence(s) !== seq);
    });
  }
  async cut(tx: Tx, repo: string, repository?: string) {
    return underCut(tx, this.clearance, (i, now) => {
      const p = this.sample(i, now);
      let start = p.start;
      const peers = Object.values(i.peers);
      for (let prior = Infinity; start < prior;) {
        prior = start;
        for (const other of peers)
          if (other.through >= start && other.start <= p.through)
            start = Math.min(start, other.start);
      }
      const matching = (snapshot: Pick<Intake, "sources">) => {
        const s = snapshot.sources[repo];
        return !repository || s?.repository === repository ? s : undefined;
      };
      const source = matching(i);
      const registration = current.getStore()?.registration;
      const entry = registration ?? i;
      const original = matching(entry);
      const earliest = Math.min(...peers.map((o) => o.start));
      return {
        entryEpoch: original?.epoch ?? null,
        // Do not collapse these into max(): a reset after entry can neither
        // prove a first-day original nor erase an earlier short history.
        entryBounds: [entry.gap, original?.start ?? now, registration?.earliest ?? earliest],
        serviceSince: start,
        possibleServiceSince: earliest,
        since: Math.max(start, i.gap, source?.start ?? now),
        // An older generation can still attest across this join. Its start
        // alone can defer a decision, never establish positive coverage.
        possibleSince: Math.max(earliest, i.gap, source?.start ?? now),
        epoch: source?.epoch ?? null,
        blocked: !!this.pending.size || peers.some((o) => o.slots.length > 0),
      };
    });
  }
}
export function intakeCut(tx: Tx, repo: string, repository: string) {
  return current.getStore()?.listener.cut(tx, repo, repository);
}
export function authenticatedTagEntry(loss: Loss) {
  const entry = current.getStore();
  if (entry?.seq) entry.authenticated = loss;
}
export function failedIntakeBody() {
  const entry = current.getStore();
  if (entry?.seq) entry.failedBody = true;
}
export function journaled(tx: Tx, lost: Loss = false) {
  return current.getStore()?.listener.resolve(tx, lost);
}
export function receiveAtEntry(
  listener: VerifiedListener | undefined,
  handle: (time: Date) => Promise<Response>,
) {
  return listener ? listener.enter(handle) : handle(new Date());
}
