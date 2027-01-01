import { describe, it, expect } from 'vitest';
import { readRecipients, readSender } from '../recipients.js';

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
    ['a named recipient as the first of a group', 'Ward: Lab <a@x.com>;', ['Ward: Lab <a@x.com>']],
    ['a quoted name that is another address', '"jane@home.com" <noreply@x.com>', ['"jane@home.com" <noreply@x.com>']],
    ['a quoted part before the @', '"john, doe"@x.com', ['"john, doe"@x.com']],
    ['a comment that holds an address', 'lab@x.com (was b@x.com)', ['lab@x.com (was b@x.com)']],
    ['a folded line', 'The Lab\r\n <lab@x.com>', ['The Lab\r\n <lab@x.com>']],
    ['an address with a dot at its end', 'lab@x.com.', ['lab@x.com.']],
    ['one in a list with a dot at its end', 'ok@z.com, Lab <lab@x.com.>', ['ok@z.com', 'Lab <lab@x.com.>']],
    ['an address with an invisible character pasted after it', 'lab@x.com\u200b, Lab <icu@x.com>\u2060', ['lab@x.com\u200b', 'Lab <icu@x.com>\u2060']],
    ['line breaks beside the commas', 'a@x.com,\nb@x.com\n', ['a@x.com', 'b@x.com']],
    ['an address at an IPv6 host', 'lab@[IPv6:::1]', ['lab@[IPv6:::1]']],
    ['characters outside ASCII', 'josé@x.com, a@münchen.de', ['josé@x.com', 'a@münchen.de']],
    ['nothing', ' ', []],
  ])('reads %s', (_what, list, readable) => {
    expect(readRecipients(list)).toEqual({ readable, unread: [], nobody: [] });
  });

  it('tells a group that names nobody from a recipient', () => {
    expect(readRecipients('undisclosed-recipients:;, a@x.com')).toEqual({ readable: ['a@x.com'], unread: [], nobody: ['undisclosed-recipients:'] });
  });

  // Each held a readable address, which hid that the other one got no email.
  it.each([
    'good@x.com\nlab at x.com',
    'good@x.com\r\nother@x.com',
    'Good <good@x.com>\nlab at x.com',
    'lab at x.com\nGood <good@x.com>',
    'lab at x.com\nWard: good@x.com',
    'good@x.com lab at x.com',
    'good@x.com other@x.com',
    'good@x.com Bob <bob@x.com>',
    'good@x.com <bob@x.com>',
    'good@x.com: bob@x.com',
    'good@x.com <>',
    '<good@x.com> <bob@x.com>',
    '<good@x.com> bob@x.com',
    '<<good@x.com>',
    'lab@x.com:;',
    'qqqqq@x.com <"abc"@x.com>',
    'la\u200bb@x.com',
  ])('reads nothing in %j, which may be more than one recipient', (entry) => {
    expect(readRecipients(entry)).toEqual({ readable: [], unread: [entry.replace(/;$/, '')], nobody: [] });
  });

  it.each([
    ['a word', 'good@x.com, not-an-address', 'not-an-address'],
    ['a word with a name', 'good@x.com, Lab <lab>', 'Lab <lab>'],
    ['nothing before the @', 'good@x.com, @x.com', '@x.com'],
    ['nothing after the @', 'good@x.com, lab@', 'lab@'],
    ['two @', 'good@x.com, a@b@x.com', 'a@b@x.com'],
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
    ['an address that a server cannot be told', 'good@x.com, "a<b"@x.com', '"a<b"@x.com'],
    ['a control character', 'good@x.com, \u0001', '\u0001'],
  ])('tells %s from the recipient it can read', (_what, list, unread) => {
    const recipients = readRecipients(list);

    expect(recipients.unread).toEqual([unread]);
    expect(recipients.readable).toHaveLength(1);
    expect(recipients.readable[0]).toContain('good@x.com');
  });
});

describe('readSender (#869)', () => {
  it.each([
    'lab@x.com', 'Doe, Jane <jane@x.com>', 'Doe, M.D., Jane <jane@x.com>', 'lab@x.com\u200b', 'lab@x.com.', 'Lab <lab@x.com.>', 'root@localhost', 'lab@[IPv6:::1]', 'The Lab <lab@x.com>', '"Lab, night" <lab@x.com>', '"a@b"@x.com', "'lab@x.com' <lab@x.com>",
  ])('reads %s', (from) => {
    expect(readSender(` ${from} `)).toBe(from);
  });

  // Mirth sends these, and so do we. nodemailer 11 reads no address in them as they are.
  it.each([
    ['Lab @ Night <lab@x.com>', '"Lab @ Night" <lab@x.com>'],
    ['noreply@x.com <lab@x.com>', '"noreply@x.com" <lab@x.com>'],
    ['<lab@x.com> Lab', '"Lab" <lab@x.com>'],
    ['"Lab, \\"A\\"" @ Night (day) <lab@x.com>', '"Lab, A @ Night" <lab@x.com>'],
    ['Lab @\r\n Night <lab@x.com>', '"Lab @ Night" <lab@x.com>'],
    ['🧪 Lab @ Night <lab@x.com>', '"🧪 Lab @ Night" <lab@x.com>'],
    ['Doe; Jane @ Lab <jane@x.com>', '"Doe, Jane @ Lab" <jane@x.com>'],
    ['Doe, Jane @ Lab <jane@x.com>', '"Doe, Jane @ Lab" <jane@x.com>'],
    ['qqqqq@x.com <"abc"@x.com>', '"qqqqq@x.com" <"abc"@x.com>'],
  ])('puts the name in %j in quotes', (from, sender) => {
    expect(readSender(from)).toBe(sender);
  });

  it.each([
    '', '<>', 'lab at x.com', 'lab@x.com, icu@x.com', 'lab@x.com, icu', 'lab@x.com icu@x.com', 'nobody:;', 'nobody:;, lab@x.com', 'Ward: lab@x.com', '<lab@x.com> <icu@x.com>', '"lab@x.com',
    '@x.com', 'lab@', 'Lab <lab>', 'Lab <mailto:lab@x.com>', 'lab@x.com..', '<@x.com>', 'a@b@x.com', 'lab@x.com\nLab', 'Lab @ Night <"v@example.com".attacker.net>',
    'Doe, Jane', 'Doe, jane@x.com', 'Doe,jane@x.com', 'Doe; jane@x.com', 'lab at x.com; Jane <jane@x.com>', 'Doe, Jane <jane@x.com>, icu@x.com', 'Doe, Jane <jane@x.com>, Lab', 'lab@x.com, Jane <jane@x.com>',
    'lab at x.com, Jane <jane@x.com>', 'Doe @ Lab, Jane <jane@x.com>', '"a<b"@x.com', 'Lab <"a>b"@x.com>', 'Doe, "Jane <jane@x.com>',
    '<lab@x.com> icu@x.com', '<lab@x.com>icu@x.com', '<lab@x.com> "icu@x.com"', '<"abc"@x.com> qqqqq@x.com',
  ])('reads no sender in %j', (from) => {
    expect(readSender(from)).toBeNull();
  });
});
