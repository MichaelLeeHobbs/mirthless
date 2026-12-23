// How long a Mirth sender waits for its partner's answer, as the `responseTimeout` it gets here.

import { MAX_TIMER_DELAY_MS } from '@galvanigraph/core-models';
import { SEND_BACKSTOP_MS } from '../lib/send-backstop.js';
import { numberOrReference } from './mirth-xml.js';

export interface AnswerWait {
  readonly properties: { readonly responseTimeout?: number | string };
  /** What of it differs here, to follow the sender's name. */
  readonly warning: string | null;
}

/** `written` is Mirth's setting, in which 0 is no limit; an export without one runs on `mirthDefault`. */
export function answerWait(written: string, mirthDefault: number): AnswerWait {
  const wait = numberOrReference(written.trim() || String(mirthDefault));
  if (typeof wait === 'string') {
    return wait.includes('${') ? { properties: { responseTimeout: wait }, warning: null }
      : { properties: {}, warning: `waits "${wait}" for an answer in Mirth, which is no number here; GalvaniGraph waits 30 seconds unless responseTimeout is set` };
  }
  if (wait > 0 && wait <= MAX_TIMER_DELAY_MS) return { properties: { responseTimeout: wait }, warning: null };
  return {
    properties: { responseTimeout: SEND_BACKSTOP_MS },
    warning: `waits ${wait === 0 ? 'for an answer without a limit' : `up to ${String(wait)} ms for an answer`} in Mirth; GalvaniGraph gives up after ${String(SEND_BACKSTOP_MS / 60_000)} minutes unless responseTimeout is set higher`,
  };
}
