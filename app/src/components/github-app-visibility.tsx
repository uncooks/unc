"use client";

import { useState, useSyncExternalStore } from "react";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";

const STORAGE_KEY = "unc.github-app-creation-public";
const CHANGE_EVENT = "unc:github-app-visibility";

function subscribe(onChange: () => void) {
  window.addEventListener("storage", onChange);
  window.addEventListener(CHANGE_EVENT, onChange);
  return () => {
    window.removeEventListener("storage", onChange);
    window.removeEventListener(CHANGE_EVENT, onChange);
  };
}

function storedVisibility(): boolean {
  try {
    return sessionStorage.getItem(STORAGE_KEY) !== "false";
  } catch {
    return true;
  }
}

/** A tab-scoped creation preference survives the GitHub redirect. */
export function useGithubAppVisibility() {
  const stored = useSyncExternalStore(subscribe, storedVisibility, () => true);
  const [local, setLocal] = useState<boolean | null>(null);
  const setPublic = (value: boolean) => {
    setLocal(value);
    try {
      sessionStorage.setItem(STORAGE_KEY, String(value));
      window.dispatchEvent(new Event(CHANGE_EVENT));
    } catch {
      // The in-memory choice remains available when browser storage is disabled.
    }
  };
  return [local ?? stored, setPublic] as const;
}

export function githubAppVisibilityOptions(owner: string) {
  return [
    {
      value: false,
      label: `Only ${owner}`,
      hint: "Only this account can install the App and sign in with it.",
    },
    {
      value: true,
      label: "Any GitHub account",
      hint: "Needed for more than one organization. unc ignores installations no admin has bound.",
    },
  ] as const;
}

export function GithubAppVisibility({
  owner,
  isPublic,
  onChange,
}: {
  owner: string;
  isPublic: boolean;
  onChange: (value: boolean) => void;
}) {
  const options = githubAppVisibilityOptions(owner);
  return (
    <div className="flex min-w-0 flex-col gap-2 py-2">
      <span className="text-14">Who can install</span>
      <ToggleGroup
        aria-label="Who can install"
        className="max-w-full flex-wrap"
        value={[String(isPublic)]}
        onValueChange={(values) => {
          const value = values.at(-1);
          if (value === "true" || value === "false") onChange(value === "true");
        }}
        data-testid="github-app-visibility-choice"
      >
        {options.map((option) => (
          <ToggleGroupItem key={String(option.value)} value={String(option.value)}>
            {option.label}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      <p className="text-12 text-t3">{options.find((o) => o.value === isPublic)?.hint}</p>
    </div>
  );
}

export function GithubAppPrivateInstallHint({
  creation,
}: {
  creation: { public: boolean; ownerLogin: string } | null | undefined;
}) {
  if (!creation || creation.public) return null;
  return (
    <p className="mt-2 text-13 text-t3" data-testid="github-app-private-install-hint">
      This App was created as private, so GitHub only allows installing it on {creation.ownerLogin}{" "}
      unless it was made public on GitHub.
    </p>
  );
}
