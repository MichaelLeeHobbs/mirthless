/** How an Email source reaches its mail server, over IMAP and over POP3. */
export interface MailServerOptions {
  readonly host: string;
  readonly port: number;
  /** TLS from the start. */
  readonly secure: boolean;
  /** STARTTLS before the login, so the password never crosses a plaintext connection. */
  readonly requireTLS: boolean;
  /** PEM of the CA to trust in place of those that come with Node. */
  readonly ca?: string | undefined;
  readonly username: string;
  readonly password: string;
}
