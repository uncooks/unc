type Resolver = (runtimeIds: string[]) => Promise<ReadonlySet<string>>;

const resolverState = globalThis as typeof globalThis & {
  uncConfidentialRuntimeResolver?: Resolver;
};

/** @public Hosting deployments may register their confidential runtime inventory. */
export function registerConfidentialRuntimeResolver(resolver: Resolver): void {
  resolverState.uncConfidentialRuntimeResolver = resolver;
}

export async function resolveConfidentialRuntimeIds(
  runtimeIds: string[],
): Promise<ReadonlySet<string>> {
  return (await resolverState.uncConfidentialRuntimeResolver?.(runtimeIds)) ?? new Set<string>();
}
