// A program that runs one script and then has nothing else to do. It sends how the script ended.

import { ProcessSandboxExecutor } from '../../process-sandbox-executor.js';
import { createSandboxContext } from '../../sandbox-context.js';

const [code = '', halted = ''] = process.argv.slice(2);
const quiet = (): void => undefined;
const executor = new ProcessSandboxExecutor(undefined, { logger: { warn: quiet, error: quiet }, limits: { memoryLimitMb: 256 } });
const halt = new AbortController();
const running = executor.execute({ code }, createSandboxContext('', ''), { timeout: 60_000, signal: halt.signal });
if (halted !== '') halt.abort();
const result = await running;
process.send?.(result.ok ? 'ran' : result.error.message, undefined, undefined, () => { process.disconnect(); });
