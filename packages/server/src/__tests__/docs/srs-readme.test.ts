// What every change of a requirement would touch stays out of this page, or open pull requests
// conflict on GitHub each time one of them merges (D-593).

import { describe, it, expect } from 'vitest';
import { readRepoFile } from '../../../test/markdown.js';

const readme = readRepoFile('docs/srs/README.md');
const LAST_DATE_OF_THE_OLD_LOG = '2026-12-23';

describe('SRS README', () => {
  it('holds no counts between the summary markers', () => {
    const block = /<!-- srs-summary:start -->([\s\S]*?)<!-- srs-summary:end -->/.exec(readme)?.[1];
    expect(block).toBeDefined();
    expect(block, 'print the counts with the coverage script, without --write-summary').not.toContain('|');
  });

  it('logs only what the developer accepted, deferred or rejected', () => {
    const log = readme.slice(readme.indexOf('## Change log'));
    const dated = [...log.matchAll(/^- (\d{4}-\d{2}-\d{2}): (.*)$/gm)];
    expect(dated.length).toBeGreaterThan(0);
    const other = dated.filter(([, date = '', text = '']) => date > LAST_DATE_OF_THE_OLD_LOG && !/\b(?:accepted|deferred|rejected)\b/i.test(text));
    expect(other.map(([line]) => line), 'say why in the decision, and cite it in the note of the row').toEqual([]);
  });
});
