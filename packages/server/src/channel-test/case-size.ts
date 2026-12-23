import type { ImportedTestCase } from '@galvanigraph/core-models';

/** Of the two `json` columns, which keep the text as it was sent. */
export function caseBytes({ case: given, expected }: Pick<ImportedTestCase, 'case' | 'expected'>): number {
  return Buffer.byteLength(JSON.stringify(given)) + Buffer.byteLength(JSON.stringify(expected));
}
