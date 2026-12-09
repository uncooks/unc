import snapshot from "./mise-registry.snapshot.json";

const names = new Set(snapshot.tools.map(({ name }) => name));
const SEARCH_LIMIT = 20;

/** The syntax schema separately checks explicit backend-qualified tool names. */
export function isRegistryToolName(tool: string): boolean {
  return names.has(tool);
}

export function search(query: string) {
  const needle = query.trim().toLowerCase();
  const matches = snapshot.tools.filter(({ name }) => name.includes(needle));
  const prefix = matches.filter(({ name }) => name.startsWith(needle));
  const other = matches.filter(({ name }) => !name.startsWith(needle));
  return [...prefix, ...other].slice(0, SEARCH_LIMIT).map(({ name, description, backends }) => ({
    name,
    description,
    backend: backends[0] ?? null,
  }));
}
