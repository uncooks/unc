import { isJsonObject, type JsonObject } from "@/lib/json-value";
import type { GitProvider } from "@/server/db/schema";
import { canonicalRepoUrl } from "./repo-url";

function repositoryId(value: JsonObject[string] | undefined): string | null {
  const id = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value;
  return typeof id === "string" && /^[1-9][0-9]{0,19}$/.test(id) ? id : null;
}

export function authenticatedWebhookRepository(
  provider: GitProvider,
  payload: JsonObject,
): { id: string; origin: string } | null {
  const primary = (provider === "github" ? payload.repository : payload.project) ?? null;
  const repo = isJsonObject(primary) ? primary : {};
  const repository = payload.repository ?? null;
  const legacy = isJsonObject(repository) ? repository : {};
  const value = provider === "github" ? repo.id : (repo.id ?? payload.project_id);
  const id = repositoryId(value);
  if (!id) return null;
  if (
    provider === "gitlab" &&
    payload.project_id !== undefined &&
    repositoryId(payload.project_id) !== id
  )
    return null;
  const url =
    provider === "github"
      ? (repo.html_url ?? repo.clone_url)
      : (repo.web_url ?? repo.git_http_url ?? legacy.homepage ?? legacy.git_http_url);
  if (typeof url !== "string") return null;
  try {
    return { id, origin: new URL(canonicalRepoUrl(url)).origin };
  } catch {
    return null;
  }
}
