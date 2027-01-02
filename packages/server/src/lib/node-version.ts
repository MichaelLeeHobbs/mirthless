/** The first minor version of each line from which Node builds a proxied request from the host of its options (D-701). */
const FIRST_MINOR: Readonly<Record<number, number>> = { 24: 19, 26: 5 };

/** Why the server does not run on a Node version, or null. `engines.node` in the root package.json says the same. */
export function nodeVersionProblem(version: string): string | null {
  const [major = 0, minor = 0] = version.split('.').map(Number);
  if (major > 26 || minor >= (FIRST_MINOR[major] ?? Infinity)) return null;
  return `GalvaniGraph needs Node.js 24.19.0 or later of the 24 line, or 26.5.0 or later. This is Node.js ${version}.`;
}
