import { tryCatch, type Result } from '@galvanigraph/core-util';
import { fillAddress } from '../address.js';
import { attemptSend, RefusedError, UnsendableError, variableNames, type DestinationConnectorRuntime, type ConnectorMessage, type ConnectorResponse } from '../base.js';
import { createRequire } from 'node:module';
import { substituteTemplate, templateVariables } from '../message-template.js';
import { withTimeoutSignal } from '../timeout.js';
import { RecipientLog, type RecipientReplies } from './recipient-replies.js';
import { readRecipients, readSender, type Recipients } from './recipients.js';

// The package is ESM, so a bare `require` is undefined at runtime (vitest
// injects one, which hid this). Load the CJS client library through createRequire.
const require = createRequire(import.meta.url);

const SEND_TIMEOUT_MS = 30_000;

export interface SmtpDispatcherConfig {
  readonly host: string;
  readonly port: number;
  readonly secure: boolean;
  /** STARTTLS before authenticating, so credentials never cross a plaintext connection. */
  readonly requireTLS: boolean;
  /** PEM of the CA to trust in place of those that come with Node. */
  readonly ca?: string | undefined;
  /** Omitted for an anonymous relay. */
  readonly auth?: SmtpAuth | undefined;
  readonly from: string;
  readonly to: string;
  readonly cc: string;
  readonly bcc: string;
  readonly subject: string;
  readonly bodyTemplate: string;
  readonly contentType: 'text/plain' | 'text/html';
  readonly attachContent: boolean;
  /** Mirth's config-driven model: content is a template string, not a reference into the message attachment table. */
  readonly attachments?: readonly SmtpAttachment[] | undefined;
}

export interface SmtpAuth {
  readonly user: string;
  readonly pass: string;
}

export type SmtpTransportConfig = Pick<SmtpDispatcherConfig, 'host' | 'port' | 'secure' | 'requireTLS' | 'ca' | 'auth'>;

export interface SmtpTransport {
  sendMail(options: SmtpMailOptions): Promise<SmtpSendResult>;
  close(): void;
}

export interface SmtpMailOptions {
  readonly from: string;
  /** One recipient each, as nodemailer reads each by itself then. */
  readonly to: readonly string[];
  readonly cc?: readonly string[];
  readonly bcc?: readonly string[];
  readonly subject: string;
  readonly text?: string;
  readonly html?: string;
  readonly attachments?: readonly SmtpMailAttachment[];
  /** Ends the send and closes its connection. */
  readonly signal?: AbortSignal;
}

export interface SmtpAttachment {
  readonly filename: string;
  readonly content: string;
  readonly mimeType?: string | undefined;
}

export interface SmtpMailAttachment {
  readonly filename: string;
  readonly content: string;
  readonly contentType?: string;
}

export interface SmtpSendResult {
  readonly messageId: string;
  readonly accepted: readonly string[];
  readonly rejected: readonly string[];
}

export type TransportFactory = (config: SmtpDispatcherConfig) => SmtpTransport;

/**
 * nodemailer fails a send whose every recipient was refused with `EENVELOPE`, whose text quotes the server's reply,
 * which often holds the address. Nobody got it, so the ERROR is not final; the addresses go only into the response.
 */
function allRefused(err: unknown, unread: readonly string[]): ConnectorResponse | null {
  if (!(err instanceof Error) || (err as { code?: unknown }).code !== 'EENVELOPE') return null;
  const rejected = (err as { rejected?: unknown }).rejected;
  if (!Array.isArray(rejected) || !rejected.every((address) => typeof address === 'string')) return null;
  return {
    status: 'ERROR',
    content: `accepted=, rejected=${rejected.join(', ')}${unreadPart(unread)}`,
    errorMessage: `The mail server refused all ${String(rejected.length)} recipients${unread.length > 0 ? `, and ${String(unread.length)} more cannot be read as an address` : ''}; the response names each`,
  };
}

/** Whether nodemailer itself refused the sender or every recipient, as it does for a domain that cannot be one, before it connected. */
function isRefusedUnsent(err: unknown): boolean {
  return err instanceof Error && 'code' in err && err.code === 'EENVELOPE' && 'command' in err && err.command === 'API';
}

/** Steps of the message itself; a refused greeting or login comes before them. {@link allRefused} has the recipients. */
const MESSAGE_COMMANDS: readonly unknown[] = ['MAIL FROM', 'DATA'];
/** Below it, a reply says that the server cannot take an email now, as for a full disk, and nothing of this one. */
const FIRST_PERMANENT_REPLY = 500;
const LOGIN_REQUIRED = 530;

/** The mail server's answer that it does not take this message, or null for any other failure. */
export function refusedMail(err: unknown): RefusedError | null {
  if (!(err instanceof Error) || !('responseCode' in err) || !('command' in err)) return null;
  const { responseCode, command, response }: SendFailure = err;
  if (typeof responseCode !== 'number' || responseCode < FIRST_PERMANENT_REPLY || responseCode === LOGIN_REQUIRED || !MESSAGE_COMMANDS.includes(command)) return null;
  const what = command === 'DATA' ? 'email' : 'sender';
  return new RefusedError(`The mail server refused the ${what} (${String(responseCode)}); the response has its answer`, {
    cause: err, answer: typeof response === 'string' ? response : '',
  });
}

