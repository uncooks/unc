import { playbookSchema, type Playbook } from "@/server/playbooks/schema";
import feature from "@/server/playbooks/catalog/feature.json";
import solo from "@/server/playbooks/catalog/solo.json";
import goal from "@/server/playbooks/catalog/goal.json";
import collab from "@/server/playbooks/catalog/collab.json";
import research from "@/server/playbooks/catalog/research.json";
import garage from "@/server/playbooks/catalog/garage.json";

/** Where playbooks come from. Bundled today; unc.sh's catalog later. */
export interface PlaybookSource {
  list(): Promise<Playbook[]>;
  get(id: string): Promise<Playbook | null>;
}

/**
 * Cross-entry rules a catalog must hold so installing any subset gives the
 * same result: every requirement exists, a repository-optional playbook
 * depends only on other repository-optional playbooks, and a role name
 * shared by entries means the same role.
 * Returns the problems found; empty means consistent.
 */
export function catalogProblems(playbooks: readonly Playbook[]): string[] {
  const problems: string[] = [];
  const byId = new Map<string, Playbook>();
  for (const playbook of playbooks) {
    if (byId.has(playbook.id)) problems.push(`duplicate playbook id "${playbook.id}"`);
    byId.set(playbook.id, playbook);
  }
  for (const playbook of playbooks) {
    for (const id of playbook.requires) {
      const required = byId.get(id);
      if (!required) {
        problems.push(`${playbook.id} requires unknown playbook "${id}"`);
        continue;
      }
      if (!playbook.requiresRepository && required.requiresRepository)
        problems.push(`${playbook.id} requires "${id}", which needs a repository`);
    }
  }
  const roleByName = new Map<string, { owner: string; json: string }>();
  for (const playbook of playbooks) {
    for (const role of playbook.roles) {
      const json = JSON.stringify(role);
      const seen = roleByName.get(role.name);
      if (seen && seen.json !== json)
        problems.push(`role "${role.name}" differs between ${seen.owner} and ${playbook.id}`);
      if (!seen) roleByName.set(role.name, { owner: playbook.id, json });
    }
  }
  return problems;
}

/**
 * Parses bundled catalog files. A bundled file is shipped code, so a file that
 * fails the schema or a catalog that breaks `catalogProblems` throws at load.
 * A fetched catalog must instead skip the bad entry and keep the rest.
 */
export function bundledPlaybookSource(files: readonly object[]): PlaybookSource {
  const playbooks = files.map((file) => playbookSchema.parse(file));
  const problems = catalogProblems(playbooks);
  if (problems.length > 0) throw new Error(`invalid playbook catalog: ${problems.join("; ")}`);
  const byId = new Map(playbooks.map((playbook) => [playbook.id, playbook]));
  return {
    list: () => Promise.resolve(playbooks),
    get: (id) => Promise.resolve(byId.get(id) ?? null),
  };
}

let source: PlaybookSource | undefined;

export function playbookSource(): PlaybookSource {
  source ??= bundledPlaybookSource([feature, solo, goal, collab, research, garage]);
  return source;
}

/** Test seam: replace the source; `undefined` restores the bundled catalog. */
export function setPlaybookSourceForTests(next: PlaybookSource | undefined): void {
  source = next;
}
