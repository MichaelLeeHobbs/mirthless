import { randomBytes } from 'node:crypto';
import * as path from 'node:path';

/** An association's id is this and the correlation id of the message made of it. */
export const ASSOCIATION_PREFIX = 'assoc-';

/**
 * Channels may share a storage directory, and an image of the wrong one must not go. Not the whole id: with the
 * longest UID the name would pass the 143 bytes that an eCryptfs folder takes, as on an encrypted share of a NAS.
 */
const channelPart = (channelId: string): string => `${channelId.slice(0, 8)}${channelId.slice(-12)}`;
const NAME = /_([0-9a-f]{20})_([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})_[0-9a-f]{8}(_keep)?\.dcm$/;

/**
 * A name that no other file gets, not even once this one is gone: a message names its image by the
 * path alone, and can be sent and finished again long after (#748). It holds the correlation id of
 * that message, by which its listener finds out when the image is done with (#753). A UID holds no
 * underscore, so what is before the first is the UID. `keep` is for an image that stays whatever happens.
 */
export function imageFileName({ uid, channelId, correlationId, keep }: { readonly uid: string; readonly channelId: string; readonly correlationId: string; readonly keep: boolean }): string {
  return `${uid}_${channelPart(channelId)}_${correlationId}_${randomBytes(4).toString('hex')}${keep ? '_keep' : ''}.dcm`;
}

export function isKept(filePath: string): boolean {
  return NAME.exec(path.basename(filePath))?.[3] !== undefined;
}

/** The correlation id in the name of an image that this channel stored, or null for any other file. */
export function correlationIdOf(filePath: string, channelId: string): string | null {
  const [, channel, correlationId] = NAME.exec(path.basename(filePath)) ?? [];
  return correlationId !== undefined && channel === channelPart(channelId) ? correlationId : null;
}
