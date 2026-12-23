// Run on the server: `node packages/server/dist/commands/recover-admin.js <username>`.

/* eslint-disable no-console -- A command: this is what its operator reads. */

import { pool } from '../lib/db.js';
import { isServiceError } from '../lib/service-error.js';
import { recoverAdmin } from '../services/admin-recovery.service.js';

const [username, ...more] = process.argv.slice(2);
if (username === undefined || more.length > 0) {
  console.error('Name one administrator: recover-admin <username>');
  process.exitCode = 2;
} else {
  const recovered = await recoverAdmin(username);
  if (recovered.ok) {
    console.log(`${username} can sign in with this password, and must then change it:\n\n    ${recovered.value}\n\nTheir open sessions have ended. The audit log has a record of this.`);
  } else {
    const { error } = recovered;
    // Any other failure may be a lost answer to a commit that the database made.
    const refused = isServiceError(error, 'NOT_FOUND') || isServiceError(error, 'FORBIDDEN');
    console.error(refused ? `Nothing was changed. ${error.message}` : `This failed, and may have taken effect all the same. Run it again: that is safe, and prints a new password. ${error.message}`);
    process.exitCode = 1;
  }
}
await pool.end();
