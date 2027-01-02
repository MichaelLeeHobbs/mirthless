/** What the mail server answered to each recipient of an email it then refused: nodemailer's error leaves that out. */
export interface RecipientReplies {
  readonly asked: number;
  readonly refused: readonly string[];
}

interface LogEntry {
  readonly tnx?: unknown;
}

/** A logger for nodemailer's `transactionLog`, which has each command and each reply but not the email itself. It keeps the recipients only. */
export class RecipientLog {
  /** For each command without its reply yet, in their order: the recipient it names, if it names one. */
  private readonly unanswered: (string | null)[] = [];
  private asked = 0;
  private readonly refused: string[] = [];

  readonly info = (): void => undefined;
  readonly warn = this.info;
  readonly error = this.info;

  readonly debug = ({ tnx }: LogEntry, line: unknown): void => {
    if (typeof line !== 'string') return;
    if (tnx === 'client') this.command(line);
    else if (tnx === 'server') this.reply(line);
  };

  replies(): RecipientReplies {
    return { asked: this.asked, refused: [...this.refused] };
  }

  private command(line: string): void {
    // Every command before this one has its reply, and the greeting had no command.
    if (line.startsWith('MAIL FROM:')) this.unanswered.length = 0;
    this.unanswered.push(/^RCPT TO:<(.*)>/.exec(line)?.[1] ?? null);
  }

  private reply(line: string): void {
    const recipient = this.unanswered.shift() ?? null;
    if (recipient === null) return;
    this.asked += 1;
    if (!line.startsWith('2')) this.refused.push(recipient);
  }
}
