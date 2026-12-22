import { describe, expect, it } from 'vitest';
import { updateGlobalScriptsSchema } from '../global-script.schema.js';

describe('updateGlobalScriptsSchema', () => {
  it.each([
    ['a script', { deploy: 'a();', revisions: { deploy: 3 } }],
    ['a script never saved', { deploy: 'a();', revisions: { deploy: 0 } }],
    ['only a language', { languages: { undeploy: 'JAVASCRIPT' }, revisions: { undeploy: 1 } }],
    ['nothing', {}],
  ])('accepts an update of %s', (_what, input) => {
    expect(updateGlobalScriptsSchema.parse(input)).toEqual(input);
  });

  it.each([
    ['a script', { deploy: 'a();' }, 'deploy'],
    ['only a language', { languages: { undeploy: 'JAVASCRIPT' } }, 'undeploy'],
    ['two scripts, one with its revision', { deploy: 'a();', undeploy: 'b();', revisions: { deploy: 3 } }, 'undeploy'],
  ])('refuses an update of %s without the revision it was made on, and names the script', (_what, input, script) => {
    const result = updateGlobalScriptsSchema.safeParse(input);

    expect(result.error?.issues).toEqual([expect.objectContaining({ path: ['revisions', script] })]);
  });
});
