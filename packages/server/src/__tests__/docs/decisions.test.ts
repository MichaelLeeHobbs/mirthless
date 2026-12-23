// A decision is a file of its own, because GitHub does not use merge=union and every branch
// added to the end of the log (D-593).

import { describe, it, expect } from 'vitest';
import { readRepoFile } from '../../../test/markdown.js';
import { DECISION_LOG, allDecisions, decisionFiles, parseLog, type Decision } from '../../../test/decisions.js';

const DECISIONS_IN_THE_CLOSED_LOG = 528;

function duplicateNumbers(decisions: readonly Decision[]): readonly string[] {
  const seen = new Set<string>();
  return decisions.flatMap(({ id }) => {
    if (seen.has(id)) return [id];
    seen.add(id);
    return [];
  });
}

describe('decisions: numbering', () => {
  it('gives every decision its own number, in the log and in the folder together', () => {
    expect(duplicateNumbers(allDecisions()), 'renumber the decision that merged second').toEqual([]);
  });

  it('reads the log and the folder', () => {
    const ids = allDecisions().map((d) => d.id);
    expect(ids).toContain('D-001');
    expect(ids).toContain('D-593');
  });

  it('finds a number used twice', () => {
    const log = 'D-001: a — 2026-01-01\n\nD-002: ours — 2026-01-02\n\nD-002: theirs — 2026-01-02\n';
    expect(duplicateNumbers(parseLog(log))).toEqual(['D-002']);
  });

  it('ignores a decision cited inside another one', () => {
    expect(parseLog('D-001: a\n\nD-002: supersedes D-001\n').map((d) => d.id)).toEqual(['D-001', 'D-002']);
  });

  it('has each file named D-NNN.md, and starting with that number and what was decided', () => {
    const files = decisionFiles();
    expect(files.length).toBeGreaterThan(0);
    for (const { id, text } of files) {
      expect(id).toMatch(/^D-\d{3,}$/);
      expect(text.startsWith(`# ${id}: `), `${id}.md starts with "# ${id}: "`).toBe(true);
    }
  });

  it('adds nothing to the closed log', () => {
    expect(
      parseLog(readRepoFile(DECISION_LOG)).length,
      'a new decision is a file: docs/progress/decisions/D-NNN.md',
    ).toBe(DECISIONS_IN_THE_CLOSED_LOG);
  });
});
