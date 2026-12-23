import { describe, it, expect } from 'vitest';
import { DestinationSet, createDestinationSetProxy } from '../../pipeline/destination-set.js';
import { VmSandboxExecutor, DEFAULT_EXECUTION_OPTIONS } from '../sandbox-executor.js';
import { createSandboxContext } from '../sandbox-context.js';

async function route(code: string): Promise<{ readonly error: string | null; readonly to: readonly string[]; readonly logged: readonly string[] }> {
  const set = new DestinationSet([{ name: 'Lab', metaDataId: 1 }, { name: 'Billing', metaDataId: 2 }]);
  const logged: string[] = [];
  const executor = new VmSandboxExecutor();
  const context = { ...createSandboxContext({}, ''), extras: { destinationSet: createDestinationSetProxy(set) } };
  const result = await executor.execute({ code }, context, {
    ...DEFAULT_EXECUTION_OPTIONS, log: { line: (line) => { logged.push(`${line.level} ${line.text}`); }, leftOut: () => undefined },
  });
  executor.dispose();
  return { error: result.ok ? null : result.error.message, to: set.getConnectorNames(), logged };
}

const ALL = ['Lab', 'Billing'];

describe('PIPE-RTE-10: a script that names destinations', () => {
  it.each([
    ['removeAllExcept', 'channelMap.target', 'the target is undefined'],
    ['removeAllExcept', "parseInt('', 10)", 'the target is NaN'],
    ['removeAllExcept', "['Lab', null]", 'target[1] is null'],
    ['remove', 'channelMap.target', 'the target is undefined'],
    ['remove', '[NaN]', 'target[0] is NaN'],
    ['remove', '1 / 0', 'the target is Infinity'],
    ['add', 'null', 'the target is null'],
  ])('fails for a target without a value, and changes nothing: %s(%s)', async (call, target, why) => {
    expect(await route(`destinationSet.${call}(${target});`)).toEqual({ error: `destinationSet.${call}: ${why}, which names no destination`, to: ALL, logged: [] });
  });

  it('fails when it would keep only destinations that the channel does not have', async () => {
    expect(await route("destinationSet.removeAllExcept('Labb');")).toEqual({
      error: 'destinationSet.removeAllExcept: the channel has no destination "Labb"; it has "Lab" (1), "Billing" (2)', to: ALL, logged: [],
    });
  });

  it('is told in its log of a name that the channel does not have, and goes on', async () => {
    expect(await route("destinationSet.remove(['Billing', 'Archive']);")).toEqual({
      error: null, to: ['Lab'], logged: ['WARN destinationSet.remove: the channel has no destination "Archive"; it has "Lab" (1), "Billing" (2)'],
    });
  });

  it.each(['destinationSet.removeAll();', 'destinationSet.removeAllExcept([]);'])('sends to none on purpose, without a word: %s', async (code) => {
    expect(await route(code)).toEqual({ error: null, to: [], logged: [] });
  });
});
