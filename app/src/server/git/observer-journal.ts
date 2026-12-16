import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { link, lstat, open, mkdir, readFile, readdir, rename, unlink } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import type { AppDb } from "@/server/db/client";
import { requireEvidence, type Tx } from "./backfill-evidence";
import { digest } from "./legacy-authority";
import {
  earliest,
  lockedObserverAdmin,
  observerClock,
  observerInventory,
  type Inventory,
  type Observer,
} from "./observer-inventory";

interface Scan {
  attempt: string;
  admitted: string;
  actor: string;
  at: number;
  vector: string;
  observations: string[];
  paths?: { identity: string; outcome: string }[];
  deadline: number | null;
}
interface Duty {
  id: string;
  accountId: string;
  provider: Observer["provider"];
  binding: string;
  generation: string;
  status: "missing" | "pending" | "incomplete" | "denied" | "confirm" | "retired" | "complete";
  unknown: string[];
  first?: Scan;
  last?: Scan;
  receiptId?: string;
  disposition?: { actor: string; membership: string; at: number };
}
interface Journal {
  original: string;
  runId: string;
  transfer: string;
  signingReceipts?: string;
  routes: string;
  // A new contradiction must advance even an already present conflict revision.
  markers: Record<string, string | null>;
  pending?: { id: string; attempt: string; routes: string[] };
  duties: Duty[];
}

function authenticate(sequence: number, body: string) {
  const key = process.env.BETTER_AUTH_SECRET;
  requireEvidence(key && key.length >= 32, "missing deployment secret", "observer");
  return createHmac("sha256", key)
    .update("unc:observer-checkpoint:v1\0" + String(sequence) + "\0" + body)
    .digest();
}

async function flushDirectory(path: string) {
  const dir = await open(path, "r");
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}

async function publish(path: string, body: string) {
  const file = await open(path, "wx", 0o600);
  try {
    await file.writeFile(body);
    await file.sync();
  } finally {
    await file.close();
  }
}

export interface ObserverRun {
  original: string;
  runId: string;
}
export const observerRunSchema = z.strictObject({ original: z.uuid(), runId: z.uuid() });

/** The protected append-only history is a separate rollback anchor for the writable journal. */
export async function withObserverJournal<T>(
  directory: string,
  pin: ObserverRun | null,
  mode: "capture" | "restart" | "use",
  work: (state: Journal, save: () => Promise<void>) => Promise<T>,
) {
  const info = await lstat(directory);
  requireEvidence(
    isAbsolute(directory) &&
      info.isDirectory() &&
      (info.mode & 0o077) === 0 &&
      info.uid === process.getuid?.(),
    "private directory required",
    "observer",
  );
  const history = join(directory, "checkpoints");
  const lock = join(directory, "busy");
  const current = join(directory, "journal");
  await publish(lock, "held");
  try {
    if (mode === "capture") await mkdir(history, { mode: 0o700 });
    const attrs = await lstat(history);
    requireEvidence(
      attrs.isDirectory() && attrs.uid === info.uid && (attrs.mode & 0o077) === 0,
      "private checkpoints required",
      "observer",
    );
    const names = await readdir(history);
    let seq = names.length;
    requireEvidence(
      names.every((n) => /^[1-9][0-9]*$/.test(n) && Number(n) <= seq),
      "checkpoint missing",
      "observer",
    );
    const read = async (n: number) => {
      const raw = await readFile(join(history, String(n)), "utf8");
      const body = raw.slice(64);
      requireEvidence(
        timingSafeEqual(authenticate(n, body), Buffer.from(raw.slice(0, 64), "hex")),
        "invalid checkpoint",
        "observer",
      );
      return { raw, state: JSON.parse(body) as Journal };
    };
    let state: Journal;
    if (mode === "capture") {
      const runId = randomUUID();
      state = { runId, original: runId, transfer: "", routes: "", markers: {}, duties: [] };
    } else {
      const latest = await read(seq);
      state = latest.state;
      const original = (await read(1)).state;
      requireEvidence(
        pin &&
          state.original === pin.original &&
          original.runId === pin.original &&
          state.runId === pin.runId,
        "wrong original or active run",
        "observer",
      );
      requireEvidence(
        original.transfer === state.transfer &&
          original.routes === state.routes &&
          digest(original.duties.map((d) => d.binding)) ===
            digest(state.duties.map((d) => d.binding)),
        "original obligations changed",
        "observer",
      );
      if (mode === "use")
        requireEvidence(
          latest.raw === (await readFile(current, "utf8")),
          "journal differs from checkpoint",
          "observer",
        );
    }
    const save = async () => {
      const body = JSON.stringify(state);
      const raw = authenticate(++seq, body).toString("hex") + body;
      // Stage outside the numbered namespace. A crash during write or sync
      // must leave the preceding authenticated checkpoint as the latest.
      const staged = join(directory, randomUUID());
      await publish(staged, raw);
      await link(staged, join(history, String(seq)));
      await flushDirectory(history);
      await unlink(staged);
      const temp = join(directory, randomUUID());
      await publish(temp, raw);
      await rename(temp, current);
      await flushDirectory(directory);
    };
    return await work(state, save);
  } finally {
    await unlink(lock);
  }
}

