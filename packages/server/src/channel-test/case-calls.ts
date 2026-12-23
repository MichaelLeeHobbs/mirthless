// What a script asks of the world outside its channel, answered from the case. Nothing here reads or sends.

import { RefusedCallError, type BridgeDependencies } from '@galvanigraph/engine';
import { MAX_TEST_CALLS, type ChannelTestCase, type MissingFromCase, type TestCallKind, type TestedCall } from '@galvanigraph/core-models';
import { deleteCall, findCall, storeCall, updateCall } from '../lib/collection-calls.js';

type GivenCall = ChannelTestCase['calls'][number];

/**
 * A call gets the first answer left for the connector that makes it, its kind and its target. Not by the
 * order of all calls: destinations run beside each other. A resource is the same each time it is read.
 */
export class CaseCalls {
  private readonly made: TestedCall[] = [];
  private readonly unanswered: TestedCall[] = [];
  private readonly left: GivenCall[];
  private tooMany = false;

  constructor(given: readonly GivenCall[]) {
    this.left = [...given];
  }

  get calls(): readonly TestedCall[] {
    return this.made;
  }

  get missing(): MissingFromCase['calls'] {
    return this.unanswered.map(({ at, kind, target }) => ({ at, kind, target }));
  }

  /** Why the result is not the channel's: it has no such limit. Also when the script caught it. */
  get stoppedAtTestLimit(): string | null {
    return this.tooMany ? `The scripts made more than the ${String(MAX_TEST_CALLS)} calls a test allows.` : null;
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
        store: async (...call) => answer('collectionStore', call[0], storeCall(...call)),
        find: async (...call) => answer('collectionFind', call[0], findCall(...call)),
        update: async (...call) => answer('collectionUpdate', call[0], updateCall(...call)),
        delete: async (...call) => answer('collectionDelete', call[0], { recordId: deleteCall(...call) }),
      },
    };
  }

  private answer(call: TestedCall): unknown {
    if (this.made.length >= MAX_TEST_CALLS) {
      this.tooMany = true;
      throw new RefusedCallError(`A test may make at most ${String(MAX_TEST_CALLS)} calls`);
    }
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
