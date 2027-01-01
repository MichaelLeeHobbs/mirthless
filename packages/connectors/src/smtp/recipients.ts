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
/** In a mask. The name may be any text: a sender names one mailbox, so nobody is left out. */
const ONE_SENDER = /^(?:[^<>:]*<\s*(?<bracketed>[^\s<>]+)\s*>[^<>:]*|\s*(?<bare>[^\s<>:[]+(?:\[[^\s<>]*\])?))$/;
/** In a mask, `lab@x.com Lab`: no sender of ours, but one that an email may come from. */
const NAME_AFTER = /^\s*(?<bare>[^\s<>:@[]+@[^\s<>:@]+)\s[^<>:@]*$/;
/** nodemailer also takes `lab`, `lab@` and `@x.com` in angle brackets or beside a name, and mails to or as those. */
const WHOLE_ADDRESS = /^[^@]+@[^@]+$/;
const EMPTY_GROUP = /^[^<>@:]+:$/;
/** A line break that does not fold the line, so what is before and after it are two things. */
const LINE_END = /[\r\n](?![\t\n\r ])/;

/** The one address an entry holds, as a mask, or null when it holds none or more than that. */
function onlyAddress(mask: string): string | null {
  const { name = '', bracketed, bare } = ONE_ADDRESS.exec(mask)?.groups ?? {};
  const address = bracketed ?? bare;
  if (address === undefined || !WHOLE_ADDRESS.test(address) || LINE_END.test(mask)) return null;
  // `good@x.com Bob <bob@x.com>` is two recipients. `bob@x.com <bob@x.com>` is one.
  return name.includes('@') && name.trim().toLowerCase() !== address.toLowerCase() ? null : address;
}

function withoutQuotes(text: string): string {
  return text.replaceAll(/["\\]/g, '');
}

/** What the entry has where its mask has the `address`. */
function writtenAddress({ text, mask }: Entry, address: string): string {
  const at = mask.lastIndexOf(address);
  return text.slice(at, at + address.length);
}

/** Whether nodemailer mails to or as the address `written` in `text`, and to nobody else. */
function isMailedAsWritten(text: string, written: string): boolean {
  const mailed = addressparser(text, { flatten: true }).map((mailbox) => withoutQuotes(mailbox.address));
  return mailed.length === 1 && mailed[0] === withoutQuotes(written);
}

/** The text beside `<address>`, before or after it, without its comments. */
function nameBeside({ text, mask }: Entry): string {
  const uncommented = mask.split('').map((char, at) => (char === ' ' ? ' ' : text.charAt(at))).join('');
  const beside = `${uncommented.slice(0, mask.indexOf('<'))} ${uncommented.slice(mask.indexOf('>') + 1)}`;
  return withoutQuotes(beside).replaceAll(/\s+/g, ' ').trim();
}

function kindOf(entry: Entry): keyof Recipients {
  const { mask, endedBy, open } = entry;
  const trimmed = mask.trim();
  if (open) return 'unread';
  if (EMPTY_GROUP.test(trimmed)) return endedBy === ';' ? 'nobody' : 'unread';
  const address = onlyAddress(trimmed);
  return address !== null && isMailedAsWritten(entry.text, writtenAddress(entry, address)) ? 'readable' : 'unread';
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

/**
 * A sender that nodemailer mails as written, or null: without one it refuses the email or sends it as a bounce (#869).
 * A name that it takes only in quotes, as the one in `Lab @ Night <lab@x.com>`, gets them.
 */
export function readSender(from: string): string | null {
  const [entry, ...others] = new EntryScanner(from).scan();
  if (entry === undefined || others.length > 0 || entry.open) return null;
  const mask = entry.mask.trim();
  const { bracketed, bare } = ONE_SENDER.exec(mask)?.groups ?? {};
  const address = bracketed ?? bare;
  if (address === undefined || !WHOLE_ADDRESS.test(address) || LINE_END.test(mask)) return null;
  const written = writtenAddress(entry, address);
  if (isMailedAsWritten(entry.text, written)) return entry.text.trim();
  const quoted = `"${nameBeside(entry)}" <${written}>`;
  return bracketed !== undefined && isMailedAsWritten(quoted, written) ? quoted : null;
}

/**
 * The address of the first mailbox in the field of an email that came in, or none. nodemailer reads none beside a name
 * that should have quotes, as in `jane@home.org <noreply@x.com>`, which many systems send.
 */
export function firstAddress(field: string): string {
  const [first] = addressparser(field);
  if (first === undefined || first.group !== undefined || first.address !== '') return first?.address ?? '';
  const [entry] = new EntryScanner(field).scan();
  if (entry === undefined || entry.open) return '';
  const { bracketed, bare } = (ONE_SENDER.exec(entry.mask) ?? NAME_AFTER.exec(entry.mask))?.groups ?? {};
  const address = bracketed ?? bare;
  if (address === undefined || !WHOLE_ADDRESS.test(address)) return '';
  const written = writtenAddress(entry, address);
  return isMailedAsWritten(written, written) ? written : '';
}
