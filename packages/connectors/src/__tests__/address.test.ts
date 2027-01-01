import { describe, expect, it } from 'vitest';
import { asWritten, fillAddress, fillUrl } from '../address.js';
import { isUnsendable } from '../base.js';

const variables = {
  id: 'A/1 ?x#é', host: 'partner.example', hostPort: '[::1]:8443', base: 'https://partner.example/api', n: 7, none: null, empty: '',
  up: '..', here: '.', evil: 'other.example/x', user: 'a@other.example', back: 'other\\', query: 'https://partner.example/api?k=1', fragment: 'https://partner.example/api#',
  dir: 'https://partner.example/api/', more: '1&all=true+x y', scheme: 'https', encodedUp: '%2e%2e', port: 'x:y',
};

function refusal(run: () => string): string {
  try {
    return `not refused: ${run()}`;
  } catch (err: unknown) {
    return isUnsendable(err) ? err.message : `another error: ${String(err)}`;
  }
}

describe('asWritten', () => {
  it.each([
    ['https://lab:${password}@h.example/${id}', 'https://lab:${password}@h.example/%24%7Bid%7D'],
    ['https://lab:${lab pw}@h.example/', 'https://lab:${lab_pw}@h.example/'],
    ['https://h.example/${a b}?q=${#c}', 'https://h.example/%24%7Ba_b%7D?q=%24%7B_c%7D'],
  ])('fills a URL that some message can fill: %s', (url, filled) => {
    expect(fillUrl(url, asWritten([url]))).toBe(filled);
  });

  it.each(['https://h.example/${id', 'https://h.example/${}'])('leaves one that no message can fill refused: %s', (url) => {
    expect(refusal(() => fillUrl(url, asWritten([url])))).toContain('nothing was sent');
  });
});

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
    ['${query}&n=${more}', 'https://partner.example/api?k=1&n=1%26all%3Dtrue%2Bx%20y'],
    ['${query}&n=${empty}', 'https://partner.example/api?k=1&n='],
    ['${dir}${id}', 'https://partner.example/api/A%2F1%20%3Fx%23%C3%A9'],
    ['${dir}${encodedUp}', 'https://partner.example/api/%252e%252e'],
    ['${base}${evil}', 'https://partner.example/apiother.example%2Fx'],
    ['${scheme}://${host}/${n}', 'https://partner.example/7'],
    ['${empty}${base}', 'https://partner.example/api'],
  ])('keeps each value in its part of %s', (template, filled) => {
    expect(fillUrl(template, { variables })).toBe(filled);
  });

  it.each([
    ['https://${evil}/p', 'evil', 'in the host of a URL'],
    ['https://${user}/p', 'user', 'in the host of a URL'],
    ['https://${back}/p', 'back', 'in the host of a URL'],
    ['https://${empty}/p', 'empty', 'in the host of a URL'],
    ['${scheme}://${evil}', 'evil', 'in the host of a URL'],
    ['${dir}${up}', 'up', 'in the path of a URL'],
    ['https://h.example/p/${up}/x', 'up', 'in the path of a URL'],
    ['https://h.example/p/${here}', 'here', 'in the path of a URL'],
    ['${query}/p', 'query', 'before a path, as it holds a ?'],
    ['${fragment}/p', 'fragment', 'before the rest of a URL, as it holds a #'],
    ['${fragment}?n=${n}', 'fragment', 'before the rest of a URL, as it holds a #'],
  ])('refuses a value that would move the rest of %s', (template, name, where) => {
    expect(refusal(() => fillUrl(template, { variables }))).toBe(`The value of \${${name}} cannot stand ${where}; nothing was sent`);
  });

  it.each(['${empty}/p', 'https://${port}/p', '${host}/p'])('refuses a URL that is none with the values in it: %s', (template) => {
    expect(refusal(() => fillUrl(template, { variables }))).toBe('The URL is not valid with the values of this message in it; nothing was sent');
  });

  it('refuses a reference without its end, in a URL and any other address', () => {
    for (const fill of [fillUrl, fillAddress]) expect(refusal(() => fill('https://h.example/${id', { variables }))).toContain('without its }');
  });

  it('refuses a name without a value in any part', () => {
    for (const template of ['${missing}/p', 'https://${missing}/p', 'https://h.example/${missing}', 'https://h.example/p?q=${missing}']) {
      expect(refusal(() => fillUrl(template, { variables }))).toContain('has no value for ${missing}');
    }
  });
});
