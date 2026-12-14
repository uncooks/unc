export interface RoutingDiagnostic {
  stage: "webhook" | "webhook_route" | "processor" | "postcommit" | "wake" | "worker" | "mailbox";
  code: "unexpected_failure" | "retryable_failure" | "deferred";
  reason:
    | "ingress_failed"
    | "delivery_failed"
    | "delivery_committed"
    | "after_routed_failed"
    | "wake_failed";
  ids?: { deliveryId?: string; inboxId?: string; endpointId?: string };
}

/** Never accept thrown values, messages, params or provider-owned reason strings. */
export function logRoutingDiagnostic(diagnostic: RoutingDiagnostic): void {
  const ids = Object.fromEntries(
    Object.entries(diagnostic.ids ?? {}).map(([key, value]) => [
      key,
      /^[a-zA-Z0-9_-]{1,64}$/.test(value) ? value : "invalid_identifier",
    ]),
  );
  console.warn("Integration routing diagnostic", {
    stage: diagnostic.stage,
    code: diagnostic.code,
    reason: diagnostic.reason,
    ...ids,
  });
}
