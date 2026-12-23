// Runs every example of the page as a script, and type-checks it as deploy does.

import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { parseForSandbox } from '../../pipeline/data-type-handler.js';
import { createSandboxContext } from '../sandbox-context.js';
import { VmSandboxExecutor } from '../sandbox-executor.js';
import { checkScriptTypes } from '../script-type-check.js';

const PAGE = readFileSync(new URL('../../../../../docs/user/script-helpers.md', import.meta.url), 'utf-8').replaceAll('\r\n', '\n');
const EXAMPLES = [...PAGE.matchAll(/^```js\n([\s\S]*?)^```$/gm)].map((match) => match[1]!);

const ORU = [
  'MSH|^~\\&|LAB|HOSP|EHR|HOSP|20260105083000||ORU^R01|42|P|2.5.1',
  'PID|1||1001^^^HOSP^MR~SSN-1^^^USA^SS||DOE^JANE||19800203101500',
  'ORC|RE|A1',
  'OBR|1|A1||CBC|||202607051430',
  'OBX|1|TX|NOTE||',
  'OBX|2|ED|PDF||^application^pdf^Base64^JVBERi0xLjQ=',
  'NTE|1||see the document',
].join('\r');

async function outcome(code: string): Promise<{ error: string | undefined; message: string }> {
  const msg = parseForSandbox(ORU, 'HL7V2');
  const result = await new VmSandboxExecutor().execute({ code }, createSandboxContext(msg, ORU), { timeout: 10_000 });
  return { error: result.ok ? undefined : result.error.message, message: String(msg) };
}

describe('docs/user/script-helpers.md', () => {
  it('has examples', () => {
    expect(EXAMPLES.length).toBeGreaterThan(5);
  });

  it.each(EXAMPLES)('example %# runs', async (code) => {
    expect((await outcome(code)).error).toBeUndefined();
  });

  it.each(EXAMPLES)('example %# has no type error', async (code) => {
    const checked = await checkScriptTypes(code, { dataType: 'HL7V2', destinationSet: true, templateContext: 'SOURCE_FILTER_TRANSFORMER' }, []);
    if (!checked.ok) throw checked.error;
    expect(checked.value).toEqual([]);
  });

  it('writes what the examples say', async () => {
    const all = (await Promise.all(EXAMPLES.map(outcome))).map(({ message }) => message);
    expect(all.some((message) => message.includes('|202607051930+0000'))).toBe(true);
    expect(all.some((message) => message.includes('OBX|1|ED|PDF') && !message.includes('NOTE'))).toBe(true);
    expect(all.some((message) => message.includes('NTE|||Checked \\T\\ released') && message.includes('PID|1||1001^^^HOSP^MR||'))).toBe(true);
  });
});
