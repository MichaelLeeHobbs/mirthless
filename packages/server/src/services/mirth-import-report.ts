// What a person reads of each channel in the preview of a Mirth import, and in its result (#848).

import type { ChannelExportEntry, MirthChannelReport, MirthDraftReport } from '@galvanigraph/core-models';

interface ConvertedChannel {
  readonly channel: Pick<ChannelExportEntry, 'id' | 'name'>;
  readonly holds: readonly string[];
  readonly drafts: readonly MirthDraftReport[];
  readonly disabledInMirth: boolean;
}

/** `warnings` are the channel's own but for the one on its drafts, in the words of the import, which name it and give each hold a second time. */
export function channelReport({ channel: { id, name }, holds, drafts, disabledInMirth }: ConvertedChannel, warnings: readonly string[]): MirthChannelReport {
  return { id, name, isHere: null, disabledInMirth, holds, warnings: withoutName(name, warnings.filter((warning) => !holds.some((hold) => tells(warning, hold)))), drafts, outcome: null };
}

/** A hold of a connector has all its reasons in one text, "its HTTP Listener ...; it ...", and a warning has one of them. */
function tells(warning: string, hold: string): boolean {
  return warning.includes(hold) || hold.replace(/^its /, '').split('; it ').some((reason) => warning.endsWith(reason));
}

/** A warning about the channel without the name, for a list that is under the name. */
export function withoutName(name: string, warnings: readonly string[]): readonly string[] {
  const prefix = `Channel "${name}": `;
  return [...new Set(warnings.map((warning) => (warning.startsWith(prefix) ? warning.slice(prefix.length) : warning)))];
}
