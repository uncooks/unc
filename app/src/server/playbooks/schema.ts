import { z } from "zod";
import { nameFieldSchema } from "@/lib/name-regex";
import { slugFieldSchema } from "@/lib/slug-regex";
import { PLAYBOOK_ROLE_TIERS } from "@/server/playbooks/models";
import { MANAGER_ROLE_NAME } from "@/server/engine/manager";

/**
 * A playbook: one workflow and the roles it uses, installable into a project
 * at creation or later. Version 1 of the format; the JSON Schema generated from
 * it is served at `/api/schemas/playbook/v1`.
 */
export const PLAYBOOK_SCHEMA_VERSION = 1;
export const PLAYBOOK_JSON_SCHEMA_URL = "https://unc.sh/api/schemas/playbook/v1";

const playbookRoleSchema = z.strictObject({
  name: nameFieldSchema(256),
  description: z.string().min(1).max(80),
  systemPrompt: z.string().min(1).max(65535),
  /** Resolved to an adapter and model the account's runtimes advertise when the role is created. */
  tier: z.enum(PLAYBOOK_ROLE_TIERS).default("fast"),
  isValidator: z.boolean().default(false),
  avatarVariant: z.number().int().min(0).default(0),
});

const playbookWorkflowSchema = z.strictObject({
  name: nameFieldSchema(256),
  description: z.string().max(2000).default(""),
  /** Name of a playbook role. */
  coordinator: nameFieldSchema(256),
  /** Names of playbook roles; the coordinator is not one of them. */
  participants: z.array(nameFieldSchema(256)).default([]),
  /** Name of a validator participant. Absent: the sole validator participant, if any. */
  defaultValidator: nameFieldSchema(256).optional(),
  isGoalWorkflow: z.boolean().default(false),
  isCollabWorkflow: z.boolean().default(false),
  isManagerWorkflow: z.literal(false).optional(),
});

export const playbookSchema = z
  .strictObject({
    $schema: z.string().optional(),
    schemaVersion: z.literal(PLAYBOOK_SCHEMA_VERSION),
    id: slugFieldSchema(64),
    name: z.string().min(1).max(80),
    summary: z.string().min(1).max(160),
    description: z.string().max(2000).default(""),
    /** Whether a project needs a repository to install this playbook. */
    requiresRepository: z.boolean(),
    /** Playbooks installed before this one, e.g. the workflows a goal delegates to. */
    requires: z.array(slugFieldSchema(64)).max(20).default([]),
    roles: z.array(playbookRoleSchema).min(1).max(50),
    workflow: playbookWorkflowSchema,
  })
  .superRefine((playbook, ctx) => {
    const issue = (path: (string | number)[], message: string) => {
      ctx.addIssue({ code: "custom", path, message });
    };

    const roleNames = new Set<string>();
    playbook.roles.forEach((role, i) => {
      if (roleNames.has(role.name)) issue(["roles", i, "name"], `duplicate name "${role.name}"`);
      roleNames.add(role.name);
      if (role.name === MANAGER_ROLE_NAME)
        issue(["roles", i, "name"], `"${MANAGER_ROLE_NAME}" is reserved for the project manager`);
    });

    const requires = new Set<string>();
    playbook.requires.forEach((id, i) => {
      if (id === playbook.id) issue(["requires", i], "a playbook cannot require itself");
      if (requires.has(id)) issue(["requires", i], `duplicate requirement "${id}"`);
      requires.add(id);
    });

    const wf = playbook.workflow;
    const at = (...rest: (string | number)[]) => ["workflow", ...rest];
    const roleByName = new Map(playbook.roles.map((r) => [r.name, r]));
    const coordinator = roleByName.get(wf.coordinator);
    if (!coordinator) issue(at("coordinator"), `unknown role "${wf.coordinator}"`);
    else if (coordinator.isValidator)
      issue(at("coordinator"), "the coordinator role cannot be a validator role");
    const participants = new Set<string>();
    wf.participants.forEach((name, j) => {
      if (!roleByName.has(name)) issue(at("participants", j), `unknown role "${name}"`);
      if (name === wf.coordinator)
        issue(at("participants", j), "the coordinator role cannot also be a participant role");
      if (participants.has(name)) issue(at("participants", j), `duplicate participant "${name}"`);
      participants.add(name);
    });
    if (wf.defaultValidator !== undefined) {
      if (!participants.has(wf.defaultValidator))
        issue(at("defaultValidator"), "the default validator must be a participant");
      else if (!roleByName.get(wf.defaultValidator)?.isValidator)
        issue(at("defaultValidator"), "the default validator must be a validator role");
    } else if ([...participants].filter((n) => roleByName.get(n)?.isValidator).length > 1) {
      issue(at("defaultValidator"), "name the default validator among several validator roles");
    }
    if (wf.isGoalWorkflow && wf.isCollabWorkflow)
      issue(at("isCollabWorkflow"), "a workflow cannot be both a goal and a collab workflow");
  });

export type Playbook = z.output<typeof playbookSchema>;

/** JSON Schema of the file format: what authors write, defaults optional. */
export const playbookJsonSchema = z.toJSONSchema(playbookSchema, { io: "input" });
