/** A result leaves the sandbox as JSON data, except a parsed message, whose text its own `toString` gives. */
export function isMessageObject(value: object): boolean {
  return Object.hasOwn(value, 'toString') && typeof value.toString === 'function';
}

/** What a script returned, as text; '' when it returned nothing. */
export function scriptText(value: unknown): string {
  if (value === null || value === undefined) return '';
  return typeof value !== 'object' || isMessageObject(value) ? String(value) : JSON.stringify(value);
}
