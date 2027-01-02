import { stderr, tryCatch, type Result } from 'stderr-lib';
import { createNodemailerTransport, readRecipients, readSender, RefusedError, refusedMail, type SmtpTransport as ConnectorSmtpTransport } from '@galvanigraph/connectors';
import { loadCa } from './connector-tls-resolver.js';
import { SettingsService } from './settings.service.js';
import logger from '../lib/logger.js';

export interface SmtpConfig {
  readonly host: string;
  readonly port: number;
  readonly secure: boolean;
  readonly requireTls: boolean;
  /** PEM of the CA to trust in place of those that come with Node. */
  readonly ca?: string;
  readonly from: string;
  readonly authUser: string;
  readonly authPass: string;
}

export type SmtpTransport = ConnectorSmtpTransport;

export type TransportFactory = (config: SmtpConfig) => SmtpTransport;

/** The builder sends auth only when a user is set, and the password never goes out before TLS (D-332). */
function defaultTransportFactory(config: SmtpConfig): SmtpTransport {
  return createNodemailerTransport({
    host: config.host,
    port: config.port,
    secure: config.secure,
    requireTLS: config.requireTls || (config.authUser !== '' && !config.secure),
    ca: config.ca,
    auth: { user: config.authUser, pass: config.authPass },
  });
}

let transportFactory: TransportFactory = defaultTransportFactory;

/** Tests only. */
export function setTransportFactory(factory: TransportFactory): void {
  transportFactory = factory;
}

/** Tests only. */
export function resetTransportFactory(): void {
  transportFactory = defaultTransportFactory;
}

const SMTP_KEYS = ['smtp.host', 'smtp.port', 'smtp.secure', 'smtp.require_tls', 'smtp.ca_cert_id', 'smtp.from', 'smtp.auth_user', 'smtp.auth_pass'] as const;

type SmtpKey = (typeof SMTP_KEYS)[number];

/** In one read, so a password is never paired with the host of a later save. */
async function readSmtpSettings(): Promise<(key: SmtpKey) => string> {
  const result = await SettingsService.getStoredValues(SMTP_KEYS);
  if (!result.ok) throw new Error(`Failed to read the SMTP settings: ${result.error.message}`, { cause: result.error });
  return (key) => result.value.get(key) ?? '';
}

/** Any other text fails the email: read as off, it would send without TLS. */
function asSwitch(key: SmtpKey, value: string): boolean {
  if (value !== '' && value !== 'true' && value !== 'false') throw new Error(`${key} must be true or false`);
  return value === 'true';
}

/** A certificate that is gone fails the email: without it, a server of any public CA would do. */
async function trustedCa(id: string): Promise<{ readonly ca?: string }> {
  if (id === '') return {};
  const ca = await tryCatch(loadCa(id));
  if (!ca.ok) throw new Error(`The CA certificate in the email settings (smtp.ca_cert_id): ${ca.error.message}`, { cause: ca.error });
  return { ca: ca.value };
}

/** Why some recipients got nothing, or null when all of them got the email. */
function leftOut(rejected: readonly string[], unread: readonly string[]): string | null {
  const reasons = [
    ...(rejected.length > 0 ? [`The mail server refused ${rejected.join(', ')}`] : []),
    ...(unread.length > 0 ? [`These recipients cannot be read as an address: ${unread.join(', ')}`] : []),
  ];
  return reasons.length > 0 ? reasons.join('. ') : null;
}

export class EmailService {
  static async getSmtpConfig(): Promise<Result<SmtpConfig>> {
    return tryCatch(async () => {
      const read = await readSmtpSettings();
      const host = read('smtp.host');
      if (!host) throw new Error('SMTP host is not configured');
      const from = readSender(read('smtp.from'));
      if (from === null) throw new Error('The From address in the email settings (smtp.from) must be one email address');
      const port = read('smtp.port');

      return {
        host,
        port: port ? Number(port) : 587,
        secure: asSwitch('smtp.secure', read('smtp.secure')),
        requireTls: asSwitch('smtp.require_tls', read('smtp.require_tls')),
        ...(await trustedCa(read('smtp.ca_cert_id'))),
        from,
        authUser: read('smtp.auth_user'),
        authPass: read('smtp.auth_pass'),
      };
    });
  }

  /** Fails with a {@link RefusedError} where another try would be refused too, or would send the email twice to some. */
  static async sendMail(
    to: readonly string[],
    subject: string,
    body: string,
    signal?: AbortSignal,
  ): Promise<Result<void>> {
    return tryCatch(async () => {
      const configResult = await EmailService.getSmtpConfig();
      if (!configResult.ok) {
        throw new Error(`SMTP config error: ${configResult.error.message}`, { cause: configResult.error });
      }

      const config = configResult.value;
      const read = to.map((recipient) => readRecipients(recipient));
      const [readable, unread] = [read.flatMap((entry) => entry.readable), read.flatMap((entry) => entry.unread)];
      if (readable.length === 0) throw new RefusedError(`${leftOut([], unread) ?? 'The email has no recipient'}. Nothing was sent`);
      const transport = transportFactory(config);
      try {
        const { rejected } = await transport.sendMail({ from: config.from, to: readable, subject, text: body, ...(signal && { signal }) })
          .catch((err: unknown) => {
            // With the server's own text: its reader is who set the alert up, and there is no response to put it in.
            throw refusedMail(err) === null ? err : new RefusedError(stderr(err).message, { cause: err });
          });
        const reason = leftOut(rejected, unread);
        if (reason !== null) throw new RefusedError(`${reason}. The other recipients got the email, so it is not sent again`);
        logger.info({ to }, 'Alert email sent');
      } finally {
        transport.close();
      }
    });
  }
}
