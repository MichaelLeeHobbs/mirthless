import addressparser from 'nodemailer/lib/addressparser';

export interface Recipients {
  readonly readable: readonly string[];
  /** As written: none of them is an address, and nodemailer leaves such a one out of an email without a word (#822). */
  readonly unread: readonly string[];
}

interface Entry {
  readonly text: string;
  readonly endedBy: string;
  /** A quote or comment without its end, or a second `<...>`, hides the address after it. */
  readonly hidesText: boolean;
}

class EntryScanner {
  readonly entries: Entry[] = [];
  private start = 0;
  private quote = false;
  private comments = 0;
  private angleClosed = false;
  private secondAngle = false;

  constructor(private readonly list: string) {}

  scan(): readonly Entry[] {
    for (let at = 0; at < this.list.length; at += 1) {
      const char = this.list.charAt(at);
      const inText = this.quote || this.comments > 0;
      if (inText && char === '\\') at += 1;
      else if (inText) this.readInText(char);
      else this.readOutside(char, at);
    }
    this.end(this.list.length, '');
    return this.entries;
  }

  private readInText(char: string): void {
    if (this.quote) this.quote = char !== '"';
    else if (char === '(') this.comments += 1;
    else if (char === ')') this.comments -= 1;
  }

  private readOutside(char: string, at: number): void {
    if (char === '"') this.quote = true;
    else if (char === '(') this.comments = 1;
    else if (char === '>') this.angleClosed = true;
    else if (char === '<') this.secondAngle ||= this.angleClosed;
    else if (char === ',' || char === ';') this.end(at, char);
  }

  private end(at: number, endedBy: string): void {
    const text = this.list.slice(this.start, at).trim();
    const hidesText = this.quote || this.comments > 0 || this.secondAngle;
    if (text !== '') this.entries.push({ text, endedBy, hidesText });
    this.start = at + 1;
    this.angleClosed = false;
    this.secondAngle = false;
  }
}

function isReadable({ text, endedBy, hidesText }: Entry): boolean {
  if (hidesText) return false;
  const parsed = addressparser(text);
  const mailboxes = parsed.flatMap((entry) => entry.group ?? [entry]);
  // `undisclosed-recipients:;` names nobody on purpose. `lab:` does not.
  if (mailboxes.length === 0) return parsed.length > 0 && endedBy === ';';
  return mailboxes.every(({ address }) => address !== undefined && address.trim() !== '');
}

/**
 * The recipients of an address list, each read by itself: in the whole list nodemailer takes one that is no address
 * for the start of the next one's name. So a name with a comma in it needs its quotes.
 */
export function readRecipients(list: string): Recipients {
  const entries = new EntryScanner(list).scan();
  return {
    readable: entries.filter((entry) => isReadable(entry)).map(({ text }) => text),
    unread: entries.filter((entry) => !isReadable(entry)).map(({ text }) => text),
  };
}
