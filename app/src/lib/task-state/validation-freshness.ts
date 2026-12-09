interface CodeValidationExecutionTarget {
  readonly executionRepo: { readonly readOnly: boolean } | null;
}

export interface ValidationTopologyDescriptor {
  readonly eligibleRoles: readonly { readonly id: string }[];
  readonly defaultRole: { readonly id: string } | null;
}

/**
 * Whether the current execution topology can actually run code validation.
 *
 * Code review is dispatchable only with one usable validator and writable
 * coordinator/validator repository snapshots. A missing snapshot is the
 * legacy host-execution shape and remains writable for compatibility.
 */
export function codeValidationTopologyIsEligible(topology: {
  readonly coordinator: CodeValidationExecutionTarget | null;
  readonly validatorTopology: ValidationTopologyDescriptor;
  readonly validator: CodeValidationExecutionTarget | null;
}): boolean {
  return (
    topology.coordinator !== null &&
    topology.validatorTopology.eligibleRoles.length > 0 &&
    (topology.validatorTopology.eligibleRoles.length === 1 ||
      topology.validatorTopology.defaultRole !== null) &&
    topology.validator !== null &&
    topology.coordinator.executionRepo?.readOnly !== true &&
    topology.validator.executionRepo?.readOnly !== true
  );
}

/**
 * A completed code validation covers the latest code-producing artifact.
 * PR artifacts are delivery metadata: creating or refreshing one cannot make
 * an already-reviewed commit stale.
 */
export function codeValidationCoversArtifact(
  completedAt: Date | null,
  latestCodeArtifactAt: Date | null,
): boolean {
  return (
    completedAt !== null &&
    latestCodeArtifactAt !== null &&
    completedAt.getTime() >= latestCodeArtifactAt.getTime()
  );
}
