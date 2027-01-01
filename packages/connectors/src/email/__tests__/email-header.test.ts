import { describe, it, expect } from 'vitest';
import { envelopeOf } from '../email-header.js';

function email(...header: readonly string[]): Buffer {
  return Buffer.from([...header, '', 'Subject: in the body'].join('\r\n'));
}

describe('the envelope of an email', () => {
  it('is read from its header', () => {
    expect(envelopeOf(email('From: "Lab, Main" <lab@hospital.org>', 'To: Clinic <in@clinic.org>, other@clinic.org', 'Date: Thu, 15 Jan 2026 10:30:00 +0200', 'Subject: Results'))).toEqual({
      subject: 'Results', from: 'lab@hospital.org', to: 'in@clinic.org', date: '2026-01-15T08:30:00.000Z',
    });
  });

  it('is empty where the header says nothing, and takes nothing from the body', () => {
    expect(envelopeOf(email('X-Other: 1'))).toEqual({ subject: '', from: '', to: '', date: '' });
    expect(envelopeOf(Buffer.from('raw'))).toEqual({ subject: '', from: '', to: '', date: '' });
  });

  it.each([
    ['encoded words', 'Subject: =?utf-8?Q?J=C3=B6rg?= =?iso-8859-1?B?9g==?=', 'Jörgö'],
    ['a folded line', 'Subject: Lab\r\n Results', 'Lab Results'],
    ['a line folded with a tab', 'Subject: Lab\r\n\tResults', 'Lab Results'],
    ['UTF-8 as it is', 'Subject: Jörg', 'Jörg'],
    ['any case', 'SUBJECT: Results', 'Results'],
    ['no space', 'Subject:Results', 'Results'],
  ])('has a subject in %s', (_what, header, subject) => {
    expect(envelopeOf(email(header)).subject).toBe(subject);
  });

  it('has a subject in bytes that are not UTF-8', () => {
    expect(envelopeOf(Buffer.from('Subject: J\xf6rg\r\n\r\n', 'latin1')).subject).toBe('Jörg');
  });

  it('is of the first field of a name', () => {
    expect(envelopeOf(email('Subject: one', 'Subject: two')).subject).toBe('one');
  });

  it.each([
    ['Lab @ Night <lab@hospital.org>', 'lab@hospital.org'],
    ['jane@home.org <noreply@hospital.org>', 'noreply@hospital.org'],
    ['<lab@hospital.org> Lab', 'lab@hospital.org'],
    ['lab@hospital.org Lab', 'lab@hospital.org'],
    ['jane@home.org <noreply@hospital.org>, other@clinic.org', 'noreply@hospital.org'],
    ['Doe, Jane @ Lab <jane@hospital.org>', 'jane@hospital.org'],
    ['Lab; Night <lab@hospital.org>', 'lab@hospital.org'],
    ['Lab; Jane @ Night <lab@hospital.org>', 'lab@hospital.org'],
    ['Doe, M.D., Jane @ Lab <jane@hospital.org>, other@clinic.org', 'jane@hospital.org'],
    ['qqqqq@home.org <"abc"@hospital.org>', 'abc@hospital.org'],
  ])('has the address of %j, whose name should have quotes', (from, address) => {
    expect(envelopeOf(email(`From: ${from}`)).from).toBe(address);
  });

  // A channel may filter on these, as it does to tell a bounce.
  it.each([
    ['<MAILER-DAEMON>', 'MAILER-DAEMON'],
    ['Mail Delivery System <MAILER-DAEMON>', 'MAILER-DAEMON'],
    ['"(Cron Daemon)" <root>', 'root'],
    ['<mailto:lab@hospital.org>', 'mailto:lab@hospital.org'],
    ["'lab@hospital.org'", 'lab@hospital.org'],
    ["Lab 'lab@hospital.org'", 'lab@hospital.org'],
    ["'lab@hospital.org' Lab", 'lab@hospital.org'],
    ['Lab lab@hospital.org Night', 'lab@hospital.org'],
    ['Lab\u00a0lab@hospital.org', 'lab@hospital.org'],
    ['lab@hospital.org\u00a0Lab', 'lab@hospital.org'],
    ['"lab@hospital.org" Lab', 'lab@hospital.org'],
    ['"lab@hospital.org"', 'lab@hospital.org'],
    ['"Lab <lab@hospital.org>"', 'lab@hospital.org'],
  ])('has the one thing that %j can mean', (from, sender) => {
    expect(envelopeOf(email(`From: ${from}`)).from).toBe(sender);
  });

  it.each([
    'lab at hospital.org', '<lab@hospital.org> <icu@hospital.org>', 'lab@hospital.org icu@hospital.org', 'Lab (night <lab@hospital.org>', 'MAILER-DAEMON', '"lab@hospital.org icu@hospital.org"', '<root> <lab>',
    'lab at hospital.org, Jane <jane@hospital.org>', 'lab at hospital.org; Jane <jane@hospital.org>', 'Doe, jane@hospital.org', 'Lab <"icu@hospital.org".example.net>',
    'lab at hospital.org, icu@hospital.org', 'lab at hospital.org, Jane @ Lab <jane@hospital.org>',
    'Doe, Jane @ Lab', '<lab@hospital.org> icu@hospital.org', '<lab@hospital.org> "icu@hospital.org"', 'lab@hospital.org "icu@hospital.org"', 'lab@hospital.org <root> icu@hospital.org', '<"abc"@hospital.org> qqqqq@hospital.org',
  ])('has no address for %j, where none stands by itself', (from) => {
    expect(envelopeOf(email(`From: ${from}`)).from).toBe('');
  });

  it.each(['undisclosed-recipients:;', 'Team: in@clinic.org, other@clinic.org;', 'Lab: Night <lab@hospital.org>'])('has no address for the group %j', (to) => {
    expect(envelopeOf(email(`To: ${to}`)).to).toBe('');
  });

  it('has the header\'s own text for a date that is none', () => {
    expect(envelopeOf(email('Date: yesterday')).date).toBe('yesterday');
  });

  it('is read from lines that end without a carriage return', () => {
    expect(envelopeOf(Buffer.from('Subject: Results\nTo: in@clinic.org\n\nbody'))).toMatchObject({ subject: 'Results', to: 'in@clinic.org' });
  });

  it('has the start of a field that is too long', () => {
    expect(envelopeOf(email(`Subject: ${'a'.repeat(70_000)}`)).subject).toBe('a'.repeat(65_535));
  });

  it('is looked for in the first MiB', () => {
    const long = `X-Long: ${'a'.repeat(1_048_576)}`;
    expect(envelopeOf(email('To: in@clinic.org', long, 'Subject: too far'))).toMatchObject({ to: 'in@clinic.org', subject: '' });
  });

  it('has the first address of a very long list', () => {
    expect(envelopeOf(email(`To: ${'a@b.org, '.repeat(100_000)}c@d.org`, 'Subject: after it'))).toMatchObject({ to: 'a@b.org', subject: 'after it' });
  });
});
