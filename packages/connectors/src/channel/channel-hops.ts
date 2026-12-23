import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Without a cap, A routing to B routing back to A recurses in memory until the process dies, or goes
 * round without end where one of them queues. One count for Channel Writers and scripts (D-468).
 * AsyncLocalStorage keeps it per message across the awaited chain, and the target's source map for
 * what is done with the message after it ({@link withHopsOf}).
 */
const MAX_CHANNEL_HOPS = 25;

interface InHand {
  readonly hops: number;
  /** What a hand-off passes on, so that an input which messages name is kept for all of them (#753). */
  readonly correlationId?: string | undefined;
}
const inHand = new AsyncLocalStorage<InHand>();

/** The `connectorType` in the source map of a message that a script handed on; a Channel Writer's says CHANNEL. */
export const SCRIPT_HAND_OFF = 'SCRIPT';

/** Whether a Channel Writer or a script of another channel handed the message on, by its source map. */
export function isHandedOn({ connectorType }: Readonly<Record<string, unknown>>): boolean {
  return connectorType === 'CHANNEL' || connectorType === SCRIPT_HAND_OFF;
}

/** The hops of a message by its source map: 0 for one that no channel handed on. */
export function hopsIn(sourceMap: Readonly<Record<string, unknown>>): number {
  const { channelHops } = sourceMap;
  return isHandedOn(sourceMap) && typeof channelHops === 'number' && Number.isSafeInteger(channelHops) ? channelHops : 0;
}

/**
 * Runs work on a message whose hand-off is over, a send from its queue or its run after a restart, so
 * that a hand-off in it counts on from the hops the message has made.
 */
export function withHopsOf<T>(sourceMap: Readonly<Record<string, unknown>>, run: () => T): T {
  return inHand.run({ hops: hopsIn(sourceMap) }, run);
}

/** Runs work on a message whose correlation id each message that it hands on gets. */
export function withCorrelationId<T>(correlationId: string | undefined, run: () => T): T {
  return inHand.run({ hops: inHand.getStore()?.hops ?? 0, correlationId }, run);
}

/** Why the message being worked on is not handed on to `target`, or null when it may be. */
export function hopRefusal(target: string): string | null {
  if ((inHand.getStore()?.hops ?? 0) < MAX_CHANNEL_HOPS) return null;
  return `Channel routing loop detected: exceeded ${String(MAX_CHANNEL_HOPS)} chained channel hops (target ${target}). Once the loop is gone, reprocess the message: a resend is refused again`;
}

/** What the source map of a message says of the one it was made from. */
export interface HandedOn {
  readonly channelHops: number;
  readonly correlationId?: string;
}

/** Runs a hand-off that {@link hopRefusal} lets through, with what goes into the source map of the message it makes. */
export function onNextHop<T>(handOff: (from: HandedOn) => T): T {
  const { hops, correlationId } = inHand.getStore() ?? { hops: 0 };
  const channelHops = hops + 1;
  return inHand.run({ hops: channelHops, correlationId }, () => handOff({ channelHops, ...(correlationId === undefined ? {} : { correlationId }) }));
}
