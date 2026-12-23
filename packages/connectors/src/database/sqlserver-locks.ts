// SQL Server locks with a hint on each table (`FROM orders WITH (UPDLOCK)`), where the other databases have a clause at the
// end. `code` is the query with its comments blank and its quoted text as `"`, at the same places (`wordsOnly`).

const words = (text: string): readonly string[] => text.split(' ');
/** Locks that two sources cannot both hold. */
const CLAIMS: ReadonlySet<string> = new Set(words('updlock xlock tablockx'));
/** SQL Server refuses UPDLOCK beside these. */
const READS_PAST_LOCKS: ReadonlySet<string> = new Set(words('nolock readuncommitted snapshot'));
const SIZES: ReadonlySet<string> = new Set(words('rowlock paglock tablock'));
const LOCKS: ReadonlySet<string> = new Set([
  ...CLAIMS, ...READS_PAST_LOCKS, ...SIZES, ...words('holdlock serializable repeatableread readcommitted readcommittedlock readpast nowait'),
]);
/** All reserved, so none of them is an alias. */
const AFTER_A_TABLE: ReadonlySet<string> = new Set([
  ...words('on join inner left right full cross outer where group having order union except intersect option for with tablesample pivot unpivot'),
  ...words('select insert update delete merge exec execute declare set if while begin commit rollback return print create alter drop truncate waitfor'),
]);
const ENDS_FROM: ReadonlySet<string> = new Set(words('where group having window order option for union except intersect'));
const STARTS_A_QUERY: ReadonlySet<string> = new Set(words('select values with'));
const COMBINES: ReadonlySet<string> = new Set(words('union except intersect'));

