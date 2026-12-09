const errorRegistry = globalThis as { __runtimePolicyErrorNames?: WeakMap<object, string> };
export const errorNames = (errorRegistry.__runtimePolicyErrorNames ??= new WeakMap<
  object,
  string
>());
export const errorPrototypes = new Map<string, object>();
export function registerRuntimePolicyError(name: string, prototype: object): void {
  errorPrototypes.set(name, prototype);
  errorNames.set(prototype, name);
}
