import { gitPatConfigSchema, gitPatCoverageSchema } from "../db/json-types";
import { bindingMatches, gitTransportTokenBinding } from "@/lib/sealed-secret";
import { setTimeout as delay } from "node:timers/promises";
import type { AppDb } from "@/server/db/client";
import { getEnvelopeWithIdentity, SECRET_NAMES } from "../kbs/secrets-store";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { instanceSettings, projects } from "@/server/db/schema";
import { hashTaskStatePayload as hash } from "@/server/task-state/payload-hash";
import { type Tx, requireEvidence } from "./backfill-evidence";
import {
  observerClock,
  observerInventory,
  type Inventory,
  type Observer,
} from "./observer-inventory";
import { upgradeCandidates } from "./remote-connection";
import { upgradeState, type UpgradeReceipt, type UpgradeState } from "./upgrade-state";
import { legacyOriginId } from "./legacy-authority";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const ids = z.array(z.string());
const source = upgradeState.shape.source;
const outcome = z.union([
  z.strictObject({
    status: z.literal("verified"),
    deadline: z.number(),
    pat: z
      .strictObject({
        gitProvider: gitPatConfigSchema.shape.provider,
        origin: gitPatConfigSchema.shape.origin,
        owner: gitPatConfigSchema.shape.owner,
        expiresAt: gitPatConfigSchema.shape.expiresAt,
        coverage: gitPatCoverageSchema,
      })
      .optional(),
  }),
  z.strictObject({ status: z.enum(["conflict", "denied"]) }),
  z.strictObject({ status: z.literal("retry"), retryAfterMs: z.number().optional() }),
]);
export type ConnectionOutcome = z.infer<typeof outcome>;
const owner = z.strictObject({
  id: z.string(),
  accountId: z.string(),
  original: source,
  slot: digest.nullable(),
  custody: z.enum(["none", "hook", "move", "unresolved"]),
  current: source,
  moved: digest.nullable(),
  lost: z.literal(true).optional(),
  connection: z
    .strictObject({
      attempt: z.uuid(),
      at: z.number(),
      drain: z.number(),
      reply: outcome.optional(),
    })
    .optional(),
});
const use = z.strictObject({
  route: z.string(),
  id: z.string(),
  kind: z.enum(["group", "project"]).nullable(),
  path: z.string().nullable(),
  valid: z.boolean(),
});
const frozen = z.strictObject({
  routes: digest,
  owners: digest,
  uses: z.array(use),
  orphan: z.boolean(),
  authorities: z.array(z.strictObject({ route: z.string(), integration: z.string().nullable() })),
});
const observation = z.strictObject({
  attempt: z.uuid(),
  at: z.number(),
  until: z.number(),
  scope: digest,
  seen: ids,
});
const scan = z.strictObject({
  id: z.string(),
  unknown: ids,
  conflicts: ids,
  proof: observation.nullable(),
});
const pending = z.strictObject({
  id: z.string(),
  attempt: z.uuid(),
  at: z.number(),
  until: z.number(),
  drain: z.number(),
  admitted: z.boolean(),
  armed: z.boolean(),
  replaced: z.boolean(),
  reply: z
    .strictObject({
      seen: ids,
      conflicts: ids,
      accounted: z.boolean(),
      complete: z.boolean(),
      deadline: z.number(),
    })
    .optional(),
  routes: ids,
});
const fact = z.strictObject({ key: digest, required: z.boolean(), stamp: z.string() });
const signing = z.strictObject({
  attempt: z.uuid(),
  scope: digest,
  at: z.number(),
  until: z.number(),
  facts: z.array(fact),
  complete: z.number().nullable(),
  mint: z.array(z.strictObject({ key: digest, token: digest })),
});
const UPGRADE_CONCURRENCY = 4;
const schema = z.strictObject({
  run: z.uuid(),
  database: z.string(),
  baseline: digest,
  inventory: frozen,
  owners: z.array(owner),
  facts: z.array(fact),
  scans: z.array(scan),
  pending: z.array(pending),
  reads: z.array(z.strictObject({ id: z.uuid(), drain: z.number() })).max(UPGRADE_CONCURRENCY),
  signing: signing.nullable(),
});
export type Clearance = z.infer<typeof schema>;
export type ScanAttempt = z.infer<typeof pending>;
export type SigningFact = z.infer<typeof fact>;

