import { z } from "zod";
import {
  authExtensionAccessGate,
  type AccessGateDecision,
  type AccessGateInput,
  type AccessGateSurface,
} from "./extensions";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

const decisionSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("allow") }),
  z.strictObject({ kind: z.literal("deny") }),
  z.strictObject({ kind: z.literal("redirect"), url: z.string() }),
]);

/** An unregistered gate contributes no restriction. A registered gate must explicitly allow access. */
export async function decideAccess(input: AccessGateInput): Promise<AccessGateDecision> {
  const gate = authExtensionAccessGate();
  if (!gate) return { kind: "allow" };
  try {
    const decision = decisionSchema.safeParse(await gate(input));
    if (!decision.success) return { kind: "deny" };
    if (decision.data.kind !== "redirect") return decision.data;

    const raw = decision.data.url;
    if (
      !/^https?:\/\//i.test(raw) ||
      raw !== raw.trim() ||
      Array.from(raw).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
    )
      return { kind: "deny" };
    const url = new URL(raw);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password)
      return { kind: "deny" };
    return { kind: "redirect", url: url.href };
  } catch {
    return { kind: "deny" };
  }
}

export interface SessionPrincipal {
  user: { id: string };
  session: { id: string };
}

/** This receives only a session that the surface has already authenticated. */
export async function gateSessionAccess(
  session: SessionPrincipal | null,
  db: AppDbOrTx,
  surface: AccessGateSurface,
): Promise<AccessGateDecision> {
  if (!session) return { kind: "allow" };
  return decideAccess({ db, userId: session.user.id, sessionId: session.session.id, surface });
}
