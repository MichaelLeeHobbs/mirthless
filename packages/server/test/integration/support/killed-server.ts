// A server that dies in the middle of a message: a process of its own, killed while a script of the
// message waits for the resources table, which the test holds locked (`getResource` reads it).

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { waitForBlocked, type ServerModules } from '../_setup.js';

const CHILD = fileURLToPath(new URL('./starting-server-child.ts', import.meta.url));
const SERVER = fileURLToPath(new URL('../../..', import.meta.url));
/** For a child to redeploy and to come to the lock, from when it has loaded the server. */
export const START_TIMEOUT_MS = 60_000;

/** A script that waits while the table is locked. */
export const WAITS_FOR_THE_LOCK = "try { await getResource('none'); } catch (e) { /* it has none */ }";

/**
 * Start a server, which redeploys the recorded deployments, and kill it once a script waits for the lock.
 * With `asked`, someone had asked it to stop, and it did not end in time.
 */
export async function startAndDie(pool: ServerModules['pool'], asked = false): Promise<void> {
  const locker = await pool.connect();
  try {
    await locker.query('BEGIN');
    await locker.query('LOCK TABLE resources IN ACCESS EXCLUSIVE MODE');
    await dieOnceBlocked(pool, asked);
  } finally {
    await locker.query('ROLLBACK');
    locker.release();
  }
}

async function dieOnceBlocked(pool: ServerModules['pool'], asked: boolean): Promise<void> {
  const child = spawn(process.execPath, ['--import', 'tsx', CHILD], { cwd: SERVER, stdio: 'pipe' });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  const ended = new Promise<Error>((resolve) => {
    child.once('error', resolve);
    child.once('close', (code, signal) => { resolve(new Error(`The server ended by itself (${String(code ?? signal)}): ${output}`)); });
  });
  const says = (line: string): Promise<null> => new Promise((resolve) => {
    child.stdout.on('data', () => { if (output.includes(`${line}\n`)) resolve(null); });
  });
  const stopping = says('stopping');
  // Its hundreds of modules go through tsx, for as long as the host makes that take (#736). One that fails at it ends.
  const loaded = says('loaded');
  let early: Error | null;
  try {
    early = await Promise.race([loaded, ended]);
    early ??= await Promise.race([waitForBlocked(pool, 'select %"resources"', START_TIMEOUT_MS).then(() => null), ended]);
    if (asked && early === null) {
      child.stdin.write('stop\n');
      early = await Promise.race([stopping, ended]);
    }
  } catch (err) {
    throw new Error(`${String(err)}: ${output}`, { cause: err });
  } finally {
    child.kill('SIGKILL');
    await ended;
  }
  if (early !== null) throw early;
}
