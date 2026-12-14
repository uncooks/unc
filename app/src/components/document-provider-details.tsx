import type { DocumentAccessDetails, DocumentProviderDetails } from "@/lib/document-provider";
import {
  formatDocumentRetentionReasons,
  type DocumentRetentionDetails,
} from "@/lib/document-retention";

function providerKindLabel(provider: DocumentProviderDetails["provider"]): string {
  return provider === "slack" ? "Slack" : "MCP";
}

function availabilityLabel(availability: DocumentProviderDetails["availability"]): string {
  if (availability === null) return "Not observed";
  if (availability === "available") return "Available";
  if (availability === "unavailable") return "Unavailable";
  return "Removed";
}

function ProviderFact({
  label,
  children,
  testId,
  mono = false,
}: {
  label: string;
  children: React.ReactNode;
  testId?: string;
  mono?: boolean;
}) {
  return (
    <div className="min-w-0">
      <dt className="text-[11px] font-medium text-t3">{label}</dt>
      <dd
        className={`mt-0.5 break-words text-xs text-t2${mono ? " font-mono" : ""}`}
        data-testid={testId}
      >
        {children}
      </dd>
    </div>
  );
}

export function DocumentProviderDetailsView({
  provider,
  access,
  retention,
  testId = "document-provider-details",
  layout = "grid",
}: {
  provider: DocumentProviderDetails;
  access: DocumentAccessDetails;
  retention: DocumentRetentionDetails;
  testId?: string;
  /**
   * `"stack"` is the right-sidebar form: one column, no card. The grid's
   * responsive columns collapse to one anyway at rail width, but its
   * `border`+`bg-subtle` card would be a box drawn inside a pane that is
   * already its own surface — and these facts sit among `.sect` sections there,
   * not on a content page.
   */
  layout?: "grid" | "stack";
}) {
  return (
    <dl
      className={
        layout === "stack"
          ? "grid min-w-0 gap-y-2"
          : "grid gap-x-5 gap-y-3 rounded-lg border border-line bg-subtle px-4 py-3 sm:grid-cols-2 lg:grid-cols-3"
      }
      data-testid={testId}
    >
      <ProviderFact label="Provider">
        {provider.integrationName} ({providerKindLabel(provider.provider)})
      </ProviderFact>
      <ProviderFact label="Provider entity" mono testId={`${testId}-entity`}>
        {provider.entityDisplayName ? `${provider.entityDisplayName} · ` : ""}
        {provider.entityKind}:{provider.entityExternalId}
      </ProviderFact>
      <ProviderFact label="Source provenance">{provider.creationProvenance}</ProviderFact>
      <ProviderFact label="Observation identity" mono testId={`${testId}-observation-identity`}>
        {provider.observationId ?? "No observation"}
      </ProviderFact>
      <ProviderFact
        label="Document revision identity"
        mono
        testId={`${testId}-document-revision-identity`}
      >
        {provider.documentRevisionId ?? "No observed revision"}
      </ProviderFact>
      <ProviderFact
        label="Provider revision identity"
        mono
        testId={`${testId}-provider-revision-identity`}
      >
        {provider.providerRevisionToken ?? "Not reported"}
      </ProviderFact>
      <ProviderFact label="Availability">{availabilityLabel(provider.availability)}</ProviderFact>
      <ProviderFact label="Verification" testId={`${testId}-verification-status`}>
        {provider.verifiedCurrentAt
          ? `Verified at ${provider.verifiedCurrentAt.toISOString()}`
          : "Unverified"}
      </ProviderFact>
      <ProviderFact label="Observed at" testId={`${testId}-observed-at`}>
        {provider.observedAt ? provider.observedAt.toISOString() : "Not observed"}
      </ProviderFact>
      <ProviderFact label="Effective agent access">
        {access.edit ? `Edit via ${access.reason.replaceAll("_", " ")}` : "Read only"}
      </ProviderFact>
      <ProviderFact label="Retention">
        {retention.pinned
          ? `Retained by ${formatDocumentRetentionReasons(retention.reasons)}`
          : "No active retention pin"}
      </ProviderFact>
    </dl>
  );
}
