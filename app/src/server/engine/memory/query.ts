// websearch_to_tsquery defaults whitespace to AND, which kills recall on
// multi-term agent queries. OR-join plain queries; pass through when the caller
// used explicit operators (quotes, uppercase OR/AND, or -exclude) so precise
// queries still work. Uppercase-only so natural-language `and`/`or` don't flip
// the mode. `AND` is stripped as a stopword by the english dictionary, leaving
// the default space=AND behavior intact.
export function toOrQuery(query: string): string {
  if (hasExplicitOperators(query)) return query;
  const tokens = query.trim().split(/\s+/).filter(Boolean);
  if (tokens.length <= 1) return query;
  return tokens.join(" OR ");
}

/** True when the query uses websearch operators: quotes, uppercase `OR`/`AND`, or `-exclude`. */
export function hasExplicitOperators(query: string): boolean {
  return /"|\b(?:OR|AND)\b|(?:^|\s)-\S/.test(query);
}
