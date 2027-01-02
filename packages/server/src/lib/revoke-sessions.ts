// Ending a user's sessions, and with them every sign-in of theirs that is under way (D-704).

import { and, eq, ne, sql, type SQL } from 'drizzle-orm';
import { sessions, signInMarks, users } from '../db/schema/index.js';
import { db, type DbTransaction } from './db.js';

const nextMark = (): SQL => sql`nextval(${signInMarks.seqName}::regclass)`;

/** For a sign-in that begins before anyone knows whose it is: `endedSince` tells at its end whether it still counts. */
export async function markSignIn(): Promise<number> {
  const { rows } = await db.execute<{ mark: string }>(sql`SELECT ${nextMark()} AS mark`);
  return Number(rows[0]!.mark);
}

/** `endedMark`: read under the user's row. */
export function endedSince(endedMark: number | null, signInMark: number): boolean {
  return endedMark !== null && endedMark > signInMark;
}

/** The caller holds the user's row, or a sign-in that is under way could still open one. `except`: the session that stays. */
export async function revokeSessions(tx: DbTransaction, userId: string, except?: string): Promise<void> {
  await tx.delete(sessions).where(and(eq(sessions.userId, userId), except === undefined ? undefined : ne(sessions.id, except)));
  await tx.update(users).set({ sessionsEndedMark: nextMark() }).where(eq(users.id, userId));
}
