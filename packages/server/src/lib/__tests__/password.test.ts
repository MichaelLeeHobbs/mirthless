import { performance } from 'node:perf_hooks';
import bcrypt from 'bcrypt';
import { describe, it, expect } from 'vitest';
import { hashPassword, verifyPassword, PASSWORD_HASH_COST } from '../password.js';

const PASSWORD = 'Corr3ct-h0rse-batt3ry été';

// Hashes of PASSWORD written by the bcryptjs versions the server used before (#257).
const BCRYPTJS_2_COST_4 = '$2a$04$5yQc8fkR6RHf7esNyZNdw.hSCjScdwZohZA3aV33M6tO06tbPpEp6';
const BCRYPTJS_3_COST_4 = '$2b$04$vQQjQc9Ft/MTleeDRZTc7eHKlFmkUpUbQjI2DigfqXEvSujCrp8Z2';
const BCRYPTJS_3_COST_12 = '$2b$12$XD8OGfzFmzSwvFV//LwxV.ucd9s98PBt0dR8Us.7dxkinh.sFNsFS';

/** The hash of 'a1' 64 times, in the format of a password of 72 bytes or more (D-416). */
const LONG_COST_4 = 'hmac-sha384$$2b$04$vJD6k6OXkMxscOHK5mVxW.HGugeuxCL1MpxJ7TjthRq3.3ml7DaLm';

describe('password hashing', () => {
  it('hashes at the configured cost, and the hash verifies only the same password', async () => {
    const hash = await hashPassword(PASSWORD);

    expect(hash).toMatch(new RegExp(`^\\$2b\\$${String(PASSWORD_HASH_COST)}\\$`));
    expect(await verifyPassword(PASSWORD, hash)).toBe(true);
    expect(await verifyPassword(`${PASSWORD}!`, hash)).toBe(false);
  });

  it.each([
    ['$2a$ from bcryptjs 2', BCRYPTJS_2_COST_4],
    ['$2b$ from bcryptjs 3', BCRYPTJS_3_COST_4],
    ['$2b$ at cost 12 from bcryptjs 3', BCRYPTJS_3_COST_12],
  ])('verifies a stored %s hash, so no one has to reset a password', async (_label, hash) => {
    expect(await verifyPassword(PASSWORD, hash)).toBe(true);
    expect(await verifyPassword('wrong password', hash)).toBe(false);
  });

  // 72 and 128 characters; 71 bytes and a two-byte character, which bcrypt alone would cut in half; and 42 characters in 82 bytes.
  it.each(['a1'.repeat(36), 'a1'.repeat(64), `${'a'.repeat(70)}1é`, `a1${'é'.repeat(40)}`])('verifies a long password only with every character of it (#%#)', async (password) => {
    const hash = await hashPassword(password);

    expect(await verifyPassword(password, hash)).toBe(true);
    expect(await verifyPassword(`${password}x`, hash)).toBe(false);
    expect(await verifyPassword(`${password.slice(0, -1)}è`, hash)).toBe(false);
    expect(await verifyPassword(password.slice(0, -1), hash)).toBe(false);
  });

  it('verifies a stored hash of a long password, so no one has to reset it', async () => {
    expect(await verifyPassword('a1'.repeat(64), LONG_COST_4)).toBe(true);
    expect(await verifyPassword(`${'a1'.repeat(63)}a2`, LONG_COST_4)).toBe(false);
  });

  it('verifies a long password against the bcrypt hash it was stored as before', async () => {
    const password = 'a1'.repeat(64);

    expect(await verifyPassword(password, await bcrypt.hash(password, 4))).toBe(true);
    expect(await verifyPassword(`b${password}`, await bcrypt.hash(password, 4))).toBe(false);
  });

  it('leaves the event loop free while several comparisons run', async () => {
    // Four cost-12 comparisons at once. On libuv's thread pool the event loop
    // only waits, however loaded the machine is.
    let ticks = 0;
    // Coarse, so the ticker's own wake-ups add next to nothing to what is measured.
    const timer = setInterval(() => { ticks += 1; }, 10);
    const before = performance.eventLoopUtilization();
    const results = await Promise.all(Array.from({ length: 4 }, () => verifyPassword(PASSWORD, BCRYPTJS_3_COST_12)));
    const used = performance.eventLoopUtilization(before);
    clearInterval(timer);

    expect(results).toEqual([true, true, true, true]);
    expect(ticks).toBeGreaterThan(0);
    expect(used.utilization).toBeLessThan(0.5);
  });
});
