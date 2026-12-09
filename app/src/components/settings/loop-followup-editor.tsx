"use client";

import { SettingsRow, SettingsSection } from "@/components/ui/settings";
import { TASK_SNAPSHOT_SCHEMA } from "@/server/integrations/routing/template-language/schema";
import { Switch } from "@/components/ui/switch";
import type { CatalogType, LoopEditorState } from "./loop-editor-model";
import { commonOwnerResolvers } from "./loop-editor-model";
import {
  LoopAfterClose,
  LoopField,
  LoopSelect,
  LoopTextField,
  type SetLoopState,
} from "./loop-editor-controls";

export function LoopFollowupEditor({
  state,
  setState,
  types,
  disabled,
}: {
  state: LoopEditorState;
  setState: SetLoopState;
  types: CatalogType[];
  disabled: boolean;
}) {
  const resolvers = commonOwnerResolvers(types);
  return (
    <SettingsSection title="Follow-up">
      <SettingsRow
        label="Owning task"
        description={
          resolvers.length === 0
            ? "The selected events have no common owning-task resolver."
            : "How the task this event belongs to is found."
        }
      >
        {resolvers.length === 1 ? (
          <span className="text-14 text-[var(--t1)]" data-testid="loop-owner-resolver">
            {resolvers[0]?.label}
          </span>
        ) : resolvers.length > 1 ? (
          <LoopSelect
            align="end"
            ariaLabel="Owning task resolved by"
            testId="loop-owner-resolver"
            placeholder="Choose resolver"
            value={state.ownerResolver}
            disabled={disabled}
            options={resolvers.map((r) => ({ value: r.key, label: r.label }))}
            onChange={(value) => {
              setState((s) => ({ ...s, ownerResolver: value }));
            }}
          />
        ) : null}
      </SettingsRow>
      <SettingsRow
        label="Attach as task channel"
        description="On first match the event’s object joins the task’s channels, so the agent can post to it."
      >
        <Switch
          checked={state.attachAsChannel}
          disabled={disabled}
          aria-label="Attach as task channel"
          data-testid="loop-attach-channel"
          onCheckedChange={(checked) => {
            setState((s) => ({ ...s, attachAsChannel: checked }));
          }}
        />
      </SettingsRow>
      <LoopAfterClose state={state} setState={setState} disabled={disabled} />
      {types.map((type) => (
        <LoopField
          key={type.type}
          label="Message"
          description="Sent to the owning task for each matching event. Type { to insert event, payload, or destination task fields; unavailable fields render empty."
        >
          <LoopTextField
            disabled={disabled}
            value={state.messages[type.type] ?? ""}
            onChange={(value) => {
              setState((s) => ({ ...s, messages: { ...s.messages, [type.type]: value } }));
            }}
            taskSchema={TASK_SNAPSHOT_SCHEMA}
            schema={type.followUpPayloadSchema ?? type.catalogPayloadSchema ?? { type: "object" }}
            placeholder="Message"
            testId={`loop-followup-message-${type.type}`}
          />
        </LoopField>
      ))}
      <LoopField
        label="Replies in task channels"
        description="Any reply arriving through a channel this loop attached. Clear it to keep replies as context only."
      >
        <LoopTextField
          disabled={disabled}
          value={state.channelReplies}
          onChange={(value) => {
            setState((s) => ({ ...s, channelReplies: value }));
          }}
          taskSchema={TASK_SNAPSHOT_SCHEMA}
          schema={{ type: "object" }}
          placeholder="Replies in task channels"
          testId="loop-channel-replies"
        />
        {!state.channelReplies.trim() && (
          <p className="text-xs text-t3" data-testid="loop-context-only">
            Replies are kept as context only — nothing is delivered
          </p>
        )}
      </LoopField>
    </SettingsSection>
  );
}
