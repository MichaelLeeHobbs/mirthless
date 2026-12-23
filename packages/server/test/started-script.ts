import type { SandboxExecutor } from '@galvanigraph/engine';
import { tryCatch } from 'stderr-lib';

/** A faked `execute` that starts a script as the real ones do: with the maps as they are at its turn, or not at all once it was halted. */
export function startedAsReal(run: SandboxExecutor['execute']): SandboxExecutor['execute'] {
  return async (script, context, options) => {
    const current = await tryCatch(async () => options.atStart?.());
    return current.ok ? run(script, { ...context, ...current.value }, options) : current;
  };
}
