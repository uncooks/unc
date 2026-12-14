import { hkdfSync } from "node:crypto";
import { decodeJwt, SignJWT } from "jose";
import { requireMasterKey } from "@/server/kbs/master-key";
import type { Span } from "@opentelemetry/api";
import type { TestDb } from "./db";
import { eq } from "drizzle-orm";
import { runtimes } from "@/server/db/schema";
import { signAdmissionToken } from "@/server/kbs/admission-token";
import { runtimeKeySetDigest } from "@/server/kbs/runtime-key-set";
import { LocalKbsBroker } from "@/server/kbs/key-broker";
import { verifyApiKey } from "@/server/runtime/api-key-hash";
import type { AppDb } from "@/server/db/client";
import type { PendingAdmission, RuntimeSignalContext } from "@/server/runtime/connection";
import {
  RUNTIME_PROTOCOL_VERSION,
  type AdmissionProofMessage,
  type HandshakeAckMessage,
  type RuntimeSignal,
} from "@/server/runtime/protocol";
import { handleAdmissionProof, handleHandshakeSignal } from "@/server/runtime/signals/handshake";
import { generateAccountKeyPair } from "@/server/kbs/hpke-node";
import {
  ADMISSION_POP_INFO,
  createHpkeSuite,
  decodeBase64Url,
  encodeBase64Url,
  utf8,
} from "@/lib/sealed-secret";

/** Pre-issue a JWT for the exact key used by this test client. Endpoint tests call HTTP directly. */
export async function issueTestAdmissionToken(
  db: AppDb,
  runtime: { runtimeId: string; apiKey: string },
  runtimePublicKey: string,
): Promise<string> {
  const [row] = await db.select().from(runtimes).where(eq(runtimes.id, runtime.runtimeId));
  if (!row || !(await verifyApiKey(row.apiKeyHash, runtime.apiKey)))
    return "invalid-admission-token";
  return db.transaction(async (tx) => {
    const accountId = row.accountId;
    await new LocalKbsBroker(tx).provisionAccount(tx, accountId);
    const fingerprint = await runtimeKeySetDigest(tx, runtime.runtimeId);
    if (!fingerprint) throw new Error("Missing runtime fingerprint");
    return signAdmissionToken({
      runtimeId: runtime.runtimeId,
      accountId,
      runtimePublicKey,
      fingerprint,
      apiKeyHash: row.apiKeyHash,
    });
  });
}

/** Create a signed legacy JWT without exposing legacy minting in the application. */
export async function legacyTestAdmissionToken(token: string): Promise<string> {
  const { account_id, ...common } = decodeJwt(token);
  const master = requireMasterKey();
  try {
    const signingKey = new Uint8Array(
      hkdfSync("sha256", master, Buffer.alloc(0), "unc/admission-token/v1", 32),
    );
    try {
      return await new SignJWT({ ...common, own: "user", accounts: [account_id] })
        .setProtectedHeader({ alg: "HS256" })
        .sign(signingKey);
    } finally {
      signingKey.fill(0);
    }
  } finally {
    master.fill(0);
  }
}

export async function admissionProofFor(
  ack: HandshakeAckMessage,
  privateKey: Uint8Array,
  admissionToken: string,
): Promise<AdmissionProofMessage> {
  if (!ack.popChallenge) throw new Error("Expected a local admission HPKE challenge");
  const suite = createHpkeSuite();
  const recipient = await suite.createRecipientContext({
    recipientKey: await suite.kem.deserializePrivateKey(privateKey),
    enc: decodeBase64Url(ack.popChallenge.enc),
    info: utf8.encode(ADMISSION_POP_INFO),
  });
  const pop = new Uint8Array(
    await recipient.open(decodeBase64Url(ack.popChallenge.ct), utf8.encode(ack.connectionId)),
  );
  try {
    return {
      v: RUNTIME_PROTOCOL_VERSION,
      kind: "admissionProof",
      connectionId: ack.connectionId,
      admissionToken,
      pop: encodeBase64Url(pop),
    };
  } finally {
    pop.fill(0);
  }
}

/** Exercise both admission phases in direct-handler tests. */
export async function completeTestHandshake(
  db: AppDb,
  signal: Omit<Extract<RuntimeSignal, { type: "Handshake" }>, "admission" | "capabilities"> & {
    apiKey: string;
    capabilities?: readonly string[];
  },
  ctx: RuntimeSignalContext,
  span: Span,
): Promise<void> {
  const pair = await generateAccountKeyPair();
  const admissionToken = await issueTestAdmissionToken(db, signal, pair.publicKey);
  const { apiKey, ...handshake } = signal;
  void apiKey;
  let staged: { pending: PendingAdmission; ack: HandshakeAckMessage } | undefined;
  try {
    await handleHandshakeSignal(
      db,
      {
        ...handshake,
        admission: { kind: "local", admissionToken, runtimePublicKey: pair.publicKey },
        capabilities: signal.capabilities ? [...signal.capabilities] : undefined,
      },
      {
        ...ctx,
        stageAdmission: (pending, ack) => {
          staged = { pending, ack };
          return true;
        },
      },
      span,
    );
    if (staged) {
      try {
        await handleAdmissionProof(
          db,
          await admissionProofFor(staged.ack, pair.privateKey, admissionToken),
          staged.pending,
          ctx,
        );
      } catch (error) {
        if (!(error instanceof Error) || error.message !== "admission_failed") throw error;
        ctx.ws.close(1008, "admission_failed");
      }
    }
  } finally {
    staged?.pending.pop.fill(0);
    pair.privateKey.fill(0);
  }
}

/** Pause immediately before proof verification or after its transaction commits. */
export function pauseAdmissionTransaction(
  db: TestDb,
  gate: import("./db-gate").Gate,
  phase: "before" | "after",
): TestDb {
  let transactions = 0;
  return new Proxy(db, {
    get(target, property) {
      if (property !== "transaction") {
        // eslint-disable-next-line @typescript-eslint/no-restricted-types -- Transparent database proxy forwards non-transaction members.
        const value: unknown = Reflect.get(target, property);
        // eslint-disable-next-line @typescript-eslint/no-restricted-types -- Database methods accept generic Drizzle arguments.
        type Method = (...args: unknown[]) => unknown;
        return typeof value === "function" ? (value as Method).bind(target) : value;
      }
      const transaction: TestDb["transaction"] = async (fn, config) => {
        // Fixture issuance, staging and proof each own a transaction.
        const proof = ++transactions === 3;
        if (proof && phase === "before") {
          gate.arrive();
          await gate.released;
        }
        const result = await target.transaction(fn, config);
        if (proof && phase === "after") {
          gate.arrive();
          await gate.released;
        }
        return result;
      };
      return transaction;
    },
  });
}
