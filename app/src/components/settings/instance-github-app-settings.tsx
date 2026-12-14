"use client";
import { PendingIcon } from "@/components/ui/pending-icon";
import { Plus, Trash2 } from "lucide-react";
import { useStartGithubAppManifest } from "@/components/github-app-manifest";

import {
  githubAppVisibilityOptions,
  useGithubAppVisibility,
} from "@/components/github-app-visibility";
import { useState } from "react";
import { toast } from "sonner";
import { trpc } from "@/components/providers";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { buttonVariants } from "@/components/ui/button-variants";
import { Input } from "@/components/ui/input";
import { SettingsLoading, SettingsRow, SettingsSection } from "@/components/ui/settings";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";

const PERMISSION_LABELS: Record<string, string> = {
  contents: "Contents",
  pull_requests: "Pull requests",
  issues: "Issues",
  metadata: "Metadata",
  checks: "Checks",
  actions: "Actions",
  workflows: "Workflows",
  members: "Members",
  emails: "Email addresses",
  email_addresses: "Email addresses",
};

function permissionLabel(key: string): string {
  return PERMISSION_LABELS[key] ?? key.replace(/_/g, " ");
}

const INSTANCE_SCOPE =
  "One app per unc instance. Organizations install it on their GitHub owners from Integrations.";

