import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { hasExplicitOperators } from "@/server/engine/memory/query";

/** `unc_search_vec` over one nullable text column or expression. */
export function searchVecSql(text: SQLWrapper): SQL {
  return sql`unc_search_vec(coalesce(${text}, ''))`;
}

/**
 * The chat-message vector. `events_chat_text_vec_idx` and the Messages query
 * both build it here: the planner uses the expression index only when the
 * query expression is identical to the indexed one.
 */
export function chatTextVec(payload: SQLWrapper): SQL {
  return searchVecSql(sql`${payload}->>'text'`);
}

/**
 * Search text as it may reach PostgreSQL. A `text` parameter cannot hold
 * U+0000 (SQLSTATE 22021), so NUL becomes a word break.
 */
export function normalizeSearchText(raw: string): string {
  return raw.replaceAll("\u0000", " ");
}

/** Last-token prefix matching starts at this many characters. */
export const PREFIX_MIN_CHARS = 3;

export interface SearchOperand {
  kind: "word" | "phrase";
  text: string;
  negated: boolean;
}

/**
 * Parses a query with `websearch_to_tsquery`'s grammar: an OR of AND-groups.
 * Operands are whitespace-separated words or `"…"` phrases (an unterminated
 * quote runs to the end). Each `-` before an operand, spaces allowed, is one
 * NOT, so an odd count negates it and an even count (`--force`) does not. A bare `or`
 * in any case separates alternatives; leading, trailing and repeated `or` are
 * ignored, and empty groups are dropped.
 */
export function parseWebsearch(raw: string): SearchOperand[][] {
  const groups: SearchOperand[][] = [[]];
  let i = 0;
  const n = raw.length;
  const isSpace = (c: string | undefined) => c !== undefined && /\s/.test(c);
  while (i < n) {
    // Every `-` before an operand is one NOT, whitespace between them
    // included: `--force` and `- -force` are `!!force`, which matches force.
    let dashes = 0;
    while (i < n && (raw[i] === "-" || isSpace(raw[i]))) {
      if (raw[i] === "-") dashes++;
      i++;
    }
    if (i >= n) break;
    const negated = dashes % 2 === 1;
    if (raw[i] === '"') {
      const end = raw.indexOf('"', i + 1);
      const stop = end === -1 ? n : end;
      groups[groups.length - 1]?.push({ kind: "phrase", text: raw.slice(i + 1, stop), negated });
      i = end === -1 ? n : end + 1;
      continue;
    }
    let j = i;
    while (j < n && !isSpace(raw[j]) && raw[j] !== '"') j++;
    const word = raw.slice(i, j);
    i = j;
    if (dashes === 0 && word.toLowerCase() === "or") {
      groups.push([]);
      continue;
    }
    groups[groups.length - 1]?.push({ kind: "word", text: word, negated });
  }
  return groups.filter((group) => group.length > 0);
}

function operandSql(operand: SearchOperand): SQL {
  const fn = sql.raw(operand.kind === "phrase" ? "phraseto_tsquery" : "plainto_tsquery");
  const query = sql`(${fn}('english', ${operand.text}::text) || ${fn}('english', unc_split_identifiers(${operand.text}::text)))`;
  return operand.negated ? sql`(!! ${query})` : query;
}

/** `'<escaped text>':*` as a `simple` tsquery, quoted in SQL over the bound text. */
function simplePrefixSql(text: SQL): SQL {
  return sql`to_tsquery('simple', '''' || replace(replace(${text}, '\\', '\\\\'), '''', '''''') || ''':*')`;
}

function joinSql(parts: SQL[], op: "&&" | "||"): SQL {
  if (parts.length === 0) return sql`''::tsquery`;
  return sql`(${sql.join(parts, sql.raw(` ${op} `))})`;
}

export interface SearchTsQueries {
  /** Recall query: every predicate, count, rank and headline. */
  match: SQL;
  /** Every operand required; scoring only. */
  strict: SQL;
  /** Operands adjacent and in order; scoring only. */
  phrase: SQL;
  /** Last-token prefix query, or null when the input gets no prefix. */
  prefix: SQL | null;
  /**
   * Places the headline window in long text: a chunk matching it holds at
   * least one operand `ts_headline` can mark. `match` for plain words; with
   * explicit operators, the OR of every non-negated operand, since an AND
   * group may span chunks.
   */
  locate: SQL;
}

/**
 * Builds the palette's tsqueries. Each operand matches as typed OR split
 * (`service.ts` → `'service.ts' | ('servic' & 'ts')`), and its text reaches
 * Postgres only as a bound parameter of a function without operator syntax.
 *
 * - Explicit operators (quotes, `OR`/`AND`, `-x`, same test as `toOrQuery`):
 *   `match` and `strict` are the parsed websearch tree. No prefix.
 * - Otherwise every token is a word: `match` ORs them (the recall of
 *   `toOrQuery`), `strict` ANDs them, and a last token of at least
 *   `PREFIX_MIN_CHARS` characters also matches as a `simple` prefix, as typed
 *   and split. `simple` has no stopwords, so `not` reaches `notifications`.
 */
