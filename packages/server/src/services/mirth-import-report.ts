// What a person reads of each channel in the preview of a Mirth import, and in its result (#848).

import type { ChannelExportEntry, MirthChannelReport } from '@galvanigraph/core-models';

interface ConvertedChannel {
  readonly channel: Pick<ChannelExportEntry, 'id' | 'name'>;
  readonly holds: readonly string[];
  readonly disabledInMirth: boolean;
}

/** `warnings` are the channel's own, in the words of the import, which name it and give each hold a second time. */
export function channelReport({ channel: { id, name }, holds, disabledInMirth }: ConvertedChannel, warnings: readonly string[]): MirthChannelReport {
  return { id, name, disabledInMirth, holds, warnings: withoutName(name, warnings.filter((warning) => !holds.some((hold) => warning.includes(hold)))), drafts: [], outcome: null };
}

/** A warning about the channel without the name, for a list that is under the name. */
export function withoutName(name: string, warnings: readonly string[]): readonly string[] {
  const prefix = `Channel "${name}": `;
  return [...new Set(warnings.map((warning) => (warning.startsWith(prefix) ? warning.slice(prefix.length) : warning)))];
}
