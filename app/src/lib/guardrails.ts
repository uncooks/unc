import { z } from "zod";
import type { JsonValue } from "@/lib/json-value";
import type { PollGuardrailSettings } from "@/server/db/json-types";

/** Mutually exclusive prompt/policy audiences, in stable UI and bit order. */
export const AGENT_AUDIENCES = [
  "manager",
  "coordinator",
  "worker",
  "validator",
  "goalie",
  "collab",
] as const;
export type AgentAudience = (typeof AGENT_AUDIENCES)[number];

export const AGENT_AUDIENCE_BITS = {
  manager: 1 << 0,
  coordinator: 1 << 1,
  worker: 1 << 2,
  validator: 1 << 3,
  goalie: 1 << 4,
  collab: 1 << 5,
} as const satisfies Record<AgentAudience, number>;

export const AGENT_AUDIENCE_ALL = 63;

export function isAgentAudienceMask(value: number, options?: { allowEmpty?: boolean }): boolean {
  return (
    Number.isInteger(value) &&
    value >= 0 &&
    value <= AGENT_AUDIENCE_ALL &&
    (options?.allowEmpty === true || value !== 0)
  );
}

export function audienceMaskFromNames(audiences: readonly AgentAudience[]): number {
  return audiences.reduce((mask, audience) => mask | AGENT_AUDIENCE_BITS[audience], 0);
}

export function audienceNamesFromMask(mask: number): AgentAudience[] {
  if (!isAgentAudienceMask(mask, { allowEmpty: true })) {
    throw new Error("Invalid agent audience mask");
  }
  return AGENT_AUDIENCES.filter((audience) => (mask & AGENT_AUDIENCE_BITS[audience]) !== 0);
}

export function audienceMaskIncludes(mask: number, audience: AgentAudience): boolean {
  return (
    isAgentAudienceMask(mask, { allowEmpty: true }) && (mask & AGENT_AUDIENCE_BITS[audience]) !== 0
  );
}

export const pollGuardrailModeSchema = z.enum(["off", "nudge", "nudge_then_interrupt"]);

export const POLL_GUARDRAIL_LIMITS = {
  windowMs: { min: 10_000, max: 300_000 },
  nudgeThreshold: { min: 3, max: 20 },
  interruptThreshold: { min: 4, max: 30 },
  interruptDelayMs: { min: 100, max: 5_000 },
} as const;

export const pollGuardrailSettingsSchema = z
  .object({
    version: z.literal(1),
    revision: z.number().int().min(0).max(2_147_483_647),
    mode: pollGuardrailModeSchema,
    audienceMask: z.number().int().min(0).max(AGENT_AUDIENCE_ALL),
    windowMs: z
      .number()
      .int()
      .min(POLL_GUARDRAIL_LIMITS.windowMs.min)
      .max(POLL_GUARDRAIL_LIMITS.windowMs.max),
    nudgeThreshold: z
      .number()
      .int()
      .min(POLL_GUARDRAIL_LIMITS.nudgeThreshold.min)
      .max(POLL_GUARDRAIL_LIMITS.nudgeThreshold.max),
    interruptThreshold: z
      .number()
      .int()
      .min(POLL_GUARDRAIL_LIMITS.interruptThreshold.min)
      .max(POLL_GUARDRAIL_LIMITS.interruptThreshold.max),
    interruptDelayMs: z
      .number()
      .int()
      .min(POLL_GUARDRAIL_LIMITS.interruptDelayMs.min)
      .max(POLL_GUARDRAIL_LIMITS.interruptDelayMs.max),
  })
  .strict()
  .superRefine((settings, ctx) => {
    if (settings.mode !== "off" && settings.audienceMask === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["audienceMask"],
        message: "At least one audience is required unless polling guardrails are off",
      });
    }
    if (settings.interruptThreshold < settings.nudgeThreshold + 1) {
      ctx.addIssue({
        code: "custom",
        path: ["interruptThreshold"],
        message: "Interrupt threshold must be at least one greater than nudge threshold",
      });
    }
    if (settings.interruptDelayMs >= settings.windowMs) {
      ctx.addIssue({
        code: "custom",
        path: ["interruptDelayMs"],
        message: "Interrupt delay must be shorter than the polling window",
      });
    }
  });

export const DEFAULT_POLL_GUARDRAIL_SETTINGS = Object.freeze({
  version: 1,
  revision: 0,
  mode: "nudge_then_interrupt",
  audienceMask: AGENT_AUDIENCE_ALL,
  windowMs: 60_000,
  nudgeThreshold: 6,
  interruptThreshold: 8,
  interruptDelayMs: 500,
} satisfies PollGuardrailSettings);

export function parsePollGuardrailSettings(
  value: JsonValue | PollGuardrailSettings,
): PollGuardrailSettings {
  return pollGuardrailSettingsSchema.parse(value);
}
