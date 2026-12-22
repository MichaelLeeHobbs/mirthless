/** A `datetime-local` input's value, to the second. The browser runs in this machine's time zone. */
export function localTime(when: Date): string {
  return new Date(when.getTime() - when.getTimezoneOffset() * 60_000).toISOString().slice(0, 19);
}
