import type { Result } from '@galvanigraph/core-util';

/** `metaDataId` 0 is the message as a whole, as the pipeline and crash recovery run it. */
export interface MessageRun {
  readonly channelId: string;
  readonly messageId: number;
  readonly metaDataId: number;
}

export interface RunStore {
  readonly countRun: (run: MessageRun) => Promise<Result<number>>;
  readonly giveBackRuns: (runs: readonly MessageRun[]) => Promise<Result<void>>;
}

const keyOf = ({ channelId, messageId, metaDataId }: MessageRun): string => `${channelId}:${String(messageId)}:${String(metaDataId)}`;

/**
 * The runs that would count as interrupted if the process died now (D-495). They are counted before
 * they begin, since a process that dies writes nothing, and given back when they end by themselves
 * or when someone stops the server. An uncaught exception stops it too, but keeps what was under way.
 */
export class RunsUnderWay {
  private readonly runs = new Map<string, MessageRun>();
  private stopping = false;

  constructor(
    private readonly store: RunStore,
    private readonly onNotGivenBack: (runs: readonly MessageRun[], error: Error) => void,
  ) {}

  /** The first run of a new message. It is not written: that crash recovery finds the message says it was interrupted. */
  first(run: MessageRun): void {
    if (this.stopping) void this.giveBack([run]);
    else this.runs.set(keyOf(run), run);
  }

  async count(run: MessageRun): Promise<Result<number>> {
    // Before the write, so that a server stop meanwhile gives it back.
    this.runs.set(keyOf(run), run);
    const counted = await this.store.countRun(run);
    if (!counted.ok) this.runs.delete(keyOf(run));
    else if (this.stopping) await this.end(run, false);
    return counted;
  }

  async end(run: MessageRun, finished: boolean): Promise<void> {
    if (this.runs.delete(keyOf(run)) && !finished) await this.giveBack([run]);
  }

  /**
   * What begins from here on is not what stops it. What is under way is not either when someone `asked`;
   * otherwise it stays counted, however it ends before the process does.
   */
  async serverStops(asked: boolean): Promise<void> {
    this.stopping = true;
    const runs = [...this.runs.values()];
    this.runs.clear();
    if (asked) await this.giveBack(runs);
  }

  private async giveBack(runs: readonly MessageRun[]): Promise<void> {
    if (runs.length === 0) return;
    const given = await this.store.giveBackRuns(runs);
    if (!given.ok) this.onNotGivenBack(runs, given.error);
  }
}
