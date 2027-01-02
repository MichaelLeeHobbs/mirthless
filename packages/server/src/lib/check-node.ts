// Import it first in a program that must not begin its work on a Node version that the server does not run on.

import { nodeVersionProblem } from './node-version.js';

const problem = nodeVersionProblem(process.versions.node);
if (problem !== null) {
  // eslint-disable-next-line no-console -- Before the settings of the log are read.
  console.error(problem);
  process.exit(1);
}
