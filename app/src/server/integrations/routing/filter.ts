import type { JsonObject, JsonValue } from "@/lib/json-value";
import type { RoutingRevision } from "./materialize";
import type { InboxOccurrence } from "./registry";
import { evaluateConditions } from "./template-language/conditions";
import { parsePath } from "./template-language/paths";
import { parsePlaceholders } from "./template-language/placeholders";

/** Provider-neutral JSON structural subset; arrays and scalars compare exactly. */
export function matchesFilter(filter: JsonValue, value: JsonValue): boolean {
  if (filter === null || typeof filter !== "object") return filter === value;
  if (Array.isArray(filter))
    return (
      Array.isArray(value) &&
      filter.length === value.length &&
      filter.every((item, i) => matchesFilter(item, value[i] ?? null))
    );
  if (Object.keys(filter).length === 0) return true;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.entries(filter).every(
    ([key, expected]) => Object.hasOwn(value, key) && matchesFilter(expected, value[key] ?? null),
  );
}

type CandidateRevision = Pick<RoutingRevision, "config">;

export function hasTaskConditions(revision: CandidateRevision): boolean {
  return revision.config.trigger.conditions.some(
    (condition) => parsePath(condition.path).root === "task",
  );
}

/** Called only after the follow-up destination has been resolved. */
export function evaluateTaskConditions(
  revision: CandidateRevision,
  inbox: Pick<InboxOccurrence, "envelope" | "payload">,
  task: JsonObject,
) {
  return evaluateConditions(
    revision.config.trigger.conditions.filter(
      (condition) => parsePath(condition.path).root === "task",
    ),
    { event: inbox.envelope, payload: inbox.payload, task },
  );
}

export function usesTaskTemplate(template: string): boolean {
  return parsePlaceholders(template).some(
    (part) => part.kind === "placeholder" && parsePath(part.path).root === "task",
  );
}

/** Task-independent trigger predicate, safe to run before resolving a destination. */
export function evaluateCandidateTrigger(
  revision: CandidateRevision,
  inbox: Pick<
    InboxOccurrence,
    "provider" | "connectionKey" | "eventType" | "eventSubtype" | "envelope" | "payload"
  > & { routingKeys: readonly { key: string }[] },
) {
  const trigger = revision.config.trigger;
  const evaluation = evaluateConditions(
    trigger.conditions.filter((condition) => parsePath(condition.path).root !== "task"),
    { event: inbox.envelope, payload: inbox.payload },
  );
  return {
    ...evaluation,
    matched:
      trigger.provider === inbox.provider &&
      trigger.connectionKey === inbox.connectionKey &&
      trigger.eventTypes.includes(inbox.eventType) &&
      (!trigger.subtype || trigger.subtype === inbox.eventSubtype) &&
      (!trigger.routingKey || inbox.routingKeys.some((key) => key.key === trigger.routingKey)) &&
      matchesFilter(trigger.filter, inbox.envelope) &&
      evaluation.matched,
  };
}
