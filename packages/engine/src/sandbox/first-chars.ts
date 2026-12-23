/** A copy of its own: a part of a string keeps all of that in memory. */
export function firstChars(text: string, max: number): string {
  const first = Buffer.from(text.slice(0, max), 'utf16le').toString('utf16le');
  const cut = text.length - first.length;
  return cut > 0 ? `${first}... (${String(cut)} more characters)` : first;
}
