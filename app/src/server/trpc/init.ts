import { SigningCredentialRefusal } from "@/server/git/errors";
import { queryBatch, type createProjectAccessBatch, type TaskIngress } from "@/server/trpc/access";
import { ForgeAutomationChoicesError } from "@/lib/forge-automation";
import { ProjectDeletionStartedError } from "@/server/db/normal-work-authority";
import { AccountDeletionStartedError } from "@/server/db/account-deletion-authority";
import { isRepoNotReadyError } from "@/server/git/repo-not-ready";
import { isRuntimeRequiredError } from "@/server/git/runtime-required";
import { GitlabBotDiagnosticError } from "@/server/git/gitlab-bot/diagnostic-error";
import { isMcpToolError } from "@/server/engine/mcp-tool-error";
import { ZodError } from "zod";
import { InputFieldsError } from "@/server/trpc/input-fields-error";
import {
  CommandRecoveringError,
  CommandRefusedError,
  CommandWarningRefusedError,
} from "@/server/task-state/command-refused-error";
import { initTRPC, TRPCError } from "@trpc/server";
import superjson from "superjson";
import type { AppDb } from "@/server/db/client";
import { withSpan } from "@/server/tracing";
import { publicErrorMessage } from "@/server/public-error";
import { TaskTerminalLeaseBusyError } from "@/server/task-state/terminal-lease";
import { LockContentionBusyError } from "@/server/db/lock-contention-busy";
import { dbErrorLogText } from "@/server/db/error";
import { gateSessionAccess } from "@/server/auth/access-gate";
import type { JsonObject } from "@/lib/json-value";

