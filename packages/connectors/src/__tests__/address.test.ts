import { describe, expect, it } from 'vitest';
import { fillAddress, fillUrl } from '../address.js';
import { isUnsendable } from '../base.js';

const variables = {
  id: 'A/1 ?x#é', host: 'partner.example', hostPort: '[::1]:8443', base: 'https://partner.example/api', n: 7, none: null, empty: '',
  up: '..', here: '.', evil: 'other.example/x', user: 'a@other.example', back: 'other\\', query: 'https://partner.example/api?k=1', fragment: 'https://partner.example/api#',
};

function refusal(run: () => string): string {
  try {
    return `not refused: ${run()}`;
  } catch (err: unknown) {
    return isUnsendable(err) ? err.message : `another error: ${String(err)}`;
  }
}

describe('fillAddress', () => {
  it('fills what the message has, as it is', () => {
    expect(fillAddress('${ host }, b${n}@x.example', { variables })).toBe('partner.example, b7@x.example');
    expect(fillAddress('no reference', {})).toBe('no reference');
  });

  it.each(['missing', 'none', 'toString', ''])('refuses the send for a name without a value, and says which: "%s"', (name) => {
    const text = `a@x.example, \${${name}}`;
    expect(refusal(() => fillAddress(text, { variables }))).toBe(`The message has no value for \${${name}}, which decides where it goes; nothing was sent`);
    expect(refusal(() => fillAddress(text, {}))).toContain(`\${${name}}`);
  });

  it('refuses a value cut through a character', () => {
    expect(refusal(() => fillAddress('${half}', { variables: { half: 'x\ud83d' } }))).toContain('nothing was sent');
  });
});

describe('fillUrl', () => {
  it.each([
    ['https://h.example/p/${id}/x', 'https://h.example/p/A%2F1%20%3Fx%23%C3%A9/x'],
    ['https://h.example/p?q=${id}&n=${n}', 'https://h.example/p?q=A%2F1%20%3Fx%23%C3%A9&n=7'],
    ['https://h.example/${empty}', 'https://h.example/'],
    ['https://h.example/p?dots=${up}', 'https://h.example/p?dots=..'],
    ['https://${host}/p/${id}', 'https://partner.example/p/A%2F1%20%3Fx%23%C3%A9'],
    ['https://${hostPort}/p', 'https://[::1]:8443/p'],
    ['https://h.example:${n}/p', 'https://h.example:7/p'],
    ['${base}/p/${id}', 'https://partner.example/api/p/A%2F1%20%3Fx%23%C3%A9'],
    [' ${base}', ' https://partner.example/api'],
    ['${query}&n=${n}', 'https://partner.example/api?k=1&n=7'],
  ])('keeps each value in its part of %s', (template, filled) => {
    expect(fillUrl(template, { variables })).toBe(filled);
  });

  it.each([
    ['https://${evil}/p', 'evil', 'in the host of a URL'],
    ['https://${user}/p', 'user', 'in the host of a URL'],
    ['https://${back}/p', 'back', 'in the host of a URL'],
    ['https://${empty}/p', 'empty', 'in the host of a URL'],
    ['${base}${evil}', 'evil', 'in the host of a URL'],
    ['https://h.example/p/${up}/x', 'up', 'in the path of a URL'],
    ['https://h.example/p/${here}', 'here', 'in the path of a URL'],
    ['${query}/p', 'query', 'before a path, as it holds a ? or #'],
    ['${fragment}/p', 'fragment', 'before a path, as it holds a ? or #'],
  ])('refuses a value that would move the rest of %s', (template, name, where) => {
    expect(refusal(() => fillUrl(template, { variables }))).toBe(`The value of \${${name}} cannot stand ${where}; nothing was sent`);
  });

  it('refuses a name without a value in any part', () => {
    for (const template of ['${missing}/p', 'https://${missing}/p', 'https://h.example/${missing}', 'https://h.example/p?q=${missing}']) {
      expect(refusal(() => fillUrl(template, { variables }))).toContain('has no value for ${missing}');
    }
  });
});
