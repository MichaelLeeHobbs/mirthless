// Runs scripts in Mirth's language and their drafts, and compares what each leaves behind.
//
// `fixtures/rhino-runs.json` has what Mirth's own engine made of them: Rhino 1.7.13, with a message that
// Mirth 4.5's HL7 v2 reader and writer turned into XML and back.

import { parseForSandbox, createSandboxContext, VmSandboxExecutor } from '@galvanigraph/engine';
import { readMirthDraft } from '@galvanigraph/core-models';
import { describe, expect, it } from 'vitest';
import { convertScripts, type ScriptContext } from '../convert-script.js';
import recorded from './fixtures/rhino-runs.json' with { type: 'json' };

interface Run {
  /** The channel map, each value as text. */
  readonly map?: Readonly<Record<string, string | null>>;
  /** The message after the script, where it is not the one received. */
  readonly sent?: string;
  /** Why the message failed. */
  readonly fails?: string;
}

interface Case {
  readonly title: string;
  readonly script: string;
  readonly runs: Readonly<Record<string, Run>>;
}

const cases: readonly Case[] = recorded.cases as readonly Case[];
const messages: Readonly<Record<string, string>> = recorded.messages;

/** Mirth takes the blanks from every field as it reads the message, whatever the script does. */
const TRIMMED_BY_MIRTH: ReadonlySet<string> = new Set(['space', 'sub']);

/** What a draft does not do as Mirth does, with the note that tells the reader. */
const TOLD: Readonly<Record<string, { readonly on: readonly string[]; readonly note: string }>> = {
  'a component as text': { on: ['sub'], note: 'or has subcomponents' },
  'an escape sequence': { on: ['sub'], note: 'or has subcomponents' },
  'the count of an empty field': { on: ['one', 'empty'], note: 'there but empty counts as one in Mirth' },
  'write a value of a map that is not set': { on: ['one'], note: 'written as the word null in Mirth' },
  'write a component of a repetition that is one of several': { on: ['many'], note: 'Mirth fails the message when it is there more than once' },
  'empty text of a map as a condition': { on: ['one'], note: 'empty text that is in the map is true in Mirth' },
  'empty text of a map or a default': { on: ['one'], note: 'empty text that is in the map is true in Mirth' },
  'a subcomponent of a component that has none': { on: ['one'], note: 'Mirth has nothing under it' },
  'write a subcomponent of a component that has none': { on: ['one'], note: 'Mirth sends its text with line ends in it' },
  'substring past the end of a map value': { on: ['one'], note: 'Mirth fails the message when the text is shorter' },
  'a variable of a map value that is not set, written': { on: ['one'], note: 'written as the word null in Mirth' },
};

/** Those where someone has to write a piece. Every other script is converted to its end. */
const MARKED: ReadonlySet<string> = new Set([
  'two components without text between them',
  'a component compared with empty text',
  'a component compared by identity',
  'a component as a condition',
  'a component with not',
  'a component or a default',
  'the segment that repeats, compared',
  'a component in a variable compared with empty text',
  'copy a segment',
  'copy a whole field',
  'copy a component to one with another number',
  'swap two components by a variable',
  'add a component to another',
  'replace of a field or a map value',
  'a number or a map value as a condition',
  'a component or a map value compared with empty text',
  'a part that split gave, by identity',
  'map over the parts that split gave',
  'a default put in the variable itself',
  'a switch on a variable with a short name',
  'delete a component',
  'replace of a component',
  'a map value compared by identity',
  'the length of a map value as a property',
  'a switch on a component',
  'a switch on a map value',
  'a function that compares what it is given with empty text',
  'any descendant',
  'children with a condition',
  'the message as text',
  'typeof of a component',
  'delete while going through the list',
]);

const CONTEXT: ScriptContext = {
  role: 'transformer',
  views: { msg: { kind: 'hl7', hasSubcomponents: true }, tmp: { kind: 'unreadable', why: 'no outbound template' } },
  elsewhere: new Map(),
};

async function runHere(script: string, received: string): Promise<Run> {
  const context = createSandboxContext(parseForSandbox(received, 'HL7V2'), received);
  const run = await new VmSandboxExecutor().execute({ code: `${script}\nreturn msg.toString();` }, context, { timeout: 10_000 });
  if (!run.ok) return { fails: run.error.message };
  const map = Object.entries(run.value.mapUpdates.channelMap).map(([key, value]) => [key, value === null ? null : String(value)]);
  const sent = String(run.value.returnValue);
  const same = (text: string): string => text.replace(/\r$/, '');
  return { map: Object.fromEntries(map) as Record<string, string | null>, ...(same(sent) === same(received) ? {} : { sent: same(sent) }) };
}

function asCompared({ map, sent, fails }: Run, on: string): Run {
  if (fails !== undefined) return { fails: 'the message' };
  return { map: map ?? {}, ...(sent === undefined || TRIMMED_BY_MIRTH.has(on) ? {} : { sent: sent.replace(/\r$/, '') }) };
}

describe('a converted script', () => {
  it.each(cases)('leaves behind what Mirth does: $title', async ({ title, script, runs }) => {
    const [converted] = convertScripts([script], CONTEXT);
    expect(converted!.marks > 0).toBe(MARKED.has(title));
    if (converted!.marks > 0) return;
    const draft = readMirthDraft(converted!.script);
    for (const [on, inMirth] of Object.entries(runs)) {
      const here = asCompared(await runHere(converted!.script, messages[on]!), on);
      const told = TOLD[title]?.on.includes(on) === true;
      if (told) {
        expect(here, on).not.toEqual(asCompared(inMirth, on));
        expect(draft?.notes.join('\n')).toContain(TOLD[title]!.note);
      } else {
        expect(here, on).toEqual(asCompared(inMirth, on));
      }
    }
  });
});
