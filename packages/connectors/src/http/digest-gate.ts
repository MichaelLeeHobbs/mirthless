import { createHmac, randomBytes } from 'node:crypto';
import type { DIGEST_ALGORITHMS } from '@galvanigraph/core-models';
import { constantTimeEqual } from './constant-time.js';
import { digestResponse, headerText, quotedParam, readAuthHeader, type Login } from './digest.js';

/** A copied request is of no use after this, nor is its nonce. */
const NONCE_LIFE_MS = 5 * 60_000;
const MAX_NONCE_USES = 1_024;
const COUNT = /^[0-9a-f]{8}$/i;

export interface DigestGateConfig extends Login {
  /** Printable ASCII without a quote or a backslash, which clients read in different ways. */
  readonly realm: string;
  readonly algorithm: (typeof DIGEST_ALGORITHMS)[number];
}

export interface DigestRequest {
  readonly method: string;
  /** As the request line has it. */
  readonly target: string;
  readonly authorization: string | undefined;
}

/** `stale` is a right password with a nonce that is used up: the client signs again without asking anybody. */
export type DigestVerdict = 'accepted' | 'stale' | 'refused';

/**
 * Nothing is kept of a request that is refused, so callers without a login cannot fill the memory: a nonce
 * carries its own time and seal, and only those that a right password came with are remembered.
 */
export class DigestGate {
  private readonly key = randomBytes(32);
  private used = new Map<string, Set<string>>();
  private usedBefore = new Map<string, Set<string>>();
  private turnedAt = Date.now();

  constructor(private readonly config: DigestGateConfig) {}

  challenge(stale: boolean): string {
    const { realm, algorithm } = this.config;
    const text = `${Date.now().toString(36)}.${randomBytes(12).toString('base64url')}`;
    return `Digest ${quotedParam('realm', realm)}, qop="auth", algorithm=${algorithm}, ${quotedParam('nonce', `${text}.${this.seal(text)}`)}${stale ? ', stale=true' : ''}`;
  }

  check({ method, target, authorization }: DigestRequest): DigestVerdict {
    const { username, realm, algorithm } = this.config;
    const [header] = readAuthHeader(authorization ?? '');
    if (header?.scheme !== 'digest') return 'refused';
    const given = (name: string): string => header.params.get(name) ?? '';
    const qop = header.params.get('qop')?.toLowerCase();
    if (qop !== undefined && (qop !== 'auth' || !COUNT.test(given('nc')) || given('cnonce') === '')) return 'refused';
    if (given('uri') !== target || given('realm') !== realm) return 'refused';
    if ((header.params.get('algorithm') ?? algorithm).toUpperCase() !== algorithm) return 'refused';
    const response = digestResponse(this.config, method, {
      algorithm, realm: given('realm'), nonce: given('nonce'), uri: target, qop, count: given('nc'), clientNonce: given('cnonce'),
    });
    const isRight = [constantTimeEqual(given('response').toLowerCase(), response ?? ''), constantTimeEqual(given('username'), headerText(username))].every(Boolean);
    if (!isRight) return 'refused';
    // Without a protection the count is not signed: whoever recorded the request could give it another.
    const count = qop === undefined ? '' : given('nc').toLowerCase();
    return this.isFresh(given('nonce')) && this.isFirstUse(given('nonce'), count) ? 'accepted' : 'stale';
  }

  private seal(text: string): string {
    return createHmac('sha256', this.key).update(text).digest('base64url');
  }

  private isFresh(nonce: string): boolean {
    const at = nonce.lastIndexOf('.');
    const text = nonce.slice(0, at);
    const age = Date.now() - parseInt(text, 36);
    return at !== -1 && constantTimeEqual(nonce.slice(at + 1), this.seal(text)) && age >= 0 && age < NONCE_LIFE_MS;
  }

  /** Not only a higher count than the last: requests on several connections can arrive in another order. */
  private isFirstUse(nonce: string, count: string): boolean {
    if (Date.now() - this.turnedAt >= NONCE_LIFE_MS) {
      this.usedBefore = this.used;
      this.used = new Map();
      this.turnedAt = Date.now();
    }
    const counts = this.used.get(nonce) ?? this.usedBefore.get(nonce) ?? new Set();
    if (counts.has(count) || counts.size >= MAX_NONCE_USES) return false;
    this.used.set(nonce, counts.add(count));
    return true;
  }
}
