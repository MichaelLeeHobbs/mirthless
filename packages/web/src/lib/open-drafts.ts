// The drafts of a Mirth import that someone still has to finish or accept (D-532), as the channel editor holds them.

import { mirthDraftRefusal } from '@galvanigraph/core-models';
import { plural } from '@galvanigraph/core-util';
import type { DestinationFormValues } from '../components/channels/destinations/types.js';
import type { FilterFormValues, FilterRuleFormValues, TransformerFormValues, TransformerStepFormValues } from '../components/channels/source/types.js';

interface EditedChannel {
  readonly sourceConnectorProperties: Readonly<Record<string, unknown>>;
  readonly sourceFilter: FilterFormValues;
  readonly sourceTransformer: TransformerFormValues;
  readonly destinations: readonly DestinationFormValues[];
  readonly scripts: readonly string[];
}

function drafts(scripts: readonly unknown[]): number {
  return scripts.filter((script) => typeof script === 'string' && mirthDraftRefusal(script) !== null).length;
}

function scriptsOf(items: ReadonlyArray<FilterRuleFormValues | TransformerStepFormValues>): readonly string[] {
  return items.filter(({ type }) => type === 'JAVASCRIPT').map(({ script }) => script);
}

export function destinationDrafts({ properties, filter, transformer, responseTransformer }: DestinationFormValues): number {
  return drafts([properties['script'], ...scriptsOf(filter.rules), ...scriptsOf(transformer.steps), responseTransformer]);
}

/** Where the drafts are, by the tab that has them, or null when there is none. */
export function openDraftsText(channel: EditedChannel): string | null {
  const byTab = [
    ['Source', drafts([channel.sourceConnectorProperties['script'], ...scriptsOf(channel.sourceFilter.rules), ...scriptsOf(channel.sourceTransformer.steps)])],
    ['Destinations', channel.destinations.reduce((sum, d) => sum + destinationDrafts(d), 0)],
    ['Scripts', drafts(channel.scripts)],
  ] as const;
  const total = byTab.reduce((sum, [, count]) => sum + count, 0);
  if (total === 0) return null;
  const where = byTab.filter(([, count]) => count > 0).map(([tab, count]) => `${String(count)} on ${tab}`).join(', ');
  return `${plural(total, 'script')} converted from Mirth ${total === 1 ? 'waits' : 'wait'} for someone to check and accept: ${where}.`;
}
