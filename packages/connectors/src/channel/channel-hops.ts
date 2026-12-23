import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Without a cap, A routing to B routing back to A recurses in memory until the process dies, or goes
 * round without end where one of them queues. One count for Channel Writers and scripts (D-468).
 * AsyncLocalStorage keeps it per message across the awaited chain, and the target's source map for
 * what is done with the message after it ({@link withHopsOf}).
 */
const MAX_CHANNEL_HOPS = 25;
const hopDepth = new AsyncLocalStorage<number>();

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
  return hopDepth.run(hopsIn(sourceMap), run);
}

/** Why the message being worked on is not handed on to `target`, or null when it may be. */
export function hopRefusal(target: string): string | null {
  if ((hopDepth.getStore() ?? 0) < MAX_CHANNEL_HOPS) return null;
  return `Channel routing loop detected: exceeded ${String(MAX_CHANNEL_HOPS)} chained channel hops (target ${target}). Once the loop is gone, reprocess the message: a resend is refused again`;
}

/** Runs a hand-off that {@link hopRefusal} lets through, with the `channelHops` for the source map of the message it makes. */
export function onNextHop<T>(handOff: (channelHops: number) => T): T {
  const channelHops = (hopDepth.getStore() ?? 0) + 1;
  return hopDepth.run(channelHops, () => handOff(channelHops));
}
