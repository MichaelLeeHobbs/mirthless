// What a script passes to a collection, checked. A test of a channel refuses what the server would.

import {
  collectionRecordIdSchema, findRecordsSchema, storeRecordSchema, updateRecordSchema,
  type FindRecordsInput, type StoreRecordInput, type UpdateRecordInput,
} from '@galvanigraph/core-models';
import type { BridgeDependencies } from '@galvanigraph/engine';

type Collections = NonNullable<BridgeDependencies['collections']>;

export function storeCall(...[, fields, payload, options]: Parameters<Collections['store']>): StoreRecordInput {
  return storeRecordSchema.parse({ fields, payload, expireAt: options.expireAt, ttlSeconds: options.ttlSeconds });
}

export function findCall(...[, match, options]: Parameters<Collections['find']>): FindRecordsInput {
  return findRecordsSchema.parse({ match, filter: options.filter, latest: options.latest, limit: options.limit, order: options.order });
}

export function updateCall(...[, id, changes]: Parameters<Collections['update']>): { readonly recordId: string; readonly input: UpdateRecordInput } {
  return { recordId: collectionRecordIdSchema.parse(id), input: updateRecordSchema.parse(changes) };
}

export function deleteCall(...[, id]: Parameters<Collections['delete']>): string {
  return collectionRecordIdSchema.parse(id);
}
