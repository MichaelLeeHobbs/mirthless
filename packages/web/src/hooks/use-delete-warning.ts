import { DELETE_WARNING, DICOM_DELETE_WARNING } from '../lib/message-delete.js';
import { useChannels } from './use-channels.js';

/** What a dialog says before messages of the channel are deleted. A deleted channel is not in the list, and may have been one with DICOM images. */
export function useDeleteWarning(channelId: string): string {
  const channel = useChannels().data?.find(({ id }) => id === channelId);
  return channel === undefined || channel.sourceConnectorType === 'DICOM' ? `${DICOM_DELETE_WARNING} ${DELETE_WARNING}` : DELETE_WARNING;
}
