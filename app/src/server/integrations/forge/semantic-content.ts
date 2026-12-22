import { createHash } from "node:crypto";
import { jsonValueSchema, type JsonValue } from "@/lib/json-value";
import { repositoryCoordinates } from "@/server/git/repo-url";
import { canonicalJson } from "@/server/task-state/effective-launch";
import { forgePayloadSchema } from "./contracts";

interface SemanticOccurrence {
  payload: JsonValue;
  actor: { providerUserId: string; machine?: boolean };
  eventType: string;
}

export function forgeSemanticContentHash({ payload, actor, eventType }: SemanticOccurrence) {
  const parsed = forgePayloadSchema.safeParse(payload);
  if (!parsed.success) return undefined;
  const { repository, ...content } = parsed.data;
  // Project lookup changes command interpretation, not the provider's raw prose.
  const fields = Object.fromEntries(
    Object.entries(content).filter(([key, value]) => key !== "command" && value !== undefined),
  );
  return createHash("sha256")
    .update(
      JSON.stringify(
        canonicalJson(
          jsonValueSchema.parse({
            ...fields,
            repository: [repositoryCoordinates(repository.url).origin, repository.id],
            actorId: actor.providerUserId,
            machine: actor.machine === true,
            eventType,
          }),
        ),
      ),
    )
    .digest("hex");
}