/** Who of so many recipients got nothing, and why. */
function leftOut(rejected: number, unread: number, total: number): string {
  if (unread === 0) return `The mail server refused ${String(rejected)} of ${String(total)} recipients`;
  const cannotBeRead = `${String(unread)} of ${String(total)} recipients cannot be read as an address`;
  return rejected === 0 ? cannotBeRead : `${cannotBeRead}, and the mail server refused ${String(rejected)}`;
}

function unreadPart(unread: readonly string[]): string {
  return unread.length > 0 ? `, unread=${unread.join(', ')}` : '';
}

/** The error of a send as {@link createNodemailerTransport} rejects with it. */
interface SendFailure extends Error {
  readonly command?: unknown;
  readonly responseCode?: unknown;
  readonly response?: unknown;
  readonly recipientReplies?: RecipientReplies;
}

/**
 * The server refused some recipients and then the email itself, so nobody got it; null for any other failure. Its reply
 * can quote an address, so the error has only the code. It is no more final than the refusal of an email alone.
 */
function refusedAfterRecipients(err: unknown, unread: readonly string[]): ConnectorResponse | null {
  if (!(err instanceof Error)) return null;
  const { command, responseCode, response, recipientReplies: replies }: SendFailure = err;
  if (command !== 'DATA' || typeof responseCode !== 'number' || replies === undefined) return null;
  if (replies.refused.length + unread.length === 0) return null;
  return {
    status: 'ERROR',
    content: `accepted=, rejected=${replies.refused.join(', ')}${unreadPart(unread)}, reply=${String(response)}`,
    errorMessage: `${leftOut(replies.refused.length, unread.length, replies.asked + unread.length)}. `
      + `The server then refused the email itself (${String(responseCode)}), so nobody got it; the response names each`,
  };
}

/**
 * Some recipients got the email: a resend would mail them again, so the ERROR is final (D-398). The addresses
 * go only into the response, which is stored with the message as its content is: the error text also reaches
 * alerts and the log.
 */
function partlySent(result: SmtpSendResult, unread: readonly string[]): ConnectorResponse {
  const total = result.accepted.length + result.rejected.length + unread.length;
  return {
    status: 'ERROR',
    content: `messageId=${result.messageId}, accepted=${result.accepted.join(', ')}, rejected=${result.rejected.join(', ')}${unreadPart(unread)}`,
    errorMessage: `${leftOut(result.rejected.length, unread.length, total)}. `
      + 'The others got the email, so it is not sent again; the response names each',
    final: true,
  };
}

/** What the email gets as recipients: a group that names nobody still stands in its header. */
function addressed({ readable, nobody }: Recipients): readonly string[] {
  return [...readable, ...nobody];
}

function nobodyToSendTo(unread: readonly string[]): ConnectorResponse {
  if (unread.length === 0) throw new UnsendableError('The email has no recipient, so nothing was sent');
  return {
    status: 'ERROR',
    content: `accepted=, rejected=${unreadPart(unread)}`,
    errorMessage: 'No recipient can be read as an address, so nothing was sent; the response names each',
    final: true,
  };
}

function nobodyToSendAs(from: string): ConnectorResponse {
  return {
    status: 'ERROR',
    content: `from=${from}`,
    errorMessage: 'The sender cannot be read as one address, so nothing was sent; the response names it',
    final: true,
  };
}

export class SmtpDispatcher implements DestinationConnectorRuntime {
  private readonly config: SmtpDispatcherConfig;
  private readonly createTransport: TransportFactory;
  private started = false;

  constructor(config: SmtpDispatcherConfig, createTransport?: TransportFactory) {
    this.config = config;
    this.createTransport = createTransport ?? defaultTransportFactory;
  }

  async onDeploy(): Promise<Result<void>> {
    return tryCatch(async () => {
      if (!this.config.host) throw new Error('SMTP host is required');
      if (!this.config.from) throw new Error('From address is required');
      if (!this.config.to) throw new Error('To address is required');
      if (this.config.port < 1 || this.config.port > 65535) {
        throw new Error('Port must be between 1 and 65535');
      }
    });
  }

  async onStart(): Promise<Result<void>> {
    return tryCatch(async () => {
      this.started = true;
    });
  }

  variablesUsed(): readonly string[] {
    const { from, to, cc, bcc, subject, bodyTemplate, attachments = [] } = this.config;
    const inTemplates = templateVariables([subject, bodyTemplate, ...attachments.flatMap((a) => [a.filename, a.content])]);
    return [...new Set([...variableNames([from, to, cc, bcc]), ...inTemplates])];
  }

