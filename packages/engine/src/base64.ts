import { codePointName, trimEndOf } from '@galvanigraph/core-util';

/** Node leaves out what is not base64, without an error, and stops at the padding. Spaces between words are not base64. */
export function decodeBase64(text: string): Buffer {
  const compact = text.split(/[\r\n]+/).map((line) => line.trim()).join('');
  const digits = trimEndOf(compact, '=');
  const other = /[^A-Za-z0-9+/_-]/u.exec(digits);
  if (other !== null) throw new Error(`The content is not base64: it holds the character ${codePointName(other[0])}`);
  if (digits.length % 4 === 1 || compact.length - digits.length > 2) throw new Error('The content is not base64: its length is that of no base64 text');
  return Buffer.from(digits, 'base64');
}
