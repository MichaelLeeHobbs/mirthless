/** What to say of an exported file that holds fewer rows than matched, or null. `advice` is how to get the others. */
export function cutExport(headers: Headers, what: string, advice: string): string | null {
  if (headers.get('X-Export-Truncated') !== 'true') return null;
  const number = (name: string): string => Number(headers.get(name)).toLocaleString('en-US');
  return `The exported file is incomplete: it holds the newest ${number('X-Export-Count')} of the ${number('X-Export-Matched')} ${what} that matched. ${advice}`;
}
