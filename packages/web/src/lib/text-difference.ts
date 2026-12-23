export interface SplitText {
  readonly start: string;
  /** Empty when the other text has only more. */
  readonly differs: string;
  readonly end: string;
}

const isHalf = (text: string, at: number): boolean => /[\uD800-\uDBFF]/.test(text.charAt(at - 1)) && /[\uDC00-\uDFFF]/.test(text.charAt(at));

/** Two texts, each split into what both start with, what differs, and what both end with. */
export function splitAtDifference(before: string, after: string): readonly [SplitText, SplitText] {
  const shorter = Math.min(before.length, after.length);
  let start = 0;
  while (start < shorter && before.charAt(start) === after.charAt(start)) start += 1;
  if (isHalf(before, start) || isHalf(after, start)) start -= 1;
  let end = 0;
  while (end < shorter - start && before.charAt(before.length - 1 - end) === after.charAt(after.length - 1 - end)) end += 1;
  if (isHalf(before, before.length - end) || isHalf(after, after.length - end)) end -= 1;
  const split = (text: string): SplitText => ({ start: text.slice(0, start), differs: text.slice(start, text.length - end), end: text.slice(text.length - end) });
  return [split(before), split(after)];
}