export function checkInventory(state: Journal, live: Inventory, restart = false) {
  requireEvidence(
    state.routes === live.routes && state.duties.length === live.observers.length,
    "observer inventory changed",
    "observer",
  );
  for (const [index, duty] of state.duties.entries()) {
    const current = live.observers[index];
    requireEvidence(
      current?.binding === duty.binding && (restart || current.generation === duty.generation),
      "observer generation changed",
      duty.id,
    );
  }
  for (const remote of live.attachments)
    if (remote.marker && !Object.hasOwn(state.markers, remote.id)) state.markers[remote.id] = null;
}

export async function freezeObservers(
  db: AppDb,
  directory: string,
  transfer: object,
  pin: ObserverRun | null,
) {
  return withObserverJournal(directory, pin, pin ? "restart" : "capture", (state, save) =>
    db.transaction(async (tx) => {
      const live = await observerInventory(tx);
      if (pin) {
        requireEvidence(state.transfer === digest(transfer), "transfer changed", "observer");
        checkInventory(state, live, true);
        state.runId = randomUUID();
        delete state.signingReceipts;
      }
      state.transfer = digest(transfer);
      state.routes = live.routes;
      const pending = state.pending;
      state.duties = live.observers.map((observer, index) => {
        const { id, accountId, provider, binding, generation, overflow } = observer;
        requireEvidence(!overflow, "App inventory over 100 unsupported", id);
        const unknown = new Set(state.duties[index]?.unknown);
        if (pending?.id === id) for (const route of pending.routes) unknown.add(route);
        return {
          id,
          accountId,
          provider,
          binding,
          generation,
          status: "missing",
          unknown: [...unknown],
        };
      });
      delete state.pending;
      checkInventory(state, live);
      await save();
      return {
        original: state.original,
        runId: state.runId,
        attachments: live.attachments.map(({ id, accountId, projectId }) => ({
          id,
          accountId,
          projectId,
        })),
        observers: live.observers.map(({ id, accountId, provider, size, candidates }) => ({
          id,
          accountId,
          provider,
          routes: candidates.map((r) => r.id),
          ...(provider === "github_app" ? { lastReportedSize: size } : {}),
        })),
      };
    }),
  );
}

/** The switch owner supplies an upper bound including skew and switch duration. */
export function requireObserverWindow(
  checkedAt: number,
  validUntil: number | null,
  switchBy: number,
) {
  requireEvidence(
    Number.isFinite(switchBy) &&
      switchBy >= checkedAt &&
      (validUntil === null || switchBy < validUntil),
    "observer evidence expired",
    "observer",
  );
}

export async function checkObserverRelease(tx: Tx, state: Journal, transfer: object) {
  requireEvidence(
    !state.pending && state.transfer === digest(transfer),
    "pending observer or wrong transfer",
    "observer",
  );
  const live = await observerInventory(tx);
  checkInventory(state, live);
  for (const [id, prior] of Object.entries(state.markers))
    requireEvidence(
      live.attachments.some((r) => r.id === id && r.marker && r.marker !== prior),
      "unsettled contradiction",
      id,
    );
  let deadline: number | null = null;
  for (const [index, duty] of state.duties.entries()) {
    const row = live.observers[index];
    requireEvidence(
      row &&
        duty.last &&
        !duty.unknown.length &&
        (duty.status === "complete" || duty.status === "retired"),
      "observer scan or confirmation incomplete",
      duty.id,
    );
    if (duty.status === "retired") {
      const actor = duty.disposition;
      requireEvidence(actor, "missing disposition", duty.id);
      requireEvidence(
        actor.membership === (await lockedObserverAdmin(tx, duty.accountId, actor.actor)),
        "disposition admin changed",
        duty.id,
      );
    }
    deadline = earliest(deadline, row.expires, duty.last.deadline, duty.first?.deadline ?? null);
  }
  const now = await observerClock(tx);
  requireObserverWindow(now, deadline, now);
  return {
    original: state.original,
    runId: state.runId,
    checkedAt: new Date(now).toISOString(),
    validUntil: deadline === null ? null : new Date(deadline).toISOString(),
  };
}
