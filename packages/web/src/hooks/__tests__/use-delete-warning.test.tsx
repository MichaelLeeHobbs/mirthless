import { describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';

const listed = [{ id: 'dicom', sourceConnectorType: 'DICOM' }, { id: 'hl7', sourceConnectorType: 'TCP_MLLP' }];
vi.mock('../use-channels.js', () => ({ useChannels: () => ({ data: listed }) }));

const { useDeleteWarning } = await import('../use-delete-warning.js');
const warningFor = (channelId: string): string => renderHook(() => useDeleteWarning(channelId)).result.current;

describe('the warning before messages are deleted', () => {
  it.each(['dicom', 'a channel that was deleted'])('says what becomes of a stored image for %s', (channelId) => {
    expect(warningFor(channelId)).toContain('DICOM image');
    expect(warningFor(channelId)).toContain('cannot be undone');
  });

  it('says nothing of images for a channel that stores none', () => {
    expect(warningFor('hl7')).not.toContain('DICOM');
    expect(warningFor('hl7')).toContain('cannot be undone');
  });
});
