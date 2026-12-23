import { settleUnlessAborted } from '@galvanigraph/core-util';

export interface TurnLimits {
  /** Ends the wait for the turn, not the turn. */
  readonly signal?: AbortSignal | undefined;
  /** The turn ends by itself after so long. */
  readonly limitMs?: number | undefined;
}

/** One after the other, in the order they asked. */
export class Turns {
  private last: Promise<void> = Promise.resolve();

  /** Resolves, when the turn has come, to what ends it. */
  async take({ signal, limitMs }: TurnLimits): Promise<() => void> {
    const earlier = this.last;
    let end = (): void => undefined;
    const mine = new Promise<void>((resolve) => { end = resolve; });
    this.last = earlier.then(() => mine);
    const came = signal ? await settleUnlessAborted(earlier, signal) : await earlier.then(() => true);
    if (!came) end();
    if (!came || limitMs === undefined) return end;
    const timer = setTimeout(end, limitMs);
    return () => { clearTimeout(timer); end(); };
  }
}