export function observerKey({ binding, generation, accountId, id, expires, candidates }: Observer) {
  return { binding, generation, accountId, id, expires, routes: candidates.map((r) => r.id) };
}
function original(owners: Clearance["owners"]) {
  return hash(
    owners.map(({ id, accountId, original, slot, custody }) => ({
      id,
      accountId,
      original,
      slot,
      custody,
    })),
  );
}
async function slots(tx: Tx) {
  return (
    await tx.execute<{ id: string; account: string; project: string; binding: string }>(sql`
 select id,account_id account, scope_id project, encode(sha256(convert_to((to_jsonb(s)-'scope'-'scope_id'-'name')::text,'UTF8')),'hex') binding
 from secrets s where scope='project' and name='git_token'`)
  ).rows;
}
export async function freezeClearance(tx: Tx, base: UpgradeReceipt, live: Inventory) {
  const tokens = await slots(tx);
  const rows = await tx.select().from(projects).orderBy(projects.id);
  const owners = rows.map(({ id, accountId, gitUpgrade }) => {
    const original = gitUpgrade?.source ?? null;
    const token = tokens.find((s) => s.project === id);
    const custody = !token
      ? "none"
      : !original || token.account !== accountId
        ? "unresolved"
        : original.kind === "project_pat"
          ? "move"
          : "hook";
    return owner.parse({
      id,
      accountId,
      original,
      current: original,
      slot: token?.binding ?? null,
      custody,
      moved: null,
    });
  });
  // A native connection does not attest to an unrelated project secret.
  // Check only custody and binding here; hook authorization belongs to boot.
  for (const owner of owners) {
    if (owner.custody !== "hook") continue;
    const route = live.attachments.find(
      (r) => r.id === legacyOriginId({ projectId: owner.id, accountId: owner.accountId }),
    );
    const stored = await tx
      .transaction((sp) =>
        getEnvelopeWithIdentity(sp, {
          scope: "project",
          scopeId: owner.id,
          name: SECRET_NAMES.gitToken,
        }),
      )
      .catch((error: Error) => {
        if (error instanceof z.ZodError || error.message === "Invalid stored secret envelope")
          return null;
        throw error;
      });
    if (
      !route ||
      !stored ||
      !bindingMatches(stored.envelope.bind, gitTransportTokenBinding(route.repoUrl))
    ) {
      owner.custody = "unresolved";
      continue;
    }
    const key = await tx.execute(
      sql`select id from account_keys where id=${stored.envelope.kid} and account_id=${owner.accountId} and status in ('active','retiring') and retire_requested_at is null`,
    );
    if (!key.rows.length) owner.custody = "unresolved";
  }
  const all = await upgradeCandidates(tx, live.attachments);
  const uses: Clearance["inventory"]["uses"] = [];
  const authorities = live.attachments.map((r, i) => {
    const choices = all[i];
    for (const candidate of choices?.candidates ?? []) {
      if (!candidate.id || !candidate.native) continue;
      const grant = candidate.selection?.anchor.grant;
      uses.push({
        route: r.id,
        id: candidate.id,
        kind: grant?.kind ?? null,
        path: grant?.path ?? null,
        valid: !!candidate.selection,
      });
    }
    const converted = owners.find(
      (o) => o.id === r.projectId && legacyOriginId(r) === r.id,
    )?.original;
    return {
      route: r.id,
      integration: converted?.id ?? choices?.selected?.anchor.integrationId ?? null,
    };
  });
  const value = schema.parse({
    run: base.run,
    database: base.database,
    baseline: hash(base),
    owners,
    inventory: {
      routes: live.routes,
      owners: original(owners),
      uses,
      authorities,
      orphan: tokens.some((t) => !owners.some((o) => o.id === t.project)),
    },
    facts: [],
    scans: base.observers.map(({ id }) => ({ id, unknown: [], conflicts: [], proof: null })),
    pending: [],
    reads: [],
    signing: null,
  });
  await tx.insert(instanceSettings).values({ key: "git_upgrade_clearance", value });
}
export async function checkpoint(tx: Tx, base: UpgradeReceipt) {
  const [row] = await tx
    .select()
    .from(instanceSettings)
    .where(eq(instanceSettings.key, "git_upgrade_clearance"))
    .for("update");
  const c = schema.safeParse(row?.value).data;
  requireEvidence(
    c &&
      c.run === base.run &&
      c.database === base.database &&
      c.baseline === hash(base) &&
      c.inventory.owners === original(c.owners) &&
      hash(c.owners.map((o) => o.id)) === hash(base.projects) &&
      hash(c.scans.map((s) => s.id)) === hash(base.observers.map((o) => o.id)),
    "missing or incompatible Git clearance checkpoint",
    "database",
  );
  return c;
}
export async function saveCheckpoint(tx: Tx, value: Clearance) {
  await tx
    .update(instanceSettings)
    .set({ value: schema.parse(value) })
    .where(eq(instanceSettings.key, "git_upgrade_clearance"));
}

