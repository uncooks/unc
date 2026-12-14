import { PROJECT_SLUG_MAX } from "@/lib/slug-regex";

/** URL-safe handle/slug from user input (lowercase, hyphens, max 128). */
export function slugifyHandle(input: string): string {
  const s = input
    .trim()
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return s.slice(0, 128);
}

/**
 * Suggest the project slug from the repository's final path segment, within
 * the project slug bound so a long repository name never yields a suggestion
 * the draft refuses.
 */
export function slugFromRepositoryUrl(url: string): string {
  return (url.trim().replace(/\/+$/, "").split("/").pop() ?? "")
    .replace(/\.git$/, "")
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-/, "")
    .slice(0, PROJECT_SLUG_MAX)
    .replace(/-$/, "");
}
