import { z } from "zod";

/** A single option in a session feedback prompt. */
const wireFeedbackOptionSchema = z
  .object({
    key: z.string().min(1).max(8),
    label: z.string().min(1).max(256),
  })
  .strict();

/** A session feedback request detected on the agent's terminal. */
export const wireFeedbackRequestSchema = z
  .object({
    question: z.string().min(1).max(1024),
    options: z.array(wireFeedbackOptionSchema).min(1).max(10),
  })
  .strict();

export type WireFeedbackRequest = z.infer<typeof wireFeedbackRequestSchema>;

/** Key of the step's own Dismiss option, or null when the step offers none. */
export function feedbackDismissKey(request: WireFeedbackRequest): string | null {
  return request.options.find((o) => o.label.trim().toLowerCase() === "dismiss")?.key ?? null;
}
