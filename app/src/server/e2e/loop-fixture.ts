import { e2eFixturesEnabled } from "@/lib/e2e-mode";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { projects, tasks } from "@/server/db/schema";
import type { PayloadSchema } from "@/server/db/json-types";
import type { Tx } from "@/server/task-state/tx";
import {
  registerAuthorityKind,
  registerIntegrationProvider,
  type AuthorityKindSpec,
} from "@/server/integrations/routing/registry";

const kind = "e2e_loop_fixture";
const configSchema = z.strictObject({ id: z.string().min(1) });
async function projectExists(tx: Tx, projectId: string, accountId?: string) {
  const [project] = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(eq(projects.id, projectId), accountId ? eq(projects.accountId, accountId) : undefined),
    )
    .limit(1);
  return Boolean(project);
}
const authority: AuthorityKindSpec = {
  kind,
  configSchema,
  async listConnections(tx, input) {
    return (await projectExists(tx, input.projectId, input.accountId))
      ? [
          {
            key: input.projectId,
            label: "Fixture connection",
            provider: kind,
            authorityConfig: { id: input.projectId },
          },
        ]
      : [];
  },
  fenceIdentity: ({ frozen }) => configSchema.parse(frozen).id,
  async admit(tx, input) {
    return (await projectExists(tx, input.occurrence.connectionKey, input.accountId))
      ? { frozen: { id: input.occurrence.connectionKey } }
      : { refused: "connection_inactive" };
  },
  async lockForDestination(tx, input) {
    const parsed = configSchema.safeParse(input.frozen);
    return parsed.success &&
      parsed.data.id === input.projectId &&
      (await projectExists(tx, input.projectId, input.accountId))
      ? { ok: true }
      : { refused: "connection_unbound" };
  },
  async checkDestinationAccess(tx, input) {
    const parsed = configSchema.safeParse(input.accessTarget.frozen);
    return input.accessTarget.kind === kind &&
      parsed.success &&
      parsed.data.id === input.projectId &&
      (await projectExists(tx, input.projectId))
      ? { ok: true }
      : { refused: "connection_unbound" };
  },
  async validateSubscriptionConfig(tx, input) {
    const parsed = configSchema.safeParse(input.config);
    return parsed.success &&
      parsed.data.id === input.projectId &&
      (await projectExists(tx, input.projectId, input.accountId))
      ? { ok: true, normalized: parsed.data, connectionKey: parsed.data.id }
      : { refused: "connection_unbound" };
  },
  redactConfig: (config) => configSchema.parse(config),
  async testMatchAuthority(tx, input) {
    const parsed = configSchema.safeParse(input.config);
    return parsed.success &&
      parsed.data.id === input.projectId &&
      (await projectExists(tx, input.projectId, input.accountId))
      ? { ok: true, accessTarget: { kind, frozen: parsed.data } }
      : { refused: "connection_unbound" };
  },
};
let registered = false;
/** Registration is exclusively available in the behavioral E2E environment. */
export function registerLoopFixtureTrigger(): void {
  if (!e2eFixturesEnabled()) throw new Error("E2E-only fixture trigger");
  if (registered) return;
  registerAuthorityKind(authority);
  const schema = {
    type: "object",
    properties: {
      taskId: { type: "string", description: "Task the fixture event targets" },
      message: { type: "string", description: "Fixture message text" },
      labels: { type: "array", items: { type: "string" }, description: "Fixture labels" },
      confidential: { type: "boolean", description: "Fixture is confidential" },
    },
  } as const satisfies PayloadSchema;
  const event = {
    label: "Fixture event",
    eventClass: "fresh" as const,
    authorityKind: kind,
    // The fixture's message text is its content, as a provider's text field.
    contentPaths: ["payload.message"],
    filterSchema: z.strictObject({
      subject: z.strictObject({ channel: z.string().optional() }).optional(),
    }),
    filterFields: [
      { key: "subject.channel", label: "Channel", kind: "text" as const, routingKey: true },
    ],
    catalogPayloadSchema: schema,
    payloadSchema: () => schema,
    followUpPayloadSchema: schema,
    ownerResolvers: [{ key: "payload_task", label: "Task from payload" }],
    keyPrecedence: [],
    async resolveFollowUpOwner(
      tx: Tx,
      inbox: import("@/server/integrations/routing/registry").InboxOccurrence,
      resolver?: string,
    ) {
      if (
        resolver !== "payload_task" ||
        !inbox.payload ||
        typeof inbox.payload !== "object" ||
        Array.isArray(inbox.payload) ||
        typeof inbox.payload.taskId !== "string"
      )
        return null;
      const [task] = await tx
        .select({ id: tasks.id })
        .from(tasks)
        .innerJoin(projects, eq(projects.id, tasks.projectId))
        .where(and(eq(tasks.id, inbox.payload.taskId), eq(projects.accountId, inbox.accountId)))
        .limit(1);
      return task ? { taskId: task.id } : null;
    },
  };
  registerIntegrationProvider({
    id: kind,
    label: "Fixture",
    source: "webhook",
    eventTypes: {
      request: { ...event, type: "request", label: "Request" },
      reply: { ...event, type: "reply", label: "Reply" },
      machine_reply: {
        ...event,
        type: "machine_reply",
        label: "Machine reply",
        machineAuthenticated: true,
      },
    },
  });
  registered = true;
}
