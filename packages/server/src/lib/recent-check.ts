// Whether a session's person proved who they are in the last minutes (D-631).

import { and, eq, gt } from 'drizzle-orm';
import { sessions } from '../db/schema/index.js';
import { db } from './db.js';

const RECENT_MS = 5 * 60 * 1000;

const recentSince = (): Date => new Date(Date.now() - RECENT_MS);

export function isRecent(checkedAt: Date): boolean {
  return checkedAt > recentSince();
}

export async function isRecentlyChecked(sessionId: string): Promise<boolean> {
  const [row] = await db.select({ id: sessions.id }).from(sessions)
    .where(and(eq(sessions.id, sessionId), gt(sessions.checkedAt, recentSince())));
  return row !== undefined;
}
