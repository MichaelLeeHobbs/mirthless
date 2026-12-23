import addressparser from 'nodemailer/lib/addressparser';

export interface Recipients {
  readonly readable: readonly string[];
  /** As written. nodemailer leaves the address in one of these out of an email without a word (#822). */
  readonly unread: readonly string[];
  /** Groups that name nobody on purpose, as `undisclosed-recipients:;` does. Only the header of the email shows them. */
  readonly nobody: readonly string[];
}

interface Entry {
  readonly text: string;
  /** `text` at the same length, with quoted text as `q` and comments as spaces: neither can hold a recipient. */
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
    else this.mask += this.comments > 0 ? ' ' : char;
  }

  private end(at: number, endedBy: string): void {
    const text = this.list.slice(this.start, at);
    if (text.trim() !== '') this.entries.push({ text, mask: this.mask, endedBy, open: this.quote || this.comments > 0 });
    this.start = at + 1;
    this.mask = '';
  }
}

/** In a mask: `lab@x.com`, `Lab <lab@x.com>`, and either as the first of a group, `Ward: lab@x.com`. */
const ONE_ADDRESS = /^(?:[^<>@:]*:)?(?:(?<name>[^<>:]*)<\s*(?<bracketed>[^\s<>]+)\s*>|\s*(?<bare>[^\s<>:[]+(?:\[[^\s<>]*\])?))$/;
const EMPTY_GROUP = /^[^<>@:]+:$/;
/** A line break that does not fold the line, so what is before and after it are two things. */
const LINE_END = /[\r\n](?![\t\n\r ])/;

/** The one address an entry holds, as a mask, or null when it holds none or more than that. */
function onlyAddress(mask: string): string | null {
  const { name = '', bracketed, bare } = ONE_ADDRESS.exec(mask)?.groups ?? {};
  const address = bracketed ?? bare;
  if (address === undefined || LINE_END.test(mask)) return null;
  // `good@x.com Bob <bob@x.com>` is two recipients. `bob@x.com <bob@x.com>` is one.
  return name.includes('@') && name.trim().toLowerCase() !== address.toLowerCase() ? null : address;
}

function withoutQuotes(text: string): string {
  return text.replaceAll(/["\\]/g, '');
}

function kindOf({ text, mask, endedBy, open }: Entry): keyof Recipients {
  const trimmed = mask.trim();
  if (open) return 'unread';
  if (EMPTY_GROUP.test(trimmed)) return endedBy === ';' ? 'nobody' : 'unread';
  const address = onlyAddress(trimmed);
  if (address === null) return 'unread';
  const at = mask.lastIndexOf(address);
  const written = withoutQuotes(text.slice(at, at + address.length));
  const mailed = addressparser(text, { flatten: true }).map((mailbox) => withoutQuotes(mailbox.address));
  return mailed.length === 1 && mailed[0] === written ? 'readable' : 'unread';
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

/** A sender that nodemailer mails as written, or null: without one it sends as `MAIL FROM:<>`, a bounce (#869). */
export function readSender(from: string): string | null {
  const { readable, unread, nobody } = readRecipients(from);
  return unread.length + nobody.length === 0 && readable.length === 1 ? readable[0] ?? null : null;
}
