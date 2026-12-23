// What every change of a requirement would touch stays out of this page, or open pull requests
// conflict on GitHub each time one of them merges (D-593).

import { describe, it, expect } from 'vitest';
import { readRepoFile } from '../../../test/markdown.js';

const readme = readRepoFile('docs/srs/README.md');
const OLD_LOG_STARTS_AFTER = 'from here on this log has only what the developer accepted, deferred or rejected (D-593)';
const LINES_OF_THE_OLD_LOG = 87;
const DECIDED = /\b(?:accepted|deferred|rejected)\b[^.;]*\b[A-Z][A-Z0-9]*-[A-Z][A-Z0-9]*-\d{2,}/i;

function logLines(page: string): { readonly added: readonly string[]; readonly old: readonly string[] } {
  const lines = page.slice(page.indexOf('\n## Change log')).split(/\r?\n/).filter((line) => line.startsWith('- '));
  const border = lines.findIndex((line) => line.includes(OLD_LOG_STARTS_AFTER));
  if (border < 0) throw new Error(`the change log has no line "${OLD_LOG_STARTS_AFTER}"`);
  return { added: lines.slice(0, border), old: lines.slice(border + 1) };
}

function notDecided(page: string): readonly string[] {
  return logLines(page).added.filter((line) => !DECIDED.test(line));
}

describe('SRS README', () => {
  it('holds no counts between the summary markers', () => {
    const block = /<!-- srs-summary:start -->([\s\S]*?)<!-- srs-summary:end -->/.exec(readme)?.[1];
    expect(block?.trim(), 'print the counts with the coverage script, without --write-summary').toBe('');
  });

  it('logs only what the developer accepted, deferred or rejected', () => {
    expect(notDecided(readme), 'drop the line: the decision says why, and the note of the row cites it').toEqual([]);
  });

  it('adds nothing to the old part of the log', () => {
    expect(logLines(readme).old.length, 'drop the line that was added').toBe(LINES_OF_THE_OLD_LOG);
  });

  it('tells a line of the developer from one that says only what changed', () => {
    const decided = '- 2027-01-02: Accepted DATA-GEN-07 and DATA-GEN-08: "yes, both".';
    const changed = '- 2026-12-23: DATA-GEN-09 added, Proposed (D-600): any answer is accepted.';
    const page = `# SRS\n\n## Change log\n\n${decided}\n${changed}\n- 2026-12-23: ${OLD_LOG_STARTS_AFTER}.\n- 2026-12-22: DATA-GEN-01 added.\n`;
    expect(notDecided(page)).toEqual([changed]);
  });
});
