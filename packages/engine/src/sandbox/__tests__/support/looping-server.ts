// A server in which a script loops, for a test that kills it. It sends the id of the script's process.

import type { ChildProcess } from 'node:child_process';
import { subscribe } from 'node:diagnostics_channel';
import { ProcessSandboxExecutor } from '../../process-sandbox-executor.js';
import { createSandboxContext } from '../../sandbox-context.js';

const started: ChildProcess[] = [];
subscribe('child_process', (message) => { started.push((message as { readonly process: ChildProcess }).process); });
const quiet = (): void => undefined;
const executor = new ProcessSandboxExecutor(undefined, { logger: { warn: quiet, error: quiet } });
void executor.execute({ code: 'logger.info("looping"); for (;;) {}' }, createSandboxContext('', ''), {
  timeout: 300_000,
  log: { line: () => { process.send?.(started[0]?.pid); }, leftOut: quiet },
});
