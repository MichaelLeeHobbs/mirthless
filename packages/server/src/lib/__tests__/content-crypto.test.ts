import { describe, it, expect, vi, beforeEach } from 'vitest';

const cfg: { CONTENT_ENCRYPTION_KEY: string | undefined } = {
  CONTENT_ENCRYPTION_KEY: 'a'.repeat(64),
};

vi.mock('../../config/index.js', () => ({ config: cfg }));

const {
  encryptContent,
  decryptContent,
  storedText,
  isContentEncryptionConfigured,
} = await import('../content-crypto.js');
const { mapErrorToStatus } = await import('../controller-helpers.js');

beforeEach(() => {
  cfg.CONTENT_ENCRYPTION_KEY = 'a'.repeat(64);
});

describe('content-crypto', () => {
  it('round-trips plaintext through encrypt/decrypt', () => {
    const plaintext = 'MSH|^~\\&|LAB|HOSPITAL|patient PHI here';
    const enc = encryptContent(plaintext);
    expect(enc.ok).toBe(true);
    if (!enc.ok) return;

    expect(enc.value).toMatch(/^enc:v1:/);
    expect(enc.value).not.toContain('patient PHI');

    const dec = decryptContent(enc.value);
    expect(dec.ok).toBe(true);
    if (!dec.ok) return;
    expect(dec.value).toBe(plaintext);
  });

  it('produces a different ciphertext each time (random IV)', () => {
    const a = encryptContent('same');
    const b = encryptContent('same');
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(a.value).not.toBe(b.value);
  });

  it('reports whether encryption is configured', () => {
    expect(isContentEncryptionConfigured()).toBe(true);
    cfg.CONTENT_ENCRYPTION_KEY = undefined;
    expect(isContentEncryptionConfigured()).toBe(false);
  });

  it('fails to encrypt when no key is configured', () => {
    cfg.CONTENT_ENCRYPTION_KEY = undefined;
    const result = encryptContent('x');
    expect(result.ok).toBe(false);
  });

  it('fails to decrypt a value that is not an envelope', () => {
    const result = decryptContent('plainish');
    expect(result.ok).toBe(false);
  });

  it('fails to decrypt a tampered envelope (auth tag mismatch)', () => {
    const enc = encryptContent('secret');
    expect(enc.ok).toBe(true);
    if (!enc.ok) return;
    const tampered = enc.value.slice(0, -4) + (enc.value.endsWith('AAAA') ? 'BBBB' : 'AAAA');
    const result = decryptContent(tampered);
    expect(result.ok).toBe(false);
  });

  // Callers decrypt stored data, so a bad envelope is a server fault, never a client error.
  it.each([
    ['not an envelope', 'plainish'],
    ['a truncated envelope', 'enc:v1:AAAA'],
  ])('reports %s as an internal error (HTTP 500), not bad input', (_what, value) => {
    const result = decryptContent(value);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(mapErrorToStatus(result.error)).toBe(500);
  });

  it('rejects a key of the wrong length', () => {
    cfg.CONTENT_ENCRYPTION_KEY = 'ab';
    const result = encryptContent('x');
    expect(result.ok).toBe(false);
  });

  describe('storedText', () => {
    const encrypted = (text: string): string => {
      const enc = encryptContent(text);
      if (!enc.ok) throw enc.error;
      return enc.value;
    };

    it('decrypts what is flagged as encrypted', () => {
      expect(storedText({ content: encrypted('PHI payload'), isEncrypted: true })).toBe('PHI payload');
    });

    it.each(['plain HL7 content', 'enc:v1:a partner wrote this', ''])('MSG-ENC-03: gives what is not flagged as it is (%j)', (content) => {
      expect(storedText({ content, isEncrypted: false })).toBe(content);
    });

    it('MSG-ENC-03: does not decrypt a real envelope that is the text of a message', () => {
      const content = encrypted('x');
      expect(storedText({ content, isEncrypted: false })).toBe(content);
    });

    it('MSG-ENC-03: gives an encrypted text that itself begins as an encrypted one does, decrypted once', () => {
      expect(storedText({ content: encrypted('enc:v1:a partner wrote this'), isEncrypted: true })).toBe('enc:v1:a partner wrote this');
    });

    it('gives null for a row without content', () => {
      expect(storedText({ content: null, isEncrypted: false })).toBeNull();
    });

    it.each(['MSH|plain', 'enc:v1:AAAA'])('MSG-ENC-04: throws for a flagged text that is no envelope, without the text (%s)', (content) => {
      expect(() => storedText({ content, isEncrypted: true })).toThrow(/^(Value is not an encrypted content envelope|Encrypted envelope is truncated)$/);
    });

    it('MSG-ENC-04: throws when the key is missing', () => {
      const content = encrypted('secret');
      cfg.CONTENT_ENCRYPTION_KEY = undefined;
      expect(() => storedText({ content, isEncrypted: true })).toThrow('CONTENT_ENCRYPTION_KEY is not configured');
    });
  });
});
