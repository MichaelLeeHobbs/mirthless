import addressparser from 'nodemailer/lib/addressparser';

export interface Recipients {
  readonly readable: readonly string[];
  /** As written. None of these gets the email, and the send has to say so (#822). */
  readonly unread: readonly string[];
  /** Groups that name nobody on purpose, as `undisclosed-recipients:;` does. Only the header of the email shows them. */
  readonly nobody: readonly string[];
}

interface Entry {
  readonly text: string;
  /** `text` at the same length, with quoted text as `q` and comments as spaces: neither can hold a recipient. Invisible characters are `U+00A0`. */
  readonly mask: string;
  readonly endedBy: string;
  /** A quote or comment without its end takes in the recipients after it. */
  readonly open: boolean;
}

class EntryScanner {
  readonly entries: Entry[] = [];
  private start = 0;
  private mask = '';
  private quote = false;
  private comments = 0;

  constructor(private readonly list: string) {}

  scan(): readonly Entry[] {
    for (let at = 0; at < this.list.length; at += 1) {
      const char = this.list.charAt(at);
      if (this.quote || this.comments > 0) at += this.readInText(char);
      else this.readOutside(char, at);
    }
    this.end(this.list.length, '');
    return this.entries;
  }

  /** How many characters it took besides this one. */
  private readInText(char: string): number {
    const filler = this.quote ? 'q' : ' ';
    const taken = char === '\\' ? 1 : 0;
    this.mask += filler.repeat(1 + taken);
    if (this.quote) this.quote = char !== '"';
    else if (char === '(') this.comments += 1;
    else if (char === ')') this.comments -= 1;
    return taken;
  }

  private readOutside(char: string, at: number): void {
    if (char === ',' || char === ';') {
      this.end(at, char);
      return;
    }
    this.quote = char === '"';
    this.comments = char === '(' ? 1 : 0;
    if (this.quote) this.mask += 'q';
    else this.mask += this.comments > 0 ? ' ' : char.replace(INVISIBLE, '\u00a0');
  }

  private end(at: number, endedBy: string): void {
    const text = this.list.slice(this.start, at);
    if (text.trim() !== '') this.entries.push({ text, mask: this.mask, endedBy, open: this.quote || this.comments > 0 });
    this.start = at + 1;
    this.mask = '';
  }
}

