// What a script asks of the world outside its channel, answered from the case. Nothing here reads or sends.

import { RefusedCallError, type BridgeDependencies } from '@galvanigraph/engine';
import type { ChannelTestCase, MissingFromCase, TestCallKind, TestedCall } from '@galvanigraph/core-models';

/** A script in a loop must not fill the memory with what it asked. */
export const MAX_TEST_CALLS = 1_000;

type GivenCall = ChannelTestCase['calls'][number];

/**
 * A call gets the first answer left for the connector that makes it, its kind and its target. Not by the
 * order of all calls: destinations run beside each other. A resource is the same each time it is read.
 */
export class CaseCalls {
  private readonly made: TestedCall[] = [];
  private readonly unanswered: TestedCall[] = [];
  private readonly left: GivenCall[];

  constructor(given: readonly GivenCall[]) {
    this.left = [...given];
  }

  get calls(): readonly TestedCall[] {
    return this.made;
  }

  get missing(): MissingFromCase['calls'] {
    return this.unanswered.map(({ at, kind, target }) => ({ at, kind, target }));
  }

  bridgesAt(at: TestedCall['at'], httpAllowedHosts: readonly string[]): BridgeDependencies {
    const answer = async <T>(kind: TestCallKind, target: string, passed: unknown): Promise<T> => this.answer({ at, kind, target, passed }) as T;
    return {
      httpAllowedHosts,
      httpFetch: (url, { timeout: _timeout, method, ...sent }) => answer('httpFetch', `${(method ?? 'GET').toUpperCase()} ${url}`, sent),
      dbQuery: (dataSource, sql, params) => answer('dbQuery', dataSource, { sql, params }),
      routeMessage: (channelName, content) => answer('routeMessage', channelName, content),
      getResource: (name) => answer('getResource', name, null),
      collections: {
        store: (name, fields, payload, options) => answer('collectionStore', name, { fields, payload, options }),
        find: (name, match, options) => answer('collectionFind', name, { match, options }),
        update: (name, id, changes) => answer('collectionUpdate', name, { id, changes }),
        delete: (name, id) => answer('collectionDelete', name, { id }),
      },
    };
  }

  private answer(call: TestedCall): unknown {
    if (this.made.length >= MAX_TEST_CALLS) throw new RefusedCallError(`A test may make at most ${String(MAX_TEST_CALLS)} calls`);
    this.made.push(call);
    const index = this.left.findIndex(({ at, kind, target }) => at === call.at && kind === call.kind && target === call.target);
    const given = this.left[index];
    if (given === undefined) {
      this.unanswered.push(call);
      throw new RefusedCallError(`The test has no answer for ${call.kind} ${call.target}`);
    }
    if (call.kind !== 'getResource') this.left.splice(index, 1);
    if (given.error !== undefined) throw new Error(given.error);
    return given.result;
  }
}
