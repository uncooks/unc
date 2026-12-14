import { requireSigningSecret } from "@/server/lib/signing-secret";
import { randomUUID } from "node:crypto";
import { SignJWT, jwtVerify } from "jose";
import { z } from "zod";

const mcpJwtRoleSchema = z.enum(["manager", "coordinator", "worker"]);
export type McpJwtRole = z.infer<typeof mcpJwtRoleSchema>;

const mcpJwtPayloadShape = {
  sub: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z][a-z0-9_]*$/), // wire_name
  task: z.string().min(1),
  projectId: z.string().min(1),
  role: mcpJwtRoleSchema,
  executionGeneration: z.number().int().min(0).max(2_147_483_647),
  /**
   * Per-token nonce, minted by {@link signMcpJwt} and never supplied by a
   * caller. Every signing is one spawn's `UNC_MCP_SESSION_TOKEN`, so this is a
   * spawn-unique value BOUND TO THE CREDENTIAL the request authenticated with —
   * which is what MCP command identity needs and `executionGeneration` cannot
   * give (it can stay unchanged across respawns). A valid token with no
   * nonce claim resolves to a null nonce. See `server/mcp/command-id.ts`.
   */
  nonce: z.string().min(1).max(64).optional(),
};

const mcpJwtPayloadSchema = z.object(mcpJwtPayloadShape).strict();
const verifiedMcpJwtPayloadSchema = z
  .object({
    ...mcpJwtPayloadShape,
    iat: z.number().int().nonnegative(),
    exp: z.number().int().positive(),
  })
  .strict();

export type McpJwtPayload = z.infer<typeof mcpJwtPayloadSchema>;
/** The nonce is minted at signing time, so callers never pass one. */
export type McpJwtSignPayload = Omit<McpJwtPayload, "nonce">;

export function getMcpJwtSecret(): string {
  const s = process.env.MCP_SESSION_JWT_SECRET;
  if (s && s.length >= 16) return requireSigningSecret("MCP_SESSION_JWT_SECRET", s, 16);
  if (
    process.env.NODE_ENV !== "production" &&
    (process.env.VITEST === "true" || process.env.NODE_ENV === "test")
  ) {
    return "test-mcp-jwt-secret-min-16-chars!!";
  }
  throw new Error("MCP_SESSION_JWT_SECRET must be set and at least 16 characters");
}

function encoder(secret: string): Uint8Array {
  return new TextEncoder().encode(secret);
}

export async function verifyMcpJwt(token: string, secret: string): Promise<McpJwtPayload> {
  const { payload } = await jwtVerify(token, encoder(secret), { algorithms: ["HS256"] });
  const verified = verifiedMcpJwtPayloadSchema.parse(payload);
  return mcpJwtPayloadSchema.parse({
    sub: verified.sub,
    task: verified.task,
    projectId: verified.projectId,
    role: verified.role,
    executionGeneration: verified.executionGeneration,
    ...(verified.nonce === undefined ? {} : { nonce: verified.nonce }),
  });
}

export async function signMcpJwt(
  payload: McpJwtSignPayload,
  secret: string,
  expiresIn = "7d",
): Promise<string> {
  return new SignJWT({
    task: payload.task,
    projectId: payload.projectId,
    role: payload.role,
    executionGeneration: payload.executionGeneration,
    nonce: randomUUID(),
  })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(payload.sub)
    .setIssuedAt()
    .setExpirationTime(expiresIn)
    .sign(encoder(secret));
}