export function buildSearchTsQueries(raw: string): SearchTsQueries {
  const trimmed = normalizeSearchText(raw).trim();
  const phrase = sql`(phraseto_tsquery('english', ${trimmed}::text) || phraseto_tsquery('english', unc_split_identifiers(${trimmed}::text)))`;
  if (hasExplicitOperators(trimmed)) {
    const tree = joinSql(
      parseWebsearch(trimmed).map((group) => joinSql(group.map(operandSql), "&&")),
      "||",
    );
    const positive = parseWebsearch(trimmed)
      .flat()
      .filter((operand) => !operand.negated)
      .map(operandSql);
    const locate = positive.length > 0 ? joinSql(positive, "||") : tree;
    return { match: tree, strict: tree, phrase, prefix: null, locate };
  }
  const words = trimmed.split(/\s+/).filter(Boolean);
  const operands = words.map((text) => operandSql({ kind: "word", text, negated: false }));
  const last = words.at(-1);
  const prefix =
    last !== undefined && Array.from(last).length >= PREFIX_MIN_CHARS
      ? sql`(${simplePrefixSql(sql`${last}::text`)} || ${simplePrefixSql(sql`unc_split_identifiers(${last}::text)`)})`
      : null;
  const match = joinSql(prefix ? [...operands, prefix] : operands, "||");
  const strictOperands = [...operands];
  if (prefix && strictOperands.length > 0) {
    strictOperands[strictOperands.length - 1] = sql`(${strictOperands.at(-1)} || ${prefix})`;
  }
  return { match, strict: joinSql(strictOperands, "&&"), phrase, prefix, locate: match };
}

/**
 * `ts_headline` input cap. It parses its whole input on every call and the
 * chain below may call it four times per hit, so it reads one 16 KiB window of
 * a 256 KiB document or a long agent message.
 */
export const HEADLINE_MAX_CHARS = 16384;

/**
 * Stride between candidate headline windows. Consecutive windows overlap by
 * 1 KiB, so every token shorter than that lies whole inside some window.
 */
export const HEADLINE_STEP_CHARS = HEADLINE_MAX_CHARS - 1024;

/**
 * One-fragment excerpt for a search hit, over one `HEADLINE_MAX_CHARS` window
 * of `text`. Text that fits is read whole. Longer text is read from the first
 * window, stepping by `HEADLINE_STEP_CHARS`, whose `unc_search_vec` matches
 * `queries.locate`: the vector and tsquery the match predicate uses, so stems,
 * split identifiers and stopword prefixes place the window the way they match.
 * The window scan has no ORDER BY, so `LIMIT 1` stops at the first matching
 * window. With no matching window, the window starts at the beginning.
 * `OFFSET 0` keeps the planner from pulling the window subquery up into each
 * `hw.doc` reference, so the scan runs once for all four attempts.
 *
 * Tries, in order, and keeps the first result that carries a highlight
 * (`startSel`):
 *
 * 1. english over the raw text;
 * 2. english over the split text, for hits that exist only there;
 * 3. `simple` over the raw text with the prefix query (english stems
 *    `notifications` to `notif`, which `notificat:*` never marks);
 * 4. `simple` over the split text with the prefix query.
 *
 * Later attempts are scalar subqueries inside CASE branches, so they run only
 * when the earlier ones mark nothing. With no highlight anywhere, the first
 * headline is returned unmarked.
 */
export function headlineSql(
  text: SQLWrapper,
  queries: Pick<SearchTsQueries, "match" | "prefix" | "locate">,
  options: string,
  startSel: string,
): SQL {
  const doc = sql`hw.doc`;
  const attempts: SQL[] = [
    sql`ts_headline('english', ${doc}, ${queries.match}, ${options})`,
    sql`ts_headline('english', unc_split_identifiers(${doc}), ${queries.match}, ${options})`,
  ];
  if (queries.prefix) {
    attempts.push(
      sql`ts_headline('simple', ${doc}, ${queries.prefix}, ${options})`,
      sql`ts_headline('simple', unc_split_identifiers(${doc}), ${queries.prefix}, ${options})`,
    );
  }
  const [first, ...rest] = attempts;
  const chain = (index: number): SQL => {
    const attempt = rest[index];
    if (attempt === undefined) return sql`h0.h`;
    return sql`(SELECT CASE WHEN strpos(a.h, ${startSel}::text) > 0 THEN a.h ELSE ${chain(index + 1)} END FROM (SELECT ${attempt} AS h) AS a)`;
  };
  const headline = sql`(SELECT CASE WHEN strpos(h0.h, ${startSel}::text) > 0 THEN h0.h ELSE ${chain(0)} END FROM (SELECT ${first} AS h) AS h0)`;
  const windowStart = sql`coalesce((
    SELECT w.s FROM generate_series(1, length(hs.t), ${HEADLINE_STEP_CHARS}::int) AS w(s)
    WHERE unc_search_vec(substr(hs.t, w.s, ${HEADLINE_MAX_CHARS}::int)) @@ ${queries.locate}
    LIMIT 1
  ), 1)`;
  return sql`(SELECT ${headline} FROM (SELECT coalesce(${text}, '') AS t) AS hs, LATERAL (
    SELECT CASE WHEN length(hs.t) <= ${HEADLINE_MAX_CHARS}::int THEN hs.t
      ELSE substr(hs.t, ${windowStart}, ${HEADLINE_MAX_CHARS}::int) END AS doc
    OFFSET 0
  ) AS hw)`;
}

/**
 * `%<text>%` for `LIKE`/`ILIKE`, with the pattern metacharacters escaped. A
 * title search for `100%` or `snake_case` matches those characters literally.
 * Backslash is the default `LIKE` escape character in Postgres, so the pattern
 * needs no `ESCAPE` clause.
 */
export function containsPattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

/** Literal title match tiers for reference candidate pages. */
export function mentionTitleTier(title: SQLWrapper, query: string): SQL<number> {
  const escaped = query.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return sql<number>`case when lower(coalesce(${title}, '')) like ${containsPattern(query.toLowerCase()).slice(1)} then 1 when lower(coalesce(${title}, '')) ~ ${`(^|[^[:alnum:]_])${escaped}`} then 2 else 3 end`;
}
