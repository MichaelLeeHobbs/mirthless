// The test cases that are saved with a channel (D-604). A case is no part of the channel's revisions: it changes nothing that is deployed.

import { and, asc, count, eq, isNull, ne, notInArray, sql } from 'drizzle-orm';
import { tryCatch, type Result } from 'stderr-lib';
import {
  AUDIT_ACTION, MAX_CASES_BYTES_PER_CHANNEL, MAX_CASES_PER_CHANNEL,
  type AuditAction, type ChannelExportEntry, type CreateTestCaseInput, type ImportedTestCase, type ReplaceTestCaseInput, type TestCaseDetail, type TestCaseSummary,
} from '@galvanigraph/core-models';
import { caseBytes } from '../channel-test/case-size.js';
import { importedCases } from '../channel-test/imported-cases.js';
import { channels, channelTestCases } from '../db/schema/index.js';
import { db, type DbReader } from '../lib/db.js';
import type { AuditContext } from '../lib/event-emitter.js';
import { uniqueConstraint } from '../lib/pg-error.js';
import { ServiceError } from '../lib/service-error.js';
import { AuditService } from './audit.service.js';

type CaseTx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type WholeTestCase = ImportedTestCase & Pick<TestCaseDetail, 'id' | 'revision'>;
type CaseRow = typeof channelTestCases.$inferSelect;

const SUMMARY = {
  id: channelTestCases.id, name: channelTestCases.name, description: channelTestCases.description,
  revision: channelTestCases.revision, updatedAt: channelTestCases.updatedAt,
};

function toDetail({ id, name, description, case: given, expected, revision, updatedAt }: CaseRow): TestCaseDetail {
  return { id, name, description, case: given, expected, revision, updatedAt: updatedAt.toISOString() };
}

function notFound(id: string): ServiceError {
  return new ServiceError('NOT_FOUND', `Test case ${id} not found`);
}

/**
 * Holds the channel, so that it is not deleted, and no other of its cases is written, until the end of the transaction. An
 * import holds it too: two that write several cases would otherwise wait for each other. A case can still be deleted from
 * a deleted channel, which keeps its cases.
 */
async function lockChannel(tx: CaseTx, channelId: string, deletedToo = false): Promise<void> {
  const [channel] = await tx.select({ id: channels.id }).from(channels).where(and(eq(channels.id, channelId), deletedToo ? undefined : isNull(channels.deletedAt))).for('update');
  if (!channel) throw new ServiceError('NOT_FOUND', `Channel ${channelId} not found`);
}

/** With `added` in place of the case `replaced`, if any. */
async function refuseTooMany(tx: CaseTx, channelId: string, added: Pick<CaseRow, 'case' | 'expected'>, replaced?: string): Promise<void> {
  const others = and(eq(channelTestCases.channelId, channelId), replaced === undefined ? undefined : ne(channelTestCases.id, replaced));
  const [stored] = await tx.select({
    n: count(), bytes: sql<number>`coalesce(sum(octet_length(${channelTestCases.case}::text) + octet_length(${channelTestCases.expected}::text)), 0)`.mapWith(Number),
  }).from(channelTestCases).where(others);
  if ((stored?.n ?? 0) >= MAX_CASES_PER_CHANNEL) throw new ServiceError('CONFLICT', `A channel can have ${String(MAX_CASES_PER_CHANNEL)} test cases`);
  if ((stored?.bytes ?? 0) + caseBytes(added) > MAX_CASES_BYTES_PER_CHANNEL) throw new ServiceError('CONFLICT', 'The test cases of a channel can take 5 MB together. Use smaller messages, or delete a case.');
}

async function record(tx: CaseTx, action: AuditAction, { channelId, id, name, revision }: Pick<CaseRow, 'channelId' | 'id' | 'name' | 'revision'>, context: AuditContext | undefined): Promise<void> {
  await AuditService.recordInTx(tx, {
    action, outcome: 'SUCCESS', userId: context?.userId ?? null, channelId, ipAddress: context?.ipAddress ?? null,
    attributes: { caseId: id, name, revision, ...(action === AUDIT_ACTION.CHANNEL_TEST_CASE_SAVED ? { confirmedMadeUp: true } : {}) },
  });
}

/** The unique index is what refuses it: a check before the write could miss a case saved at the same time. */
async function named<T>(name: string, write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (error) {
    if (uniqueConstraint(error) !== 'channel_test_cases_channel_name') throw error;
    throw new ServiceError('ALREADY_EXISTS', `The channel has another test case named "${name}"`);
  }
}

export class ChannelTestCaseService {
  static async list(channelId: string): Promise<Result<readonly TestCaseSummary[]>> {
    return tryCatch(async () => {
      const rows = await db.select(SUMMARY).from(channelTestCases).where(eq(channelTestCases.channelId, channelId)).orderBy(asc(channelTestCases.name));
      return rows.map((row) => ({ ...row, updatedAt: row.updatedAt.toISOString() }));
    });
  }

