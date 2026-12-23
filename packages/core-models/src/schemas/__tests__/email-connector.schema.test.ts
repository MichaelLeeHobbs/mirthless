import { describe, it, expect } from 'vitest';
import { emailSourcePropertiesSchema } from '../email-connector.schema.js';

// EMAIL_SOURCE_DEFAULTS since #823, with the login filled.
const SAVED = {
  host: 'imap.example', port: 993, secure: true, requireTLS: false, username: 'lab', password: 'p', protocol: 'IMAP', folder: 'INBOX',
  pollingIntervalMs: 60000, postAction: 'MARK_READ', moveToFolder: '', subjectFilter: '',
};

describe('emailSourcePropertiesSchema', () => {
  it('accepts what the editor saves, as it is', () => {
    expect(emailSourcePropertiesSchema.parse(SAVED)).toEqual(SAVED);
  });

  it('needs host, username and password, and fills the rest', () => {
    expect(emailSourcePropertiesSchema.parse({ host: 'imap.example', username: 'lab', password: 'p', processBatch: true })).toEqual({ ...SAVED, processBatch: true });
  });

  it.each([
    ['host', ''],
    ['username', ' '],
    ['password', ''],
    ['port', 0],
    ['secure', 'true'],
    ['requireTLS', 'true'],
    ['tls', true],
    ['tls', { rejectUnauthorized: false }],
    ['protocol', 'SMTP'],
    ['folder', ''],
    ['pollingIntervalMs', 999],
    ['pollingIntervalMs', 2_147_483_648],
    ['postAction', 'ARCHIVE'],
    ['mailbox', 'INBOX'],
  ])('rejects %s = %j, naming the key', (key, value) => {
    const result = emailSourcePropertiesSchema.safeParse({ ...SAVED, [key]: value });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(JSON.stringify(result.error.issues)).toContain(key);
  });

  it.each([true, false, 'yes'])('drops includeAttachments = %j, which the editor saved and nothing read', (includeAttachments) => {
    expect(emailSourcePropertiesSchema.parse({ ...SAVED, includeAttachments })).toEqual(SAVED);
  });

  it.each([{ caCertId: 'ca' }, { caCertId: '' }, null])('takes the CA of the mail server: %j', (tls) => {
    expect(emailSourcePropertiesSchema.parse({ ...SAVED, tls })).toEqual({ ...SAVED, tls });
  });

  it('takes POP3 with DELETE, on its own port unless another is given', () => {
    const pop3 = { host: 'pop.example', username: 'lab', password: 'p', protocol: 'POP3', postAction: 'DELETE' };
    expect(emailSourcePropertiesSchema.parse(pop3)).toMatchObject({ protocol: 'POP3', port: 995, folder: 'INBOX' });
    expect(emailSourcePropertiesSchema.parse({ ...pop3, port: 110, folder: 'Inbox' })).toMatchObject({ port: 110 });
  });

  it.each([
    ['postAction', { postAction: 'MARK_READ' }],
    ['postAction', { postAction: 'MOVE', moveToFolder: 'Done' }],
    ['postAction', { postAction: undefined }],
    ['folder', { folder: 'Results' }],
  ])('refuses what POP3 cannot do, naming %s: %j', (key, settings) => {
    const result = emailSourcePropertiesSchema.safeParse({ ...SAVED, protocol: 'POP3', postAction: 'DELETE', ...settings });
    expect(result.success ? [] : result.error.issues.map((i) => i.path)).toEqual([[key]]);
  });

  it('needs a move-to folder when the post action is MOVE', () => {
    const result = emailSourcePropertiesSchema.safeParse({ ...SAVED, postAction: 'MOVE' });
    expect(result.success ? [] : result.error.issues.map((i) => i.path)).toEqual([['moveToFolder']]);
  });
});
