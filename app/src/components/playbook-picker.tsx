"use client";
import { useRequestErrorMessage } from "@/hooks/use-request-error-message";
import { trpc } from "@/components/providers";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { SettingsLoading } from "@/components/ui/settings";

interface PickerPlaybook {
  id: string;
  name: string;
  summary: string;
  requires: string[];
  roles: { name: string }[];
}

/** `ids` plus everything they require, transitively. */
function withRequirements(ids: readonly string[], byId: ReadonlyMap<string, PickerPlaybook>) {
  const out = new Set<string>();
  const visit = (id: string) => {
    if (out.has(id)) return;
    out.add(id);
    for (const required of byId.get(id)?.requires ?? []) visit(required);
  };
  ids.forEach(visit);
  return out;
}

/** `ids` minus `removed` and everything that requires it, transitively. */
function withoutDependents(
  ids: readonly string[],
  removed: string,
  byId: ReadonlyMap<string, PickerPlaybook>,
) {
  const out = new Set(ids);
  const drop = (id: string) => {
    if (!out.delete(id)) return;
    for (const other of out) if (byId.get(other)?.requires.includes(id)) drop(other);
  };
  drop(removed);
  return out;
}

/**
 * Workflows a new project starts with. Checking a playbook also checks the
 * playbooks it requires; unchecking one also unchecks the playbooks that need
 * it.
 */
export function PlaybookPicker({
  hasRepository,
  value,
  onChange,
  disabled,
}: {
  hasRepository: boolean;
  value: readonly string[];
  onChange: (next: string[]) => void;
  disabled: boolean;
}) {
  const requestErrorMessage = useRequestErrorMessage();
  const query = trpc.playbook.list.useQuery({ hasRepository });
  const playbooks = query.data ?? [];
  const header = (
    <div className="flex items-start justify-between gap-3 pt-3">
      <div className="shead-sub min-w-0">Add example workflows</div>
      {playbooks.length > 0 ? (
        <div className="flex shrink-0 items-center gap-3">
          <Button
            variant="link"
            size="xs"
            className="h-auto px-0"
            disabled={disabled || value.length === playbooks.length}
            data-testid="new-project-playbooks-all"
            onClick={() => {
              onChange(playbooks.map((playbook) => playbook.id));
            }}
          >
            Select all
          </Button>
          <Button
            variant="link"
            size="xs"
            className="h-auto px-0"
            disabled={disabled || value.length === 0}
            data-testid="new-project-playbooks-clear"
            onClick={() => {
              onChange([]);
            }}
          >
            Clear
          </Button>
        </div>
      ) : null}
    </div>
  );
  if (query.isLoading)
    return (
      <>
        {header}
        <SettingsLoading />
      </>
    );
  if (query.error) {
    const message = requestErrorMessage(query.error);
    return (
      <>
        {header}
        {message ? (
          <div role="alert" className="py-3 text-13 text-destructive">
            {message}
          </div>
        ) : null}
      </>
    );
  }
  const byId = new Map(playbooks.map((playbook) => [playbook.id, playbook]));
  const selected = new Set(value);
  const neededBy = (id: string) =>
    playbooks.filter((p) => selected.has(p.id) && p.requires.includes(id)).map((p) => p.name);
  return (
    <>
      {header}
      <fieldset
        className="my-3 min-w-0 rounded-8 border border-line"
        data-testid="new-project-playbooks"
      >
        <legend className="sr-only">Workflows</legend>
        {playbooks.map((playbook, i) => {
          const checked = selected.has(playbook.id);
          const needers = neededBy(playbook.id);
          return (
            <label
              key={playbook.id}
              className={`flex min-w-0 cursor-pointer items-start gap-2 px-3 py-2 text-13 ${i > 0 ? "border-t border-line" : ""}`}
            >
              <Checkbox
                className="mt-0.5"
                checked={checked}
                disabled={disabled}
                data-testid={`new-project-playbook-${playbook.id}`}
                onCheckedChange={(next) => {
                  onChange([
                    ...(next
                      ? withRequirements([...value, playbook.id], byId)
                      : withoutDependents(value, playbook.id, byId)),
                  ]);
                }}
              />
              <span className="min-w-0 flex-1">
                <span className="block text-t1">
                  {playbook.name}
                  {needers.length > 0 ? (
                    <span className="ml-2 text-12 text-t3">needed by {needers.join(", ")}</span>
                  ) : null}
                </span>
                <span className="block text-t3">{playbook.summary}</span>
                <span className="mt-1 block text-12 text-t3">
                  Roles: {playbook.roles.map((role) => role.name).join(", ")}
                </span>
              </span>
            </label>
          );
        })}
      </fieldset>
    </>
  );
}