  static async getById(channelId: string, id: string): Promise<Result<TestCaseDetail>> {
    return tryCatch(async () => {
      const [row] = await db.select().from(channelTestCases).where(and(eq(channelTestCases.channelId, channelId), eq(channelTestCases.id, id)));
      if (!row) throw notFound(id);
      return toDetail(row);
    });
  }

  static async create(channelId: string, { madeUp: _confirmed, ...fields }: CreateTestCaseInput, context: AuditContext | undefined): Promise<Result<TestCaseDetail>> {
    return tryCatch(() => named(fields.name, () => db.transaction(async (tx) => {
      await lockChannel(tx, channelId);
      await refuseTooMany(tx, channelId, fields);
      const [row] = await tx.insert(channelTestCases).values({ channelId, ...fields }).returning();
      await record(tx, AUDIT_ACTION.CHANNEL_TEST_CASE_SAVED, row!, context);
      return toDetail(row!);
    })));
  }

  static async replace(channelId: string, id: string, { madeUp: _confirmed, revision, ...fields }: ReplaceTestCaseInput, context: AuditContext | undefined): Promise<Result<TestCaseDetail>> {
    return tryCatch(() => named(fields.name, () => db.transaction(async (tx) => {
      await lockChannel(tx, channelId);
      const ofChannel = and(eq(channelTestCases.channelId, channelId), eq(channelTestCases.id, id));
      const [stored] = await tx.select({ revision: channelTestCases.revision }).from(channelTestCases).where(ofChannel);
      if (!stored) throw notFound(id);
      if (stored.revision !== revision) throw new ServiceError('CONFLICT', 'Someone else changed the test case since you opened it. Read it again.');
      await refuseTooMany(tx, channelId, fields, id);
      const [row] = await tx.update(channelTestCases).set({ ...fields, revision: revision + 1, updatedAt: new Date() }).where(ofChannel).returning();
      await record(tx, AUDIT_ACTION.CHANNEL_TEST_CASE_SAVED, row!, context);
      return toDetail(row!);
    })));
  }

  static async delete(channelId: string, id: string, context: AuditContext | undefined): Promise<Result<void>> {
    return tryCatch(() => db.transaction(async (tx) => {
      await lockChannel(tx, channelId, true);
      const [row] = await tx.delete(channelTestCases).where(and(eq(channelTestCases.channelId, channelId), eq(channelTestCases.id, id))).returning();
      if (!row) throw notFound(id);
      await record(tx, AUDIT_ACTION.CHANNEL_TEST_CASE_DELETED, row, context);
    }));
  }

  /** What a run or an export takes, by name. */
  static async listWhole(channelId: string, reader: DbReader = db): Promise<Result<readonly WholeTestCase[]>> {
    return tryCatch(() => reader
      .select({ id: channelTestCases.id, name: channelTestCases.name, description: channelTestCases.description, revision: channelTestCases.revision, case: channelTestCases.case, expected: channelTestCases.expected })
      .from(channelTestCases).where(eq(channelTestCases.channelId, channelId)).orderBy(asc(channelTestCases.name)));
  }

  /** A clone keeps the numbers of its destinations, so its cases fit as they are. */
  static async copyInTx(tx: CaseTx, fromChannelId: string, toChannelId: string): Promise<void> {
    await tx.execute(sql`
      INSERT INTO channel_test_cases (channel_id, name, description, test_case, expected)
      SELECT ${toChannelId}::uuid, name, description, test_case, expected FROM channel_test_cases WHERE channel_id = ${fromChannelId}::uuid`);
  }

  /**
   * The file's cases in place of the stored ones, which stay when the file has no list. One of the same name keeps its id.
   * Who exported them confirmed that they are made up. Returns why cases were left out.
   */
  static async importInTx(tx: CaseTx, entry: ChannelExportEntry, numbers: ReadonlyMap<number, number>): Promise<readonly string[]> {
    if (entry.testCases === undefined) return [];
    const { cases, notices } = importedCases(entry.name, entry.testCases, numbers);
    const names = cases.map((c) => c.name);
    await tx.delete(channelTestCases).where(and(eq(channelTestCases.channelId, entry.id), ...(names.length === 0 ? [] : [notInArray(channelTestCases.name, names)])));
    for (const one of cases) {
      const { name, description, case: given, expected } = one;
      await tx.insert(channelTestCases).values({ channelId: entry.id, name, description, case: given, expected }).onConflictDoUpdate({
        target: [channelTestCases.channelId, channelTestCases.name],
        set: { description, case: given, expected, revision: sql`${channelTestCases.revision} + 1`, updatedAt: new Date() },
      });
    }
    return notices;
  }
}
