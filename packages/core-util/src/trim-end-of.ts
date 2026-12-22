/**
 * The text without any of these characters at its end. A pattern such as `/0+$/` tries every start in a run, so a
 * long run that is not at the end takes it time that grows with the square of the run.
 */
export function trimEndOf(text: string, characters: string): string {
  let end = text.length;
  while (end > 0 && characters.includes(text.charAt(end - 1))) end -= 1;
  return text.slice(0, end);
}