export async function checkCustody(tx: Tx, c: Clearance, live: Inventory, base: UpgradeReceipt) {
  const tokens = await slots(tx);
  requireEvidence(
    !c.inventory.orphan &&
      live.routes === c.inventory.routes &&
      tokens.length === c.owners.filter((o) => o.slot && !o.moved).length,
    "route inventory changed",
    "database",
  );
  const extra = new Set<string>();
  for (const o of c.owners) {
    const token = tokens.find((t) => t.project === o.id);
    if (o.moved) {
      const observer = live.observers.find((a) => a.id === o.original?.id);
      requireEvidence(
        o.custody === "move" && observer && hash(observerKey(observer)) === o.moved && !token,
        "moved PAT changed",
        o.id,
      );
      extra.add(observer.id);
    } else
      requireEvidence(
        (token?.binding ?? null) === o.slot && (!token || token.account === o.accountId),
        "token changed",
        o.id,
      );
  }
  requireEvidence(
    hash(live.observers.filter((a) => !extra.has(a.id)).map(observerKey)) === hash(base.observers),
    "observer changed",
    "database",
  );
}

export async function creditConnection(
  tx: Tx,
  base: UpgradeReceipt,
  id: string,
  before: UpgradeState["source"],
  state: UpgradeState,
) {
  const c = await checkpoint(tx, base);
  const o = c.owners.find((o) => o.id === id);
  requireEvidence(
    o && hash(o.current) === hash(before) && o.original?.id === state.source?.id,
    "connection changed",
    id,
  );
  if (state.moved) {
    const live = await observerInventory(tx, true);
    const observer = live.observers.find((a) => a.id === state.moved);
    requireEvidence(
      observer && o.custody === "move" && observer.id === o.original?.id,
      "PAT destination changed",
      id,
    );
    o.moved = hash(observerKey(observer));
  }
  delete o.lost;
  o.current = state.source;
  c.signing = null;
  await saveCheckpoint(tx, c);
}

// Short critical sections only. Serialize before taking any NOWAIT account
// or inventory locks, including on the runtime socket owner.
export async function serializeUpgrade(tx: Tx) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('git_upgrade_clearance',0))`);
}

// All replicas share four slots. A crashed caller's reservation survives the
// last possible send plus authenticated ACK drain, never extending its proof.
export async function withUpgradeRead<T>(
  db: AppDb,
  base: UpgradeReceipt,
  until: number,
  read: () => Promise<T>,
  observer?: ScanAttempt,
) {
  const id = crypto.randomUUID();
  for (let pause = 25; ; pause = Math.min(250, pause * 2)) {
    const admitted = await db.transaction(async (tx) => {
      await serializeUpgrade(tx);
      const c = await checkpoint(tx, base);
      const now = await observerClock(tx);
      const pending = observer && c.pending.find((p) => p.attempt === observer.attempt);
      if (observer && (!pending || pending.replaced)) return "expired";
      if (now >= until) {
        // No replica can have dispatched this attempt without a committed slot.
        if (pending && !pending.admitted) {
          c.pending = c.pending.filter((p) => p !== pending);
          await saveCheckpoint(tx, c);
        }
        return "expired";
      }
      c.reads = c.reads.filter((r) => r.drain > now);
      if (c.reads.length >= UPGRADE_CONCURRENCY) return "wait";
      if (pending) pending.admitted = true;
      c.reads.push({ id, drain: pending?.drain ?? until + 60_000 });
      await saveCheckpoint(tx, c);
      return "admitted";
    });
    requireEvidence(admitted !== "expired", "read deadline", "database");
    if (admitted === "admitted") break;
    await delay(pause);
  }
  try {
    return await read();
  } finally {
    // A failed slot release must not discard an authenticated contradiction.
    await db
      .transaction(async (tx) => {
        await serializeUpgrade(tx);
        const c = await checkpoint(tx, base);
        c.reads = c.reads.filter((r) => r.id !== id);
        await saveCheckpoint(tx, c);
      })
      .catch(() => {
        console.warn("[git-upgrade] Read slot held until drain.");
      });
  }
}

export async function boundedReads<T>(work: T[], read: (input: T) => Promise<void>) {
  let next = 0;
  const lane = async () => {
    while (next < work.length) {
      const item = work[next++];
      if (item !== undefined) await read(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(work.length, UPGRADE_CONCURRENCY) }, lane));
}
