// Every rejected login and every logout must reach the audit log.

import { describe, it, expect, vi, beforeEach } from 'vitest';

let selectResult: unknown[] = [];
/** What a select after the first one finds, when the account changed since. */
let changedTo: unknown[] | undefined;
let selects = 0;
const mockSelect = vi.fn(() => ({
  from: () => ({ where: () => Promise.resolve(selects++ > 0 && changedTo ? changedTo : selectResult) }),
}));
/** The row the failed-attempt UPDATE ... RETURNING gives back. */
let countedRow: unknown[] = [];
const mockSet = vi.fn((_values: Record<string, unknown>) => ({ where: () => ({ returning: () => Promise.resolve(countedRow) }) }));
const mockUpdate = vi.fn(() => ({ set: mockSet }));
let endedSessions: unknown[] = [];
const mockDelete = vi.fn(() => ({ where: () => ({ returning: () => Promise.resolve(endedSessions) }) }));
const mockDb = {
  select: mockSelect, update: mockUpdate, delete: mockDelete,
  transaction: (work: (tx: unknown) => Promise<unknown>): Promise<unknown> => work(mockDb),
};

vi.mock('../../lib/db.js', () => ({ db: mockDb, default: mockDb }));
vi.mock('../../lib/event-emitter.js', () => ({ emitAuditEvent: vi.fn() }));
vi.mock('bcrypt', () => ({ default: { compare: vi.fn().mockResolvedValue(false) } }));
vi.mock('drizzle-orm', () => ({ eq: vi.fn(), and: vi.fn(), or: vi.fn(), isNull: vi.fn(), lte: vi.fn(), sql: vi.fn() }));

const { AuthService } = await import('../auth.service.js');
const { emitAuditEvent: emitEvent } = await import('../../lib/event-emitter.js');

const META = { ipAddress: '10.0.0.9' };

function user(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: 'u-1', username: 'alice', enabled: true, lockedUntil: null, failedLoginAttempts: 0, passwordHash: 'h', ...overrides };
}

function expectFailureAudit(userId: string | null, reason: string): void {
  expect(emitEvent).toHaveBeenCalledWith(expect.objectContaining({
    action: 'USER_LOGIN_FAILED', outcome: 'FAILURE', userId, ipAddress: '10.0.0.9',
    attributes: { username: 'alice', reason },
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  changedTo = undefined;
  selects = 0;
});

describe('AuthService.login audit', () => {
  it('records a login attempt for an unknown username', async () => {
    selectResult = [];
    const result = await AuthService.login('alice', 'pw', META);
    // The code that gets the one answer of every failed sign-in (AUTH-LOG-09).
    expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_CREDENTIALS' } });
    expectFailureAudit(null, 'unknown_user');
  });

  it('records at most 100 characters of the typed username, the longest a username can be', async () => {
    selectResult = [];
    await AuthService.login('x'.repeat(5000), 'pw', META);
    const attrs = vi.mocked(emitEvent).mock.calls[0]?.[0]?.attributes as { username: string } | undefined;
    expect(attrs?.username).toHaveLength(100);
  });

  it.each([
    { account: 'unknown', found: [], hash: expect.stringMatching(/^\$2b\$12\$/) as string },
    { account: 'locked', found: [user({ lockedUntil: new Date(Date.now() + 60_000) })], hash: 'h' },
    { account: 'disabled', found: [user({ enabled: false })], hash: 'h' },
    { account: 'enabled', found: [user()], hash: 'h' },
  ])('checks one password for an account that is $account (AUTH-LOG-11)', async ({ found, hash }) => {
    selectResult = found;
    countedRow = [{ failedLoginAttempts: 1 }];
    const bcrypt = (await import('bcrypt')).default;
    await AuthService.login('alice', 'pw', META);
    expect(bcrypt.compare).toHaveBeenCalledExactlyOnceWith('pw', hash);
  });

  it('records a login attempt against a locked account', async () => {
    selectResult = [user({ lockedUntil: new Date(Date.now() + 60_000) })];
    await AuthService.login('alice', 'pw', META);
    expectFailureAudit('u-1', 'account_locked');
  });

  it('records a login attempt against a disabled account', async () => {
    selectResult = [user({ enabled: false })];
    await AuthService.login('alice', 'pw', META);
    expectFailureAudit('u-1', 'account_disabled');
  });

  it('records a wrong password', async () => {
    selectResult = [user()];
    countedRow = [{ failedLoginAttempts: 1 }];
    await AuthService.login('alice', 'pw', META);
    expectFailureAudit('u-1', 'invalid_password');
  });

  it('records the wrong password that locks the account', async () => {
    selectResult = [user({ failedLoginAttempts: 4 })];
    countedRow = [{ failedLoginAttempts: 5 }];
    const result = await AuthService.login('alice', 'pw', META);
    expect(result.ok).toBe(false);
    expectFailureAudit('u-1', 'invalid_password_locked');
  });

  it('records a wrong password that arrives after a concurrent one locked the account', async () => {
    selectResult = [user({ failedLoginAttempts: 4 })];
    countedRow = []; // the UPDATE matched nothing: the account is locked now
    await AuthService.login('alice', 'pw', META);
    expectFailureAudit('u-1', 'account_locked');
  });

  it.each([
    { since: 'locked by a concurrent attempt', now: { enabled: true, lockedUntil: new Date(Date.now() + 60_000) }, reason: 'account_locked' },
    { since: 'disabled', now: { enabled: false, lockedUntil: null }, reason: 'account_disabled' },
    { since: 'given another password', now: { enabled: true, lockedUntil: null }, reason: 'password_changed' },
  ])('records a correct password refused because the account was $since meanwhile', async ({ now, reason }) => {
    const bcrypt = (await import('bcrypt')).default;
    vi.mocked(bcrypt.compare).mockResolvedValueOnce(true as never);
    selectResult = [user({ failedLoginAttempts: 4 })];
    changedTo = [now];
    countedRow = []; // the UPDATE matched nothing
    const result = await AuthService.login('alice', 'pw', META);
    expect(result.ok).toBe(false);
    // Only a correct password gets as far as recording a sign-in.
    expect(mockSet).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ lastLoginAt: expect.any(Date) as Date }));
    expectFailureAudit('u-1', reason);
    expect(emitEvent).toHaveBeenCalledTimes(1);
  });
});

describe('AuthService.logout audit', () => {
  it('deletes the session and records the logout', async () => {
    // The session itself, and the one another tab's refresh token renews.
    endedSessions = [{ userId: 'u-1' }, { userId: 'u-1' }];
    const result = await AuthService.logout('sess-1', 'refresh-1', '10.0.0.9');
    expect(result.ok).toBe(true);
    expect(mockDelete).toHaveBeenCalled();
    expect(emitEvent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      action: 'USER_LOGOUT', outcome: 'SUCCESS', userId: 'u-1', ipAddress: '10.0.0.9',
    }));
  });

  it('is refused and records nothing when there was no session to end', async () => {
    endedSessions = [];
    const result = await AuthService.logout('sess-1', undefined, null);
    expect(result.ok ? undefined : (result.error as { code?: string }).code).toBe('UNAUTHORIZED');
    expect(emitEvent).not.toHaveBeenCalled();
  });
});
