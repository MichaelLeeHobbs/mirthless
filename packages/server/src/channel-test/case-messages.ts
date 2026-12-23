// Between the server and the process that runs a test.

import type { ChannelTestResult } from '@galvanigraph/core-models';

/** On its error output, before it ends itself. */
export const TOO_MUCH_MEMORY = 'channel test: too much memory\n';

/** From the process. READY: it has loaded, and waits for its case. */
export type CaseMessage =
  | { readonly type: 'READY' }
  | { readonly type: 'DONE'; readonly result: ChannelTestResult }
  | { readonly type: 'FAILED'; readonly error: string };
