import { eq } from 'drizzle-orm';
import { sessions } from '../db/schema/index.js';
import type { DbTransaction } from './db.js';

/** The caller holds the user's row, or a sign-in that is under way could still open one. */
export async function revokeSessions(tx: DbTransaction, userId: string): Promise<void> {
  await tx.delete(sessions).where(eq(sessions.userId, userId));
}
