import type { SlackWorkObjectAction, SlackWorkObjectEntity } from "./client";
import type { ResultCardView } from "./result-card-types";
import { slackCapabilityActionId, slackCapabilityValue } from "./press-normalize";

export interface ResultCardActionContext {
  view: ResultCardView;
  taskId: string;
  generation: number;
  expiresAt: Date;
}
export interface ResultCardActionContribution {
  primary?: SlackWorkObjectAction[];
  overflow?: SlackWorkObjectAction[];
}
type Contributor = (context: ResultCardActionContext) => ResultCardActionContribution;
const contributors = new Map<string, Contributor>();

/** Provider extensions contribute buttons without coupling transport to their domain. */
export function registerResultCardActions(id: string, contributor: Contributor): void {
  contributors.set(id, contributor);
}

export function resultCardCapabilityAction(
  context: ResultCardActionContext,
  kind: string,
  text: string,
  primary = false,
): SlackWorkObjectAction {
  return {
    text,
    action_id: slackCapabilityActionId(kind),
    value: slackCapabilityValue({
      kind,
      targetId: context.view.cardId,
      taskId: context.taskId,
      generation: context.generation,
      exp: Math.floor(context.expiresAt.getTime() / 1000),
    }),
    ...(primary ? { style: "primary" as const } : {}),
  };
}

export function resultCardActions(
  context: ResultCardActionContext,
): NonNullable<SlackWorkObjectEntity["entity_payload"]["actions"]> | null {
  const primary: SlackWorkObjectAction[] = [];
  const overflow: SlackWorkObjectAction[] = [];
  if (
    [
      "approved_awaiting_goal",
      "submitted",
      "validating",
      "validation_unavailable",
      "validation_cancelled",
      "validation_failed",
      "ready_for_review",
    ].includes(context.view.status)
  ) {
    primary.push(
      resultCardCapabilityAction(context, "result.request_changes_open", "Request changes"),
    );
    if (context.view.canMemberApprove) {
      if (context.view.status !== "approved_awaiting_goal")
        primary.push(resultCardCapabilityAction(context, "result.approve", "Approve", true));
    } else if (context.view.status === "ready_for_review" && context.view.memberAcceptAvailable) {
      // Publish is the documents' accept; Accept alone leaves them unpublished.
      const libraryOnly = context.view.memberPublishAvailable;
      const accept = resultCardCapabilityAction(
        context,
        "result.accept",
        libraryOnly ? "Accept (library only)" : "Accept",
        !libraryOnly,
      );
      if (libraryOnly) overflow.push(accept);
      else primary.push(accept);
    }
  }
  for (const contributor of contributors.values()) {
    const contribution = contributor(context);
    primary.push(...(contribution.primary ?? []));
    overflow.push(...(contribution.overflow ?? []));
  }
  overflow.unshift(...primary.splice(2));
  return primary.length || overflow.length
    ? {
        ...(primary.length ? { primary_actions: primary } : {}),
        ...(overflow.length ? { overflow_actions: overflow.slice(0, 5) } : {}),
      }
    : null;
}