  async send(message: ConnectorMessage, signal: AbortSignal): Promise<Result<ConnectorResponse>> {
    return attemptSend(async () => {
      if (!this.started) throw new Error('Dispatcher not started');
      if (signal.aborted) throw new Error('Send aborted');

      const subject = substituteTemplate(this.config.subject, message.content, message);
      const body = substituteTemplate(this.config.bodyTemplate, message.content, message);
      const attachments = this.buildAttachments(message);

      const from = fillAddress(this.config.from, message);
      const sender = readSender(from);
      if (sender === null) return nobodyToSendAs(from);
      const read = (list: string): Recipients => readRecipients(fillAddress(list, message));
      const [to, cc, bcc] = [read(this.config.to), read(this.config.cc), read(this.config.bcc)] as const;
      const unread = [to, cc, bcc].flatMap((list) => list.unread);
      if ([to, cc, bcc].every((list) => list.readable.length === 0)) return nobodyToSendTo(unread);

      const mailOptions: SmtpMailOptions = {
        from: sender,
        to: addressed(to),
        ...(addressed(cc).length > 0 ? { cc: addressed(cc) } : {}),
        ...(addressed(bcc).length > 0 ? { bcc: addressed(bcc) } : {}),
        subject,
        ...(this.config.contentType === 'text/html' ? { html: body } : { text: body }),
        ...(attachments.length > 0 ? { attachments } : {}),
      };

      const transport = this.createTransport(this.config);
      try {
        // nodemailer sendMail has no AbortSignal support, so race it against the
        // caller's signal and a hard timeout.
        const result = await withTimeoutSignal(
          transport.sendMail(mailOptions), SEND_TIMEOUT_MS, 'SMTP sendMail', signal,
        ).catch((err: unknown) => {
          if (isRefusedUnsent(err)) throw new UnsendableError('No email can be sent from the sender, or to any recipient, as the address is written, so nothing was sent');
          const refused = allRefused(err, unread) ?? refusedAfterRecipients(err, unread);
          if (refused === null) throw refusedMail(err) ?? err;
          return refused;
        });
        if ('status' in result) return result;
        const accepted = result.accepted.length;
        const rejected = result.rejected.length;
        // Every recipient rejected = nothing delivered. Reporting SENT here would
        // silently lose the message (e.g. an alert/result email the server refused).
        if (accepted === 0) {
          return {
            status: 'ERROR' as const,
            content: `SMTP delivery failed: all ${String(rejected)} recipient(s) rejected (messageId=${String(result.messageId)})${unreadPart(unread)}`,
            errorMessage: 'All recipients rejected',
          };
        }
        if (rejected + unread.length > 0) return partlySent(result, unread);
        return {
          status: 'SENT' as const,
          content: `messageId=${result.messageId}, accepted=${String(accepted)}, rejected=${String(rejected)}`,
        };
      } finally {
        transport.close();
      }
    });
  }

  private buildAttachments(message: ConnectorMessage): readonly SmtpMailAttachment[] {
    const result: SmtpMailAttachment[] = [];
    if (this.config.attachContent) {
      result.push({ filename: 'message.txt', content: message.content });
    }
    for (const att of this.config.attachments ?? []) {
      result.push({
        filename: substituteTemplate(att.filename, message.content, message),
        content: substituteTemplate(att.content, message.content, message),
        ...(att.mimeType ? { contentType: att.mimeType } : {}),
      });
    }
    return result;
  }

  async onStop(): Promise<Result<void>> {
    return tryCatch(async () => {
      this.started = false;
    });
  }

  async onHalt(): Promise<Result<void>> {
    return tryCatch(async () => {
      this.started = false;
    });
  }

  async onUndeploy(): Promise<Result<void>> {
    return tryCatch(async () => {
      this.started = false;
    });
  }
}

export function buildNodemailerOptions(config: SmtpTransportConfig): Record<string, unknown> {
  const hasCreds = !!config.auth && !!config.auth.user;
  return {
    host: config.host,
    port: config.port,
    secure: config.secure,
    requireTLS: config.requireTLS,
    ...(config.ca ? { tls: { ca: config.ca } } : {}),
    ...(hasCreds ? { auth: { user: config.auth!.user, pass: config.auth!.pass } } : {}),
  };
}

/** For one email: what it knows of the recipients is of all it sent. */
export function createNodemailerTransport(config: SmtpTransportConfig): SmtpTransport {
  const nodemailer = require('nodemailer') as { createTransport: (opts: Record<string, unknown>) => { sendMail: (opts: SmtpMailOptions) => Promise<SmtpSendResult>; close: () => void } };
  const log = new RecipientLog();
  const transporter = nodemailer.createTransport({ ...buildNodemailerOptions(config), logger: log, transactionLog: true });
  return {
    sendMail: (options) => transporter.sendMail(options).catch((err: unknown) => {
      throw err instanceof Error ? Object.assign(err, { recipientReplies: log.replies() }) : err;
    }),
    close: () => transporter.close(),
  };
}

function defaultTransportFactory(config: SmtpDispatcherConfig): SmtpTransport {
  return createNodemailerTransport(config);
}
