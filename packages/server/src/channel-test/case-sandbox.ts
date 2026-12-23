// The sandbox of a test run: each script at the case's time, with chance and answers of its own.

import {
  VmSandboxExecutor, type ChannelScripts, type CompiledScript, type DestinationConfig, type ExecutionOptions, type ExecutionResult,
  type SandboxContext, type SandboxExecutor,
} from '@galvanigraph/engine';
import { TEST_CALL_AT_DEPLOY, type TestedCall } from '@galvanigraph/core-models';
import type { Result } from 'stderr-lib';
import type { ChannelProgram } from '../lib/channel-program.js';
import type { CaseCalls } from './case-calls.js';

/** A script of a test may take this long, or the channel's own limit when that is shorter. */
export const TEST_SCRIPT_LIMIT_MS = 5_000;

interface ScriptPlace {
  readonly at: TestedCall['at'];
  readonly name: string;
}

export interface CaseSandboxConfig {
  readonly calls: CaseCalls;
  readonly now: number;
  readonly httpAllowedHosts: readonly string[];
  /** The channel's own limit. */
  readonly scriptTimeoutMs: number;
}

const AT_DEPLOY: ReadonlySet<string> = new Set(['deploy', 'undeploy', 'globalDeploy', 'globalUndeploy'] satisfies readonly (keyof ChannelScripts)[]);

export class CaseSandbox implements SandboxExecutor {
  /** By the script itself, so each is a copy: two of the same text are one object. */
  private readonly places = new Map<CompiledScript, ScriptPlace>();
  /** The script that took longer than a test allows, and the channel does. */
  private stopped: ScriptPlace | null = null;

  constructor(private readonly config: CaseSandboxConfig) {}

  /** The same program, with scripts that this sandbox knows the place of. */
  place(program: ChannelProgram): ChannelProgram {
    const { pipeline, destinationScripts } = program;
    return {
      ...program,
      pipeline: {
        ...pipeline,
        scriptTimeoutMs: this.limitMs,
        scripts: Object.fromEntries(Object.entries(pipeline.scripts as Readonly<Record<string, CompiledScript>>)
          .map(([name, script]) => [name, this.placed(script, { at: AT_DEPLOY.has(name) ? TEST_CALL_AT_DEPLOY : 0, name })])),
        destinations: pipeline.destinations.map((destination) => this.placeDestination(destination)),
      },
      destinationScripts: new Map([...destinationScripts].map(([metaDataId, { script, reads }]) =>
        [metaDataId, { script: this.placed(script, { at: metaDataId, name: 'destination' }), reads }])),
    };
  }

  get limitMs(): number {
    return Math.min(this.config.scriptTimeoutMs, TEST_SCRIPT_LIMIT_MS);
  }

  /** Why the result is not the channel's: it lets its scripts run longer. */
  get stoppedAtTestLimit(): string | null {
    if (this.stopped === null) return null;
    return `A script (${this.stopped.name}) took longer than the ${String(TEST_SCRIPT_LIMIT_MS / 1000)} s a test allows, and the channel allows it more.`;
  }

  async execute(script: CompiledScript, context: SandboxContext, options: ExecutionOptions): Promise<Result<ExecutionResult>> {
    const place = this.places.get(script);
    if (place === undefined) throw new Error('A test run was given a script of no known place');
    const { calls, now, httpAllowedHosts, scriptTimeoutMs } = this.config;
    const sandbox = new VmSandboxExecutor(calls.bridgesAt(place.at, httpAllowedHosts), { now, seed: `${String(place.at)}/${place.name}` });
    const began = performance.now();
    const result = await sandbox.execute(script, context, options);
    if (!result.ok && scriptTimeoutMs > TEST_SCRIPT_LIMIT_MS && performance.now() - began >= TEST_SCRIPT_LIMIT_MS) this.stopped ??= place;
    return result;
  }

  dispose(): void {
    // Holds nothing open.
  }

  private placed(script: CompiledScript, place: ScriptPlace): CompiledScript {
    const copy = { ...script };
    this.places.set(copy, place);
    return copy;
  }

  private placeDestination(destination: DestinationConfig): DestinationConfig {
    const { metaDataId, scripts: { filter, transformer, responseTransformer, ...rest } } = destination;
    const at = (name: string, script: CompiledScript | undefined): Record<string, CompiledScript> =>
      (script ? { [name]: this.placed(script, { at: metaDataId, name }) } : {});
    return { ...destination, scripts: { ...rest, ...at('filter', filter), ...at('transformer', transformer), ...at('responseTransformer', responseTransformer) } };
  }
}
