export {
  SmtpDispatcher,
  refusedMail,
  substituteTemplate,
  buildNodemailerOptions,
  createNodemailerTransport,
  type SmtpDispatcherConfig,
  type SmtpAuth,
  type SmtpTransportConfig,
  type SmtpTransport,
  type SmtpMailOptions,
  type SmtpSendResult,
  type SmtpAttachment,
  type TransportFactory,
} from './smtp-dispatcher.js';
export { readRecipients, readSender } from './recipients.js';
