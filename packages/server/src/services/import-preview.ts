import { and, asc, eq, isNull } from 'drizzle-orm';
import type { ImportPreview } from '@galvanigraph/core-models';
import { channels } from '../db/schema/index.js';
import { changedFiles } from '../lib/channel-files/changed-files.js';
import { channelFiles } from '../lib/channel-files/channel-files.js';
import { channelIdIn, inScope, type ChannelScope } from '../lib/channel-scope.js';
import { db, type DbTransaction } from '../lib/db.js';
import { dryRun } from '../lib/dry-run.js';
import { exportEntryOf } from './channel-export.service.js';

type Named = ImportPreview['onlyHere'][number];

/** Channels of `scope` that are not in a file. */
async function onlyHere(ids: readonly string[], scope: ChannelScope): Promise<readonly Named[]> {
  const inFile = new Set(ids);
  const here = await db.select({ id: channels.id, name: channels.name }).from(channels)
    .where(and(isNull(channels.deletedAt), channelIdIn(channels.id, scope))).orderBy(asc(channels.name), asc(channels.id));
  return here.filter(({ id }) => !inFile.has(id));
}

/** Does an import of channels for real, one by one, and takes each back. */
export class ChannelDryRun {
  readonly #changes: Array<ImportPreview['changes'][number]> = [];
  readonly #seen = new Set<string>();
  readonly #scope: ChannelScope;

  /** `scope`: the channels that the importer may read. */
  constructor(scope: ChannelScope) {
    this.#scope = scope;
  }

  /** Whether the file had this id before. What an import does with the second depends on the first, which is taken back. */
  repeats(id: string): boolean {
    if (this.#seen.has(id)) return true;
    this.#seen.add(id);
    return false;
  }

  async run<T>(id: string, notices: string[], work: (tx: DbTransaction) => Promise<T>): Promise<T> {
    return dryRun(async (tx) => {
      await tx.select({ id: channels.id }).from(channels).where(eq(channels.id, id)).for('update');
      const before = await exportEntryOf(id, tx);
      const result = await work(tx);
      const after = await exportEntryOf(id, tx);
      if (after === null) return result;
      const files = changedFiles(before === null ? [] : channelFiles(before), channelFiles(after));
      if (files.length === 0) return result;
      if (before === null || inScope(this.#scope, id)) this.#changes.push({ id, name: after.name, files });
      else notices.push(`Channel "${after.name}" would change, and what changes is not shown: you may not read that channel`);
      return result;
    });
  }

  async preview(idsInFile: readonly string[]): Promise<ImportPreview> {
    return { changes: this.#changes, onlyHere: await onlyHere(idsInFile, this.#scope) };
  }
}