/** In a mask: `lab@x.com`, `Lab <lab@x.com>`, and either as the first of a group, `Ward: lab@x.com`. */
const ONE_ADDRESS = /^(?:[^<>@:]*:)?(?:(?<name>[^<>:]*)<\s*(?<bracketed>[^\s<>@]+@[^\s<>@]+)\s*>|\s*(?<bare>[^\s<>:@[]+@(?:[^\s<>:@[]+|\[[^\s<>@]*\])))\s*$/d;
/** In a mask. The name may be any text: a sender names one mailbox, so nobody is left out. */
const ONE_SENDER = /^(?:[^<>:]*<\s*(?<bracketed>[^\s<>@]+@[^\s<>@]+)\s*>[^<>:]*|\s*(?<bare>[^\s<>,:@[]+@(?:[^\s<>,:@[]+|\[[^\s<>@]*\]))\s*)$/d;
/** In a mask, who an email that came in may be from: what its one pair of angle brackets holds, or its one word with an `@`. */
const ONE_MEANT = /^(?:[^<>:]*<\s*(?<bracketed>[^\s<>]+)\s*>[^<>:]*|(?:[^<>,:@]*\s)?(?<bare>[^\s<>,:@]+@[^\s<>,:@]+)(?:\s[^<>:@]*)?)$/d;
/** What nodemailer reads no address in, and a received email has: `MAILER-DAEMON`, and `mailto:lab@x.com`. */
const NO_ADDRESS = /^(?:mailto:.*|[^@]+)$/i;
/** What a part before a comma or semicolon holds when it is more than the start of a name: `lab@x.com`, or `lab at x.com`. */
const MORE_THAN_A_NAME = /[<>:@]|\.[^\s.]{2}/;
/** Characters that show nothing and that `\s` leaves out. nodemailer passes over them beside an address. */
const INVISIBLE = /[\u0080-\u009f\u200b\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069]/;
const EMPTY_GROUP = /^[^<>@:]+:$/;
/** A line break that does not fold the line, so what is before and after it are two things. */
const LINE_END = /[\r\n](?![\t\n\r ])/;

interface Found {
  readonly address: string;
  /** The name before it if it holds an `@` outside quotes, or an empty text. */
  readonly nameWithAt: string;
}

/** The text at the same length, with its comments as spaces. */
function withoutComments({ text, mask }: Entry): string {
  return mask.split('').map((char, at) => (char === ' ' ? ' ' : text.charAt(at))).join('');
}

/**
 * The address where the pattern has it in the mask, and the name before it, both as the entry has them. Never look for
 * a text of the mask in the entry: in a mask, `"abc"@x.com` is the same as `qqqqq@x.com`.
 */
function findIn(entry: Entry, pattern: RegExp): Found | null {
  const { mask } = entry;
  const { name = [0, 0], bracketed, bare } = pattern.exec(mask)?.indices?.groups ?? {};
  const range = bracketed ?? bare;
  if (range === undefined || LINE_END.test(mask.trim())) return null;
  const text = withoutComments(entry);
  // An `@` after the address, in quotes too, may be another address.
  if (text.includes('@', range[1])) return null;
  return { nameWithAt: mask.slice(...name).includes('@') ? text.slice(...name).trim() : '', address: text.slice(...range) };
}

function withoutQuotes(text: string): string {
  return text.replaceAll(/["\\]/g, '');
}

/**
 * Whether nodemailer mails to or as the address `written` in `text`, and to nobody else. It leaves out a dot at the end
 * of an address. It reads `"a<b"@x.com`, but refuses to send with it.
 */
function isMailedAsWritten(text: string, written: string): boolean {
  if (/[<>]/.test(written)) return false;
  const mailed = addressparser(text, { flatten: true }).map((mailbox) => withoutQuotes(mailbox.address));
  return mailed.length === 1 && mailed[0] === withoutQuotes(written).replace(/\.$/, '');
}

/** The text beside `<address>`, before or after it, without its comments. */
function nameBeside(entry: Entry): string {
  const text = withoutComments(entry);
  const beside = `${text.slice(0, entry.mask.indexOf('<'))} ${text.slice(entry.mask.indexOf('>') + 1)}`;
  return withoutQuotes(beside).replaceAll(/\s+/g, ' ').trim();
}

/** `good@x.com Bob <bob@x.com>` is two recipients. `bob@x.com <bob@x.com>` is one. */
function mayNameAnother({ nameWithAt, address }: Found): boolean {
  return nameWithAt !== '' && nameWithAt.toLowerCase() !== address.toLowerCase();
}

function kindOf(entry: Entry): keyof Recipients {
  const { mask, endedBy, open } = entry;
  const trimmed = mask.trim();
  if (open) return 'unread';
  if (EMPTY_GROUP.test(trimmed)) return endedBy === ';' ? 'nobody' : 'unread';
  const found = findIn(entry, ONE_ADDRESS);
  if (found === null || mayNameAnother(found)) return 'unread';
  return isMailedAsWritten(entry.text, found.address) ? 'readable' : 'unread';
}

/**
 * The recipients of an address list, each read by itself: in the whole list nodemailer takes one that is no address
 * for the start of the next one's name. An entry is readable only when it holds one address and nothing that may be
 * another, so a name with a comma or an `@` in it needs its quotes.
 */
export function readRecipients(list: string): Recipients {
  const read = new EntryScanner(list).scan().map((entry) => ({ kind: kindOf(entry), text: entry.text.trim() }));
  const of = (kind: keyof Recipients): readonly string[] => read.filter((entry) => entry.kind === kind).map(({ text }) => text);
  return { readable: of('readable'), unread: of('unread'), nobody: of('nobody') };
}

/** The first mailbox of a list, whole: the comma or semicolon in `Doe, Jane <jane@x.com>` is part of a name, and parts nothing. */
function firstMailbox(list: string): { readonly entry: Entry; readonly alone: boolean } | null {
  const entries = new EntryScanner(list).scan();
  const last = entries.findIndex(({ text, endedBy }) => endedBy === '' || MORE_THAN_A_NAME.test(text));
  const entry = entries[last];
  if (entry === undefined || entry.open) return null;
  const parts = entries.slice(0, last + 1);
  const joined = { ...entry, text: parts.map(({ text }) => text).join(','), mask: parts.map(({ mask }) => mask).join(',') };
  return { entry: joined, alone: last === entries.length - 1 };
}

/**
 * A sender that nodemailer mails as written, or null: without one it refuses the email or sends it as a bounce (#869).
 * A name that it takes only in quotes, as the one in `Lab @ Night <lab@x.com>`, gets them.
 */
export function readSender(from: string): string | null {
  const first = firstMailbox(from);
  const found = first?.alone === true ? findIn(first.entry, ONE_SENDER) : null;
  if (first === null || found === null) return null;
  const { entry } = first;
  if (isMailedAsWritten(entry.text, found.address)) return entry.text.trim();
  const quoted = `"${nameBeside(entry)}" <${found.address}>`;
  return entry.mask.includes('<') && isMailedAsWritten(quoted, found.address) ? quoted : null;
}

/** The entry, and when all that it says is in quotes, what it says without them. */
function outOfQuotes(entry: Entry): Entry {
  return /[<@]/.test(entry.mask) ? entry : { ...entry, mask: withoutComments(entry).replaceAll('"', ' ') };
}

/**
 * Who the first entry in the field of an email that came in names, or an empty text when that may be more than one. It
 * need not be an address that we can mail to, because a channel may look for it: bounces come from `<MAILER-DAEMON>`.
 */
export function firstAddress(field: string): string {
  const entry = firstMailbox(field)?.entry;
  if (entry === undefined) return '';
  const [read] = addressparser(entry.text);
  if (read?.group !== undefined) return '';
  const written = read?.address || (findIn(outOfQuotes(entry), ONE_MEANT)?.address ?? '');
  const meant = NO_ADDRESS.test(written) ? written : addressparser(written)[0]?.address ?? '';
  return meant.replace(/^'(.*)'$/, '$1');
}
