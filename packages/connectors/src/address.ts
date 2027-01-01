// What a message fills into a setting that decides where it goes (D-482).

import { hasPlaceholderText, placeholderNames, placeholderText, recordLookup, replacePlaceholders } from '@galvanigraph/core-util';
import { UnsendableError, wholeCharacters, type ConnectorMessage } from './base.js';

type Filled = Pick<ConnectorMessage, 'variables'>;

/**
 * Fills each name in these texts with its own placeholder, without what a login in a URL cannot hold.
 * What it cannot fill, no message can.
 */
export function asWritten(texts: readonly string[]): Filled {
  return { variables: Object.fromEntries(texts.flatMap(placeholderNames).map((name) => [name, `\${${name.replace(/[/?#@\\\s]/g, '_')}}`])) };
}

function valueOf(name: string, message: Filled): string {
  const value = name === '' ? undefined : recordLookup(message.variables ?? {})(name);
  if (hasPlaceholderText(value)) return wholeCharacters(placeholderText(value));
  throw new UnsendableError(`The message has no value for \${${name}}, which decides where it goes; nothing was sent`);
}

function refuseUnfinished(text: string): void {
  if (replacePlaceholders(text, () => '').includes('${')) throw new UnsendableError('The address holds a ${ without its }; nothing was sent');
}

/** As `fillVariables`, but a name the message has no value for refuses the send. */
export function fillAddress(text: string, message: Filled): string {
  refuseUnfinished(text);
  return replacePlaceholders(text, (name) => valueOf(name, message));
}

/** The part of a URL that comes after this start of it. */
function partAfter(start: string): 'HOST' | 'PATH' | 'QUERY' {
  const afterScheme = start.replace(/^[^/?#]*:\/\//, '');
  if (/[?#]/.test(afterScheme)) return 'QUERY';
  return afterScheme.includes('/') ? 'PATH' : 'HOST';
}

function refused(name: string, where: string): UnsendableError {
  return new UnsendableError(`The value of \${${name}} cannot stand ${where}; nothing was sent`);
}

function startOfUrl(name: string, value: string, rest: string): string {
  if (rest !== '' && value.includes('#')) throw refused(name, 'before the rest of a URL, as it holds a #');
  if (rest.startsWith('/') && value.includes('?')) throw refused(name, 'before a path, as it holds a ?');
  return value;
}

function partOfUrl(name: string, value: string, part: ReturnType<typeof partAfter>): string {
  if (part === 'HOST') {
    if (value === '' || /[/?#@\\\s]/.test(value)) throw refused(name, 'in the host of a URL');
    return value;
  }
  // No encoding keeps a URL parser from taking these for a step up or down the path.
  if (part === 'PATH' && (value === '.' || value === '..')) throw refused(name, 'in the path of a URL');
  return encodeURIComponent(value);
}

/**
 * As {@link fillAddress}, for a URL: a value stays in the part of the URL it was put in (#512). One in the
 * path or the query is percent-encoded. One that starts the URL holds more than a part, so it goes in as it is.
 */
export function fillUrl(template: string, message: Filled): string {
  refuseUnfinished(template);
  let written = '';
  let from = 0;
  const url = replacePlaceholders(template, (name, whole, at) => {
    written = (written + template.slice(from, at)).trimStart();
    from = at + whole.length;
    const value = valueOf(name, message);
    const filled = written === '' ? startOfUrl(name, value, template.slice(from)) : partOfUrl(name, value, partAfter(written));
    written += filled;
    return filled;
  });
  if (from > 0 && !URL.canParse(url)) throw new UnsendableError('The URL is not valid with the values of this message in it; nothing was sent');
  return url;
}
