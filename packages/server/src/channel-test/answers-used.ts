// Which partners' answers a channel used that the case does not give. Without them the test still runs, with an
// empty answer, and what came of that is not what the channel would do.

import { groupDestinationChains, type CompiledScript, type DestinationConfig, type DestinationResult } from '@galvanigraph/engine';
import { RESPONSE_MODE } from '@galvanigraph/core-models';
import type { ChannelProgram } from '../lib/channel-program.js';

export interface AnswersGiven {
  readonly program: ChannelProgram;
  readonly responseMode: string;
  /** Sent to, with no answer in the case. */
  readonly unanswered: ReadonlySet<number>;
  readonly results: readonly DestinationResult[];
}

const NAMES_RESPONSES = /(?:\$r|responseMap)(?![\w$])/;
const LOOKS_UP = /(?<![\w$])\$\(/;

/** By its text, so in doubt it is named. */
function readsAnswer(script: CompiledScript | undefined, name: string): boolean {
  return script !== undefined && (NAMES_RESPONSES.test(script.code) || (LOOKS_UP.test(script.code) && script.code.includes(name)));
}

function usedInDestination({ scripts, template, metaDataId }: DestinationConfig, name: string, { destinationScripts }: ChannelProgram): boolean {
  return [scripts.filter, scripts.transformer, scripts.responseTransformer, destinationScripts.get(metaDataId)?.script].some((script) => readsAnswer(script, name))
    || template?.includes(`\${${name}}`) === true;
}

/** Those whose answer may be the one that the sender gets. */
function repliedFrom({ program, responseMode, results }: AnswersGiven): readonly number[] {
  const { responseSource, destinations } = program.pipeline;
  if (responseMode === RESPONSE_MODE.AUTO_BEFORE || responseSource?.kind === 'NONE' || responseSource?.kind === 'POSTPROCESSOR') return [];
  if (responseSource?.kind === 'DESTINATION') return destinations.filter((d) => d.name === responseSource.destinationName).map((d) => d.metaDataId);
  // The first with a response is sent on.
  const first = results.findIndex((r) => r.response);
  return (first === -1 ? results : results.slice(0, first)).map((r) => r.metaDataId);
}

export function answersUsed(given: AnswersGiven): readonly number[] {
  const { program, unanswered } = given;
  const { destinations, scripts } = program.pipeline;
  const replied = new Set(repliedFrom(given));
  return groupDestinationChains(destinations).flatMap((chain) => chain.filter(({ metaDataId, name, scripts: own }, i) =>
    unanswered.has(metaDataId) && (
      replied.has(metaDataId)
      || own.responseTransformer !== undefined
      || readsAnswer(scripts.postprocessor, name) || readsAnswer(scripts.globalPostprocessor, name)
      || chain.slice(i + 1).some((later) => usedInDestination(later, name, program))
    )).map((d) => d.metaDataId));
}
