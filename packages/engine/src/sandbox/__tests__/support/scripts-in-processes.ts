// The setup of the project "scripts in processes": its suites make a VmSandboxExecutor and get one
// that runs their scripts in processes, as the server does, so that each says the same of both.

import { AsyncLocalStorage } from 'node:async_hooks';
import type { Result } from '@galvanigraph/core-util';
import { afterAll, vi } from 'vitest';
import type { BridgeDependencies } from '../../bridge-functions.js';
import type { SandboxContext } from '../../sandbox-context.js';
import type { CompiledScript, ExecutionOptions, ExecutionResult, SandboxExecutor } from '../../sandbox-executor.js';
import { ProcessSandboxExecutor } from '../../process-sandbox-executor.js';

const depsOfTheTest = new AsyncLocalStorage<BridgeDependencies>();
const pools = new Map<string, ProcessSandboxExecutor>();
const logger = { warn: (): void => undefined, error: (): void => undefined };

function delegated(deps: BridgeDependencies): BridgeDependencies {
  const now = (): Required<BridgeDependencies> => depsOfTheTest.getStore() as Required<BridgeDependencies>;
  return {
    ...(deps.httpAllowedHosts ? { httpAllowedHosts: deps.httpAllowedHosts } : {}),
    ...(deps.httpFetch ? { httpFetch: (...args) => now().httpFetch(...args) } : {}),
    ...(deps.dbQuery ? { dbQuery: (...args) => now().dbQuery(...args) } : {}),
    ...(deps.routeMessage ? { routeMessage: (...args) => now().routeMessage(...args) } : {}),
    ...(deps.getResource ? { getResource: (...args) => now().getResource(...args) } : {}),
    ...(deps.collections ? {
      collections: {
        store: (...args) => now().collections.store(...args),
        find: (...args) => now().collections.find(...args),
        update: (...args) => now().collections.update(...args),
        delete: (...args) => now().collections.delete(...args),
      },
    } : {}),
  };
}

/** A process takes a second to start from source, so the tests of a suite share those that offer the same calls. */
class InProcessExecutor implements SandboxExecutor {
  private readonly pool: ProcessSandboxExecutor;

  constructor(private readonly deps: BridgeDependencies = {}) {
    const key = JSON.stringify([Object.keys(deps).sort(), deps.httpAllowedHosts]);
    const pool = pools.get(key) ?? new ProcessSandboxExecutor(delegated(deps), { logger, limits: { processes: 2, perChannel: 2 } });
    pools.set(key, pool);
    this.pool = pool;
  }

  execute(script: CompiledScript, context: SandboxContext, options: ExecutionOptions): Promise<Result<ExecutionResult>> {
    return depsOfTheTest.run(this.deps, () => this.pool.execute(script, context, options));
  }

  dispose(): void {}
}

vi.mock('../../sandbox-executor.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../sandbox-executor.js')>(),
  VmSandboxExecutor: InProcessExecutor,
}));

afterAll(() => {
  for (const pool of pools.values()) pool.dispose();
});
