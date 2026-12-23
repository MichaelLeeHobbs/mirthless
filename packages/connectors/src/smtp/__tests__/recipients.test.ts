import { describe, it, expect } from 'vitest';
import { readRecipients } from '../recipients.js';

describe('readRecipients (#822)', () => {
  it.each([
    ['one address', 'a@x.com', ['a@x.com']],
    ['addresses parted by commas and semicolons', 'a@x.com, b@x.com; c@x.com', ['a@x.com', 'b@x.com', 'c@x.com']],
    ['names', 'Lab <lab@x.com>, "Doe, Jane" <jane@x.com>', ['Lab <lab@x.com>', '"Doe, Jane" <jane@x.com>']],
    ['a quote inside a quoted name', '"The \\"best, lab\\"" <lab@x.com>', ['"The \\"best, lab\\"" <lab@x.com>']],
    ['a name that is an address', 'jane@x.com <jane@x.com>', ['jane@x.com <jane@x.com>']],
    ['a name with an apostrophe', "O'Neil <o@x.com>, b@x.com", ["O'Neil <o@x.com>", 'b@x.com']],
    ['comments, also nested ones', 'lab@x.com (day (a, b), night), b@x.com', ['lab@x.com (day (a, b), night)', 'b@x.com']],
    ['places left empty', ' , a@x.com,, b@x.com;', ['a@x.com', 'b@x.com']],
    ['a group', 'Ward: a@x.com, b@x.com;, c@x.com', ['Ward: a@x.com', 'b@x.com', 'c@x.com']],
    ['a group that names nobody', 'undisclosed-recipients:;', ['undisclosed-recipients:']],
    ['characters outside ASCII', 'josé@x.com, a@münchen.de', ['josé@x.com', 'a@münchen.de']],
    ['nothing', ' ', []],
  ])('reads %s', (_what, list, readable) => {
    expect(readRecipients(list)).toEqual({ readable, unread: [] });
  });

  it.each([
    ['a word', 'good@x.com, not-an-address', 'not-an-address'],
    ['words', 'good@x.com, lab at x.com', 'lab at x.com'],
    ['empty angle brackets', 'good@x.com, <>', '<>'],
    ['an ambiguous address', 'good@x.com, "v@example.com".attacker.net', '"v@example.com".attacker.net'],
    ['a word before a recipient with a name', 'not-an-address, Good <good@x.com>', 'not-an-address'],
    ['two addresses without a comma', 'a@x.com b@x.com, good@x.com', 'a@x.com b@x.com'],
    ['two addresses in brackets without a comma', '<a@x.com> <b@x.com>, good@x.com', '<a@x.com> <b@x.com>'],
    ['two addresses on a line each', 'a@x.com\nb@x.com, good@x.com', 'a@x.com\nb@x.com'],
    ['a member of a group', 'Ward: good@x.com, oops;', 'oops'],
    ['a name with a colon and nobody after it', 'lab:, good@x.com', 'lab:'],
    ['a quote without its end, which holds what follows', 'good@x.com, "lab@x.com, b@x.com', '"lab@x.com, b@x.com'],
    ['a comment without its end, which holds what follows', 'good@x.com, lab@x.com (day, b@x.com', 'lab@x.com (day, b@x.com'],
    ['a control character', 'good@x.com, \u0001', '\u0001'],
  ])('tells %s from the recipient it can read', (_what, list, unread) => {
    const recipients = readRecipients(list);

    expect(recipients.unread).toEqual([unread]);
    expect(recipients.readable).toHaveLength(1);
    expect(recipients.readable[0]).toContain('good@x.com');
  });
});