function NotConfigured() {
  const [ownerType, setOwnerType] = useState<"user" | "organization">("organization");
  const [login, setLogin] = useState("");
  const start = useStartGithubAppManifest();
  const [isPublic, setPublic] = useGithubAppVisibility();
  const orgMissing = ownerType === "organization" && login.trim() === "";
  const visibilityOptions = githubAppVisibilityOptions(
    ownerType === "organization" ? login.trim() || "this organization" : "my GitHub account",
  );
  return (
    <SettingsSection
      title="GitHub App"
      description={INSTANCE_SCOPE}
      data-testid="github-app-not-configured"
    >
      <SettingsRow label="Owner">
        <ToggleGroup
          aria-label="Owner"
          className="max-w-full flex-wrap sm:shrink-0 sm:flex-nowrap"
          value={[ownerType]}
          onValueChange={(values) => {
            const value = values.at(-1);
            if (value === "user" || value === "organization") setOwnerType(value);
          }}
          data-testid="github-app-owner"
        >
          <ToggleGroupItem value="user">My GitHub account</ToggleGroupItem>
          <ToggleGroupItem value="organization">Organization</ToggleGroupItem>
        </ToggleGroup>
      </SettingsRow>
      {ownerType === "organization" ? (
        <SettingsRow
          label="Organization"
          htmlFor="github-app-org"
          description="GitHub creates the App in that organization's settings. Org owners only."
        >
          <Input
            id="github-app-org"
            className="w-full sm:w-[220px]"
            value={login}
            placeholder="acme-inc"
            autoComplete="off"
            onChange={(event) => {
              setLogin(event.target.value);
            }}
            data-testid="github-app-org"
          />
        </SettingsRow>
      ) : null}
      <SettingsRow
        label="Who can install"
        description="An installation does nothing until an organization admin connects it in Integrations."
        className="max-sm:flex-col max-sm:items-stretch max-sm:gap-1.5"
      >
        {/* One line beside the label: the description wraps instead. A phone
            stacks the row and lets the items wrap. */}
        <ToggleGroup
          aria-label="Who can install"
          className="max-w-full flex-wrap sm:shrink-0 sm:flex-nowrap"
          value={[String(isPublic)]}
          onValueChange={(values) => {
            const value = values.at(-1);
            if (value === "true" || value === "false") setPublic(value === "true");
          }}
          data-testid="github-app-visibility-choice"
        >
          {visibilityOptions.map((option) => (
            <ToggleGroupItem key={String(option.value)} value={String(option.value)}>
              {option.label}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </SettingsRow>
      <div className="mt-3 flex justify-end">
        <Button
          disabled={orgMissing || start.isPending}
          onClick={() => {
            start.mutate(
              ownerType === "organization"
                ? { type: "organization", login: login.trim(), public: isPublic }
                : { type: "user", public: isPublic },
              { onError: (error) => toast.error(error.message) },
            );
          }}
          data-testid="github-app-create"
        >
          <PendingIcon pending={start.isPending} icon={Plus} />
          Create GitHub App
        </Button>
      </div>
    </SettingsSection>
  );
}

function RemoveButton() {
  const [open, setOpen] = useState(false);
  const utils = trpc.useUtils();
  const remove = trpc.instanceAdmin.githubApp.remove.useMutation({
    onSuccess: async () => {
      setOpen(false);
      await utils.instanceAdmin.githubApp.get.invalidate();
    },
    onError: (error) => {
      toast.error(error.message);
    },
  });
  return (
    <>
      <Button
        variant="destructive"
        onClick={() => {
          setOpen(true);
        }}
        data-testid="github-app-remove"
      >
        Remove
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove the GitHub App from unc?</AlertDialogTitle>
            <AlertDialogDescription>
              unc forgets the App&apos;s credentials. The App itself stays on GitHub; delete it
              there by hand from the owner&apos;s Developer settings.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={remove.isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={remove.isPending}
              onClick={() => {
                remove.mutate();
              }}
              data-testid="github-app-remove-confirm"
            >
              <PendingIcon pending={remove.isPending} icon={Trash2} />
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

function ValueRow({
  label,
  value,
  testId,
  mono = false,
}: {
  label: string;
  value: string;
  testId: string;
  mono?: boolean;
}) {
  return (
    <SettingsRow label={label}>
      <span
        className={`min-w-0 text-13 text-[var(--t2)] ${mono ? "font-mono break-all" : "truncate"}`}
        data-testid={testId}
      >
        {value}
      </span>
    </SettingsRow>
  );
}

export function InstanceGithubAppSettings() {
  const { data, isLoading, error } = trpc.instanceAdmin.githubApp.get.useQuery();
  return (
    <div className="flex flex-col gap-6" data-testid="instance-github-app-settings">
      {isLoading ? <SettingsLoading /> : null}
      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error.message}</AlertDescription>
        </Alert>
      ) : null}
      {data && !data.configured ? <NotConfigured /> : null}
      {data?.configured ? (
        <SettingsSection
          title={
            <span className="flex items-center gap-2">
              {data.name}
              {data.source === "env" ? (
                <span
                  className="rounded-full bg-[var(--tone-attention-soft)] px-2 py-0.5 text-12 font-medium text-[var(--tone-attention)]"
                  data-testid="github-app-env-override"
                >
                  Env override active
                </span>
              ) : null}
            </span>
          }
          description={INSTANCE_SCOPE}
          data-testid="github-app-configured"
        >
          {data.metadataError ? (
            <Alert variant="destructive" className="mb-2">
              <AlertDescription>{data.metadataError}</AlertDescription>
            </Alert>
          ) : null}
          <ValueRow label="App slug" value={data.slug} testId="github-app-slug" />
          <ValueRow label="App ID" value={String(data.appId)} testId="github-app-id" />
          <ValueRow
            label="Owner"
            value={data.ownerLogin ?? "Unknown"}
            testId="github-app-owner-login"
          />
          {data.source === "db" ? (
            <SettingsRow
              label="Visibility"
              description="Visibility can be changed in the App's settings on GitHub."
            >
              <span className="text-13 text-t2" data-testid="github-app-visibility">
                {data.createdPublic === true
                  ? "Created as public"
                  : "Created as private (owner only)"}
              </span>
            </SettingsRow>
          ) : null}
          <ValueRow
            label="Webhook URL"
            value={data.webhookUrl}
            testId="github-app-webhook-url"
            mono
          />
          {Object.keys(data.permissions).length > 0 ? (
            <div className="mt-4 flex flex-col gap-2">
              <span className="sect">Permissions</span>
              <div className="flex flex-wrap gap-1.5" data-testid="github-app-permissions">
                {Object.entries(data.permissions).map(([key, level]) => (
                  <span
                    key={key}
                    className="rounded-[var(--radius-6)] bg-[var(--bubble)] px-2 py-0.5 text-12 text-[var(--t2)]"
                  >
                    {permissionLabel(key)} · {level}
                  </span>
                ))}
              </div>
            </div>
          ) : null}
          <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
            <span className="text-13 text-[var(--t3)]">
              {data.source === "env"
                ? "Values come from environment variables."
                : "Created through the manifest flow."}
            </span>
            <div className="flex shrink-0 items-center gap-2">
              {data.source === "db" ? <RemoveButton /> : null}
              <a
                href={data.htmlUrl}
                target="_blank"
                rel="noreferrer"
                className={buttonVariants({ variant: "outline" })}
                data-testid="github-app-open"
              >
                Open on GitHub
              </a>
            </div>
          </div>
          <p className="mt-3 text-13 text-[var(--t3)]">
            Installing from GitHub works too. Finish by connecting the installation in Org settings
            &gt; Integrations.
          </p>
        </SettingsSection>
      ) : null}
    </div>
  );
}