export interface SessionUser {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  image: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface SessionPayload {
  session: {
    id: string;
    userId: string;
    expiresAt: Date;
    token: string;
    createdAt: Date;
    updatedAt: Date;
    ipAddress?: string | null;
    userAgent?: string | null;
    activeOrganizationId?: string | null;
  };
  user: SessionUser;
}

export interface TRPCContext {
  db: AppDb;
  session: SessionPayload | null;
  requestCallCount?: number;
  projectAccessBatch?: ReturnType<typeof createProjectAccessBatch>;
  requestHeaders?: Headers;
  taskIngress?: TaskIngress | null;
}

/**
 * One log line per failed procedure. A 4xx is the procedure refusing the
 * caller (not found, forbidden, conflict, bad input): one WARN line, no stack.
 * A 5xx is a server fault: one ERROR record with the cause. A failed statement
 * logs only its pg cause, since drizzle's wrapper carries bind values.
 */
export function logTrpcError(
  path: string | undefined,
  code: string,
  httpStatus: number,
  error: TRPCError,
): void {
  if (httpStatus >= 500) {
    const failure = error.cause ?? error;
    const dbText = dbErrorLogText(failure);
    if (dbText === undefined) console.error(`[tRPC] ${path ?? "?"} ${code}:`, failure);
    else console.error(`[tRPC] ${path ?? "?"} ${code}: ${dbText}`);
    return;
  }
  console.warn(`[tRPC] ${path ?? "?"} ${code}: ${error.message}`);
}

/**
 * Input path → first message for a BAD_REQUEST that refuses specific inputs:
 * a Zod input parse failure or an `InputFieldsError`. Forms render each message
 * under its input. Anything else carries null.
 */
function inputErrors(code: string, cause: Error | undefined): Record<string, string> | null {
  if (code !== "BAD_REQUEST") return null;
  if (cause instanceof InputFieldsError) return cause.fields;
  if (!(cause instanceof ZodError)) return null;
  const fields: Record<string, string> = {};
  for (const issue of cause.issues) {
    const path = issue.path.map(String).join(".");
    if (path && !(path in fields)) fields[path] = issue.message;
  }
  return fields;
}

class AccessRedirectError extends Error {
  constructor(readonly url: string) {
    super("Access denied");
  }
}

const t = initTRPC
  .context<TRPCContext>()
  .meta<JsonObject>()
  .create({
    transformer: superjson,
    errorFormatter({ shape, error }) {
      logTrpcError(shape.data.path, shape.data.code, shape.data.httpStatus, error);
      return {
        code: shape.code,
        message: publicErrorMessage(error),
        data: {
          code: shape.data.code,
          httpStatus: shape.data.httpStatus,
          path: shape.data.path,
          ...(shape.data.path === "project.checkBranchExists" &&
          error.cause instanceof SigningCredentialRefusal
            ? { signingVeto: true as const }
            : {}),
          ...(error.cause instanceof AccessRedirectError
            ? { accessRedirectUrl: error.cause.url }
            : {}),
          forgeAutomationFields:
            error.cause instanceof ForgeAutomationChoicesError ? error.cause.fields : null,
          inputErrors: inputErrors(shape.data.code, error.cause),
          ...(error.cause instanceof GitlabBotDiagnosticError
            ? { gitlabBotDiagnostic: error.cause.message }
            : {}),
          commandOutcome:
            error.cause instanceof CommandRefusedError
              ? ("refused" as const)
              : ("unknown" as const),
          commandRefusalCode:
            error.cause instanceof CommandRecoveringError ? error.cause.refusalCode : null,
          commandRetryable: error.cause instanceof CommandRecoveringError,
          commandRefusalSeverity:
            error.cause instanceof CommandWarningRefusedError ? ("warning" as const) : null,
        },
      };
    },
  });

export const router = t.router;

const tracing = t.middleware(async ({ path, type, ctx, next }) => {
  return withSpan(
    `trpc.${path}`,
    {
      "rpc.system": "trpc",
      "rpc.method": path,
      "rpc.type": type,
      ...(ctx.session?.user.id && { "user.id": ctx.session.user.id }),
      ...(ctx.session?.session.activeOrganizationId && {
        "org.id": ctx.session.session.activeOrganizationId,
      }),
    },
    async () =>
      type === "query" && ctx.projectAccessBatch
        ? queryBatch.run(ctx.projectAccessBatch, () => next())
        : next(),
  );
});

const baseProcedure = t.procedure.use(tracing).use(async ({ ctx, path, type, meta, next }) => {
  const decision = await gateSessionAccess(ctx.session, ctx.db, {
    kind: "rpc",
    path,
    type,
    ...(meta === undefined ? {} : { meta }),
  });
  if (decision.kind !== "allow") {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Access denied",
      ...(decision.kind === "redirect" ? { cause: new AccessRedirectError(decision.url) } : {}),
    });
  }
  const result = await next();
  if (
    !result.ok &&
    (result.error.cause instanceof AccountDeletionStartedError ||
      result.error.cause instanceof ProjectDeletionStartedError)
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message: result.error.cause.message,
      cause: result.error.cause,
    });
  }
  if (!result.ok && result.error.cause instanceof TaskTerminalLeaseBusyError) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "task is closing, retry",
      cause: result.error.cause,
    });
  }
  // Exhausted lock contention is retryable: a refusal to the caller, not a server fault.
  if (!result.ok && result.error.cause instanceof LockContentionBusyError) {
    throw new TRPCError({
      code: "CONFLICT",
      message: result.error.cause.message,
      cause: result.error.cause,
    });
  }
  if (!result.ok && result.error.cause && isRuntimeRequiredError(result.error.cause)) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: result.error.cause.message,
      cause: result.error.cause,
    });
  }
  // An authored McpToolError refusal escaping a procedure is a guard's answer to the
  // caller and maps to 412; `failure: true` wraps an unexpected error and stays a 500.
  if (
    !result.ok &&
    result.error.code === "INTERNAL_SERVER_ERROR" &&
    result.error.cause instanceof Error &&
    isMcpToolError(result.error.cause) &&
    !result.error.cause.failure
  ) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: result.error.cause.message,
      cause: result.error.cause,
    });
  }
  // A repository without a usable connection: the message is the problem copy
  // that names both ways out (Git token, App or bot).
  if (!result.ok && result.error.cause && isRepoNotReadyError(result.error.cause)) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: result.error.cause.message,
      cause: result.error.cause,
    });
  }
  return result;
});
export const publicProcedure = baseProcedure;

const enforceUser = t.middleware(({ ctx, next }) => {
  if (!ctx.session) {
    // No `CommandRefusedError` cause: a missing session is not a domain
    // refusal, so the formatter reports `commandOutcome: "unknown"`. The
    // browser command outbox keeps the row and resends it under the same
    // command id after sign-in, and the client's tRPC link sends the user to
    // `/login` (`lib/auth-redirect.ts`).
    throw new TRPCError({ code: "UNAUTHORIZED", message: "Authentication required" });
  }
  return next({
    ctx: {
      ...ctx,
      session: ctx.session,
    },
  });
});

export const protectedProcedure = baseProcedure.use(enforceUser);

/** Parsing rejects the request before a browser admission can run. */
export const browserCommandProcedure = protectedProcedure.use(async ({ next }) => {
  const result = await next();
  if (!result.ok && result.error.cause instanceof ZodError) {
    throw new TRPCError({
      code: result.error.code,
      message: result.error.message,
      cause: new CommandRefusedError(result.error.message, { cause: result.error.cause }),
    });
  }
  return result;
});

export function requireActiveOrganizationId(session: SessionPayload): string {
  const id = session.session.activeOrganizationId;
  if (!id) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "No active organization on session",
    });
  }
  return id;
}
