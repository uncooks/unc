import type { SlackWorkObjectEntity } from "./client";
import { fitWorkObjectEntity, truncate, WORK_OBJECT_ENTITY_MAX_BYTES } from "./block-text";
export const HANDOFF_EXTERNAL_REF_TYPE = "dev_task";
export interface RenderedSlackHandoffCard {
  text: string;
  entity: SlackWorkObjectEntity | null;
}
export function renderSlackHandoffCard(input: {
  targetTaskId: string;
  number: number;
  title: string;
  url: string | null;
  status: "queued" | "starting" | "started" | "backlog" | "completed" | "cancelled" | "failed";
  runtimeName?: string | null;
  summary?: string;
  acceptor?: string;
}): RenderedSlackHandoffCard {
  const status = {
    queued: ["Queued", "gray"],
    starting: ["Starting", "gray"],
    started: ["Started", "blue"],
    backlog: ["Backlog", "yellow"],
    completed: ["Completed", "green"],
    cancelled: ["Cancelled", "gray"],
    failed: ["Failed", "red"],
  } as const;
  const [baseLabel, color] = status[input.status];
  const label =
    (input.status === "started" || input.status === "starting") && input.runtimeName
      ? `${baseLabel} on ${input.runtimeName.replace(/[\u0000-\u001f\u007f]/g, " ")}`
      : baseLabel;
  const title = truncate(input.title.replace(/[\u0000-\u001f\u007f]/g, " "), 200);
  const text = `#${String(input.number)} ${title} — ${label}${input.acceptor ? `, accepted by ${input.acceptor}` : ""}`;
  return {
    text: input.url ? text : `${text}${input.summary ? `\n${input.summary}` : ""}`,
    entity: input.url
      ? fitWorkObjectEntity(
          {
            entity_type: "slack#/entities/task",
            url: input.url,
            external_ref: { id: input.targetTaskId, type: HANDOFF_EXTERNAL_REF_TYPE },
            entity_payload: {
              attributes: { title: { text: `#${String(input.number)} ${title}` } },
              fields: {
                status: { value: label, tag_color: color },
                ...(input.summary
                  ? {
                      description: {
                        value: truncate(input.summary, 3000),
                        format: "markdown" as const,
                      },
                    }
                  : {}),
              },
            },
          },
          WORK_OBJECT_ENTITY_MAX_BYTES,
        )
      : null,
  };
}
