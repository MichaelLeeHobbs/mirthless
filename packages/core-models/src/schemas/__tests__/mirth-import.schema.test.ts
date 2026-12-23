import { expect, it } from 'vitest';
import { mirthImportSchema } from '../mirth-import.schema.js';

it('refuses a misspelt dryRun, which would import the channels', () => {
  const body = { xml: '<channel/>', collisionMode: 'SKIP' };
  expect(mirthImportSchema.parse({ ...body, dryRun: true }).dryRun).toBe(true);
  expect(mirthImportSchema.safeParse({ ...body, dryrun: true }).success).toBe(false);
});
