// What a message fills into a setting that decides where it goes (D-482).

import { hasPlaceholderText, placeholderText, recordLookup, replacePlaceholders } from '@galvanigraph/core-util';
import { UnsendableError, wholeCharacters, type ConnectorMessage } from './base.js';

type Filled = Pick<ConnectorMessage, 'variables'>;

function valueOf(name: string, message: Filled): string {
  const value = name === '' ? undefined : recordLookup(message.variables ?? {})(name);
  if (hasPlaceholderText(value)) return wholeCharacters(placeholderText(value));
  throw new UnsendableError(`The message has no value for \${${name}}, which decides where it goes; nothing was sent`);
}

/** As `fillVariables`, but a name the message has no value for refuses the send. */
export function fillAddress(text: string, message: Filled): string {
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

/**
 * As {@link fillAddress}, for a URL: a value stays in the part of the URL it was put in (#512). One in the
 * path or the query is percent-encoded. One that starts the URL holds more than a part, so it goes in as it is.
 */
export function fillUrl(template: string, message: Filled): string {
  let written = '';
  let from = 0;
  return replacePlaceholders(template, (name, whole, at) => {
    const starts = template.slice(0, at).trim() === '';
    written += template.slice(from, at).trimStart();
    from = at + whole.length;
    const value = valueOf(name, message);
    if (starts) {
      if (template.startsWith('/', from) && /[?#]/.test(value)) throw refused(name, 'before a path, as it holds a ? or #');
      return value;
    }
    const part = partAfter(written);
    if (part === 'HOST') {
      if (value === '' || /[/?#@\\\s]/.test(value)) throw refused(name, 'in the host of a URL');
      return value;
    }
    // No encoding keeps a URL parser from taking these for a step up or down the path.
    if (part === 'PATH' && (value === '.' || value === '..')) throw refused(name, 'in the path of a URL');
    return encodeURIComponent(value);
  });
}
