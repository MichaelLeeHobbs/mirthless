import { describe, it, expect } from 'vitest';
import {
  passwordSchema,
  changeOwnPasswordSchema,
  createUserSchema,
  loginSchema,
  deleteUserQuerySchema,
  userIdParamSchema,
} from '../user.schema.js';

describe('deleteUserQuerySchema', () => {
  const A = '0f8fad5b-d9cb-469f-a165-70867728950e';
  const B = '7c9e6679-7425-40de-944b-e07fc1f90ae7';

  it('takes no key over when takeOwnership is missing or empty', () => {
    expect(deleteUserQuerySchema.parse({})).toEqual({ takeOwnership: [] });
    expect(deleteUserQuerySchema.parse({ takeOwnership: '' })).toEqual({ takeOwnership: [] });
  });

  it('reads a comma-separated list of key ids', () => {
    expect(deleteUserQuerySchema.parse({ takeOwnership: `${A},${B}` })).toEqual({ takeOwnership: [A, B] });
  });

  it('reads a key id in capitals as the stored id, which the new token carries', () => {
    expect(deleteUserQuerySchema.parse({ takeOwnership: A.toUpperCase() })).toEqual({ takeOwnership: [A] });
  });

  it('refuses anything that is not a key id', () => {
    expect(deleteUserQuerySchema.safeParse({ takeOwnership: `${A},nope` }).success).toBe(false);
    expect(deleteUserQuerySchema.safeParse({ takeOwnership: 'x'.repeat(4001) }).success).toBe(false);
  });
});

describe('userIdParamSchema', () => {
  const STORED = '0f8fad5b-d9cb-469f-a165-70867728950e';

  it('reads an id in capitals as the stored id, so the caller\'s own id is recognized in either case', () => {
    expect(userIdParamSchema.parse({ id: STORED.toUpperCase() })).toEqual({ id: STORED });
    expect(userIdParamSchema.parse({ id: STORED })).toEqual({ id: STORED });
  });

  it('refuses an id that is not a UUID', () => {
    expect(userIdParamSchema.safeParse({ id: 'me' }).success).toBe(false);
  });
});

describe('loginSchema', () => {
  it('refuses a username longer than any account can have', () => {
    expect(loginSchema.safeParse({ username: 'a'.repeat(100), password: 'Passw0rd!' }).success).toBe(true);
    expect(loginSchema.safeParse({ username: 'a'.repeat(101), password: 'Passw0rd!' }).success).toBe(false);
  });
});

describe('passwordSchema', () => {
  it('accepts a password with letters and numbers', () => {
    expect(passwordSchema.safeParse('Admin123!').success).toBe(true);
    expect(passwordSchema.safeParse('password123').success).toBe(true);
  });

  it('rejects a password shorter than 8 characters', () => {
    expect(passwordSchema.safeParse('Ab1').success).toBe(false);
  });

  it('rejects a password with no digit', () => {
    const result = passwordSchema.safeParse('onlyletters');
    expect(result.success).toBe(false);
  });

  it('rejects a password with no letter', () => {
    const result = passwordSchema.safeParse('12345678');
    expect(result.success).toBe(false);
  });

  it('AUTH-USR-04: accepts a password of 128 characters and rejects one of 129', () => {
    expect(passwordSchema.safeParse('a1'.repeat(64)).success).toBe(true);
    expect(passwordSchema.safeParse(`${'a1'.repeat(64)}a`).success).toBe(false);
  });
});

describe('changeOwnPasswordSchema', () => {
  it('requires a non-empty current password and a complex new password', () => {
    const ok = changeOwnPasswordSchema.safeParse({ currentPassword: 'old', newPassword: 'NewPass123' });
    expect(ok.success).toBe(true);
  });

  it('rejects an empty current password', () => {
    const result = changeOwnPasswordSchema.safeParse({ currentPassword: '', newPassword: 'NewPass123' });
    expect(result.success).toBe(false);
  });

  it('rejects a weak new password', () => {
    const result = changeOwnPasswordSchema.safeParse({ currentPassword: 'old', newPassword: 'weak' });
    expect(result.success).toBe(false);
  });
});

describe('createUserSchema', () => {
  const user = { username: 'jdoe', email: 'jdoe@example.com' };
  const link = { issuer: 'https://login.example', subject: 'jdoe-1' };

  it.each([
    ['a password', { password: 'horse-battery-7' }, true],
    ['a link', { link }, true],
    ['neither', {}, false],
    ['both', { password: 'horse-battery-7', link }, false],
  ])('with %s for the sign-in: %j is taken: %s', (_what, signIn, taken) => {
    expect(createUserSchema.safeParse({ ...user, ...signIn }).success).toBe(taken);
  });

  it('enforces the password policy on user creation', () => {
    const result = createUserSchema.safeParse({
      username: 'jdoe',
      email: 'jdoe@example.com',
      password: 'nodigits',
    });
    expect(result.success).toBe(false);
  });
});
