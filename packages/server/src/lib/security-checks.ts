import { errorInfo } from '@galvanigraph/core-util';
import { eq } from 'drizzle-orm';
import { verifyPassword } from './password.js';
import { db } from './db.js';
import { users } from '../db/schema/index.js';
import logger from './logger.js';

const DEFAULT_ADMIN_USERNAME = 'admin';
const DEFAULT_ADMIN_PASSWORD = 'Admin123!';

/** Never throws: a failed check must not stop the server from starting. */
export async function warnIfDefaultAdminPassword(): Promise<void> {
  try {
    const [admin] = await db
      .select({ passwordHash: users.passwordHash, mustChangePassword: users.mustChangePassword })
      .from(users)
      .where(eq(users.username, DEFAULT_ADMIN_USERNAME));

    if (!admin) {
      return;
    }

    const usingDefault = await verifyPassword(DEFAULT_ADMIN_PASSWORD, admin.passwordHash);
    if (usingDefault) {
      logger.warn(
        { mustChangePassword: admin.mustChangePassword },
        'SECURITY: the default admin account is still using the default password. Change it immediately.',
      );
    }
  } catch (err: unknown) {
    logger.warn(
      errorInfo(err),
      'Default admin password check failed',
    );
  }
}
