import type { TestCaseRun, TestChannelVersion, TestedCall } from '@galvanigraph/core-models';
import { checkLabel } from '../../../lib/test-case-form.js';

export interface TestedChannelDestination {
  readonly metaDataId: number;
  readonly name: string;
}

/** The channel as it is saved, and what the reader may do with its tests. */
export interface TestedChannel {
  readonly id: string;
  /** A result of another one says nothing about this one. */
  readonly revision: number;
  readonly destinations: readonly TestedChannelDestination[];
  readonly isHl7: boolean;
  readonly version: TestChannelVersion;
  /** Why the reader may not try or save a case; empty when they may. */
  readonly writeRefusal: string;
  /** Why they may not run the saved ones; empty when they may. */
  readonly runRefusal: string;
  /** Why they may not run stored messages; empty when they may. */
  readonly replayRefusal: string;
}

export function destinationName(destinations: readonly TestedChannelDestination[], metaDataId: number): string {
  return destinations.find((d) => d.metaDataId === metaDataId)?.name ?? `Destination ${String(metaDataId)}, not in the channel`;
}

/** Who made a call, or logged a line. */
export function placeName(destinations: readonly TestedChannelDestination[], at: TestedCall['at']): string {
  if (at === 'DEPLOY') return 'a deploy script';
  return at === 0 ? 'the source or the channel' : destinationName(destinations, at);
}

const lowerFirst = (label: string): string => label.charAt(0).toLowerCase() + label.slice(1);

/** In a few words, for a list. */
export function whatDiffers(destinations: readonly TestedChannelDestination[], differences: TestCaseRun['differences']): string {
  const shown = differences.slice(0, 3).map(({ metaDataId, what }) => (metaDataId === null ? checkLabel(what) : `${destinationName(destinations, metaDataId)}: ${lowerFirst(checkLabel(what))}`));
  const more = differences.length - shown.length;
  return [...shown, ...(more > 0 ? [`${String(more)} more`] : [])].join(', ');
}