const QUERY = /^[\s(]*(?:select|with)\b/i;
/** Reserved words, so a column of such a name is in brackets. After MERGE, JOIN and UNION make it a hint. */
const WRITES = /\b(?:insert|update|delete|into|merge(?!\s+(?:join|union)\b))\b/i;
const OTHER_STATEMENT = /\b(?:exec|execute|declare|set|if|while|begin|commit|rollback|save|return|print|raiserror|waitfor|goto|create|alter|drop|truncate|grant|revoke|deny|dbcc|bulk|backup|restore|kill|shutdown|open|close|deallocate|use(?!\s+(?:hint|plan)\b))\b/i;
const NEXT_STATEMENT = /;\s*[^\s;]/;

/** Whether the text is one SELECT and nothing else, whose rows nothing marks. */
export function isOneSelect(code: string): boolean {
  return QUERY.test(code) && ![WRITES, OTHER_STATEMENT, NEXT_STATEMENT].some((other) => other.test(code));
}

interface Token {
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

const TOKEN = /[\w$#@\u0080-\uffff]+|"+|[^\s\w$#@"\u0080-\uffff]/g;
const NAME = /^["\w$#@\u0080-\uffff]/;

const tokensOf = (code: string): readonly Token[] => Array.from(code.matchAll(TOKEN), ({ 0: text, index }) => ({ text: text.toLowerCase(), start: index, end: index + text.length }));

interface Hints {
  readonly words: readonly string[];
  readonly afterWith: boolean;
  /** From its WITH, if it has one, to after its `)`. */
  readonly start: number;
  readonly end: number;
  /** The token after it. */
  readonly next: number;
}

/** The hints that start at a token: `WITH (...)`, or the old form without WITH, which holds only names of locks. */
function hintsAt(tokens: readonly Token[], at: number): Hints | null {
  const withWord = tokens[at]?.text === 'with';
  const open = withWord ? at + 1 : at;
  if (tokens[open]?.text !== '(') return null;
  const names: string[] = [];
  let depth = 1;
  let next = open + 1;
  for (; depth > 0; next += 1) {
    const text = tokens[next]?.text;
    // A second WITH is not in a list of hints: without this, a text of many that nothing closes is read again from each.
    if (text === undefined || text === 'with' || text === 'select') return null;
    if (text === '(') depth += 1;
    else if (text === ')') depth -= 1;
    else if (depth === 1 && NAME.test(text)) names.push(text);
    if (!withWord && text !== ')' && text !== ',' && !LOCKS.has(text)) return null;
  }
  // A function without arguments.
  if (!withWord && names.length === 0) return null;
  return { words: names, afterWith: withWord, start: tokens[at]?.start ?? 0, end: tokens[next - 1]?.end ?? 0, next };
}

/** One SELECT whose rows are the query's own. */
interface Block {
  reads: boolean;
  held: boolean;
  readsPastLocks: boolean;
}

interface Table {
  readonly end: number;
  readonly hints: Hints | null;
}

interface Scope {
  /** Its rows are the whole query's: not those of a subquery in a condition or a column. */
  readonly ofTheQuery: boolean;
  /** The WITH query that it is the body of. */
  readonly withQuery: string | null;
  /** In FROM, so its rows are those of the block around it. */
  readonly inBlock: Block | null;
  readonly blocks: Block[];
  block: Block | null;
  inFrom: boolean;
  /** A table comes next. */
  expects: boolean;
  /** The name before the next AS, while the list of WITH queries lasts. */
  naming: string | null | undefined;
}

const scope = (from: Partial<Scope>): Scope => ({
  ofTheQuery: false, withQuery: null, inBlock: null, blocks: [], block: null, inFrom: false, expects: false, naming: undefined, ...from,
});

class Reader {
  readonly tables: Table[] = [];
  private readonly tokens: readonly Token[];
  private readonly scopes: Scope[] = [scope({ ofTheQuery: true })];
  private readonly withQueries = new Map<string, Block>();

  constructor(private readonly sql: string, code: string) {
    this.tokens = tokensOf(code);
    let at = 0;
    while (at < this.tokens.length) at = this.read(at);
    while (this.scopes.length > 1) this.close();
  }

  get blocks(): readonly Block[] {
    return this.top.blocks;
  }

  private get top(): Scope {
    const top = this.scopes.at(-1);
    if (top === undefined) throw new Error('The outermost scope is never closed');
    return top;
  }

  private text(at: number): string {
    return this.tokens[at]?.text ?? '';
  }

  /** Reads what starts at a token, and gives the token after it. */
  private read(at: number): number {
    const { top } = this;
    const text = this.text(at);
    if (text === '(') this.open(at);
    else if (text === ')') this.close();
    else if (top.expects && NAME.test(text) && !STARTS_A_QUERY.has(text)) return this.table(at);
    else this.word(text, at);
    return at + 1;
  }

  private open(at: number): void {
    const { top } = this;
    const before = this.text(at - 1);
    if (top.expects) {
      this.scopes.push(scope({ ofTheQuery: top.ofTheQuery, inBlock: top.block, block: top.block, inFrom: true, expects: true }));
      top.expects = false;
    } else if (before === 'as' && typeof top.naming === 'string') {
      this.scopes.push(scope({ ofTheQuery: top.ofTheQuery, withQuery: top.naming }));
      top.naming = null;
    } else {
      const combined = COMBINES.has(before) || (before === 'all' && COMBINES.has(this.text(at - 2)));
      this.scopes.push(scope({ ofTheQuery: top.ofTheQuery && (combined || (top.block === null && top.naming === undefined)) }));
    }
  }

  private close(): void {
    if (this.scopes.length === 1) return;
    const closed = this.top;
    this.scopes.pop();
    const read = closed.blocks.filter((block) => block.reads);
    const all: Block = { reads: read.length > 0, held: read.length > 0 && read.every((block) => block.held), readsPastLocks: read.some((block) => block.readsPastLocks) };
    if (closed.withQuery !== null) this.withQueries.set(closed.withQuery, all);
    else if (closed.inBlock !== null) this.join(closed.inBlock, all);
    else if (closed.ofTheQuery) this.top.blocks.push(...closed.blocks);
  }

  private join(block: Block, source: Block): void {
    block.reads ||= source.reads;
    block.held ||= source.held;
    block.readsPastLocks ||= source.readsPastLocks;
  }

  private word(text: string, at: number): void {
    const { top } = this;
    if (text === 'select') {
      top.block = { reads: false, held: false, readsPastLocks: false };
      top.blocks.push(top.block);
      Object.assign(top, { inFrom: false, expects: false, naming: undefined });
    } else if (top.block === null) {
      if (text === 'with') top.naming = null;
      else if (top.naming === null && NAME.test(text)) top.naming = this.name(at, at);
    } else if (text === 'from') top.inFrom = top.expects = this.text(at - 1) !== 'distinct';
    else if (text === 'values') top.inFrom = top.expects = false;
    else if (text === 'join' || text === 'apply') top.expects = true;
    else if (text === ',') top.expects = top.inFrom;
    else if (ENDS_FROM.has(text)) top.inFrom = false;
  }

  /** As the server compares it in most databases: without brackets, in any case. */
  private name(from: number, to: number): string {
    const text = this.sql.slice(this.tokens[from]?.start, this.tokens[to]?.end).toLowerCase();
    return /^["[]/.test(text) ? text.slice(1, -1) : text;
  }

  private table(at: number): number {
    const { top } = this;
    top.expects = false;
    let last = at;
    let dots = 0;
    while (this.text(last + 1) === '.') {
      last += 1;
      dots += 1;
      if (NAME.test(this.text(last + 1))) last += 1;
    }
    // A WITH query that reads itself: SQL Server takes no hint there.
    if (dots === 0 && this.scopes.some((outer) => outer.withQuery !== null && outer.withQuery === this.name(at, at))) return last + 1;
    const withQuery = dots === 0 ? this.withQueries.get(this.name(at, at)) : undefined;
    if (withQuery !== undefined && top.block !== null) this.join(top.block, withQuery);
    if (withQuery !== undefined) return last + 1;
    if (this.text(last + 1) === 'for' && this.text(last + 2) === 'system_time') return this.unlockable(last + 3);
    // A function, or a table of another server, which takes no such hint.
    if (dots > 2 || (this.text(last + 1) === '(' && hintsAt(this.tokens, last + 1) === null)) return this.unlockable(last + 1);
    return this.hinted(this.sample(this.alias(last + 1)));
  }

  private unlockable(next: number): number {
    if (this.top.block !== null) this.top.block.reads = true;
    return next;
  }

  private alias(at: number): number {
    if (this.text(at) === 'as') return at + 2;
    // Not reserved before SQL Server 2022, so it can also be an alias: `FROM t WINDOW w AS (ORDER BY id)`.
    if (this.text(at) === 'window' && this.text(at + 2) === 'as') return at;
    return NAME.test(this.text(at)) && !AFTER_A_TABLE.has(this.text(at)) ? at + 1 : at;
  }

  /** `TABLESAMPLE (10 PERCENT) REPEATABLE (1)` comes before the hints. */
  private sample(at: number): number {
    let next = at;
    while (['tablesample', 'repeatable', 'system'].includes(this.text(next))) {
      next += 1;
      if (this.text(next) !== '(') continue;
      while (next < this.tokens.length && this.text(next) !== ')') next += 1;
      next += 1;
    }
    return next;
  }

  private hinted(at: number): number {
    const { top } = this;
    const hints = hintsAt(this.tokens, at);
    if (top.block !== null) {
      const has = (set: ReadonlySet<string>): boolean => hints?.words.some((word) => set.has(word)) ?? false;
      this.join(top.block, { reads: true, held: has(CLAIMS), readsPastLocks: has(READS_PAST_LOCKS) });
    }
    if (top.ofTheQuery) this.tables.push({ end: this.tokens[at - 1]?.end ?? 0, hints });
    return hints?.next ?? at;
  }
}

/**
 * The query with a lock on each table whose rows are its own, also those it reads through a WITH query or a query in FROM.
 * Not READPAST, the counterpart of SKIP LOCKED: SQL Server skips the locked rows of each table before it joins them, so an
 * order whose patient is locked would come without the patient. A second source waits instead (D-589).
 * One with such a lock of its own, and what is more than one SELECT, is left as it is.
 */
export function withClaims(sql: string, code: string): string {
  if (!isOneSelect(code)) return sql;
  const { tables } = new Reader(sql, code);
  if (tables.some(({ hints }) => hints?.words.some((word) => CLAIMS.has(word)))) return sql;
  let claimed = '';
  let copied = 0;
  for (const { end, hints } of tables) {
    const own = hints?.words ?? [];
    if (own.some((word) => READS_PAST_LOCKS.has(word))) continue;
    const added = own.some((word) => SIZES.has(word)) ? 'UPDLOCK' : 'UPDLOCK, ROWLOCK';
    if (hints === null) {
      claimed += `${sql.slice(copied, end)} WITH (${added})`;
      copied = end;
      continue;
    }
    // Without WITH there can be one hint only.
    claimed += `${sql.slice(copied, hints.start)}${hints.afterWith ? '' : 'WITH '}${sql.slice(hints.start, hints.end - 1)}, ${added}`;
    copied = hints.end - 1;
  }
  return claimed + sql.slice(copied);
}

/** Why the query, as `withClaims` made it, may return rows that it does not hold. */
export function unheldReason(sql: string, code: string): string | null {
  // One that writes holds what it writes.
  if (WRITES.test(code) && !NEXT_STATEMENT.test(code)) return null;
  if (!isOneSelect(code)) return 'it is not one SELECT, so no lock was added to it, and whatever it runs has to hold the rows itself';
  const unheld = new Reader(sql, code).blocks.filter((block) => block.reads && !block.held);
  if (unheld.length === 0) return null;
  return unheld.some((block) => block.readsPastLocks)
    ? 'it reads with NOLOCK, READUNCOMMITTED or SNAPSHOT, which also sees the rows that another source is sending'
    : 'it reads no table that a lock can be put on, only a function, another server or a table as it was earlier';
}

export function readsPast(code: string): boolean {
  return hintLists(code).some((hints) => hints.words.includes('readpast'));
}

function hintLists(code: string): readonly Hints[] {
  const tokens = tokensOf(code);
  const found: Hints[] = [];
  for (let at = 0; at < tokens.length;) {
    const hints = hintsAt(tokens, at);
    if (hints?.words.some((word) => LOCKS.has(word))) found.push(hints);
    at = hints?.next ?? at + 1;
  }
  return found;
}

export function withoutHints(sql: string, code: string): string {
  let all = '';
  let copied = 0;
  for (const { start, end } of hintLists(code)) {
    // Its other hints stay, as INDEX(ix), whose own commas and brackets are why this goes by the list's parts.
    const kept = partsOf(code, start, end).filter(([from, to]) => !LOCKS.has(code.slice(from, to).trim().toLowerCase())).map(([from, to]) => sql.slice(from, to).trim());
    all += sql.slice(copied, start) + (kept.length > 0 ? `WITH (${kept.join(', ')})` : '');
    copied = end;
  }
  return all + sql.slice(copied);
}

/** Where each hint of a list is. */
function partsOf(code: string, start: number, end: number): readonly (readonly [number, number])[] {
  const parts: [number, number][] = [];
  let from = code.indexOf('(', start) + 1;
  let depth = 0;
  for (let at = from; at < end; at += 1) {
    const char = code[at];
    if (depth === 0 && (char === ',' || at === end - 1)) {
      parts.push([from, at]);
      from = at + 1;
    }
    if (char === '(') depth += 1;
    if (char === ')') depth -= 1;
  }
  return parts;
}
