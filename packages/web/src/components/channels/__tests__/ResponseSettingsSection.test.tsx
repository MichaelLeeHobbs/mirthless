import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { useForm } from 'react-hook-form';
import type { ReactNode } from 'react';
import { ResponseSettingsSection } from '../source/ResponseSettingsSection.js';
import { NO_RESPONSE_DESTINATION } from '../../../lib/response-destination.js';
import type { ChannelFormData } from '../../../pages/ChannelEditorPage.js';

function Section({ mode }: { readonly mode: string }): ReactNode {
  const { control, formState } = useForm<ChannelFormData>({ defaultValues: { responseMode: mode, responseDestination: NO_RESPONSE_DESTINATION } as Partial<ChannelFormData> as ChannelFormData });
  return <ResponseSettingsSection control={control} errors={formState.errors} destinations={[]} />;
}

describe('the response mode of a channel', () => {
  it('None warns that a sender which waits for an acknowledgement may send again', () => {
    render(<Section mode="NONE" />);
    expect(screen.getByRole('alert').textContent).toContain('may send the message again');
  });

  it.each([
    ['POSTPROCESSOR', 'Postprocessor (what the script returns)', 'Errors are reported to the sender as with After destinations.'],
    ['DESTINATION', 'Destination (the answer that one destination got)', 'Errors are reported to the sender as with After destinations.'],
    ['AUTO_BEFORE', 'On receipt', 'The sender gets a success as soon as the message is stored.'],
  ])('%s is shown as "%s", with what it does', (mode, label, help) => {
    render(<Section mode={mode} />);
    expect(screen.getByText(label)).toBeTruthy();
    expect(screen.getByText(help, { exact: false })).toBeTruthy();
  });

  it.each(['AUTO_AFTER_DESTINATIONS', 'POSTPROCESSOR'])('%s does not', (mode) => {
    render(<Section mode={mode} />);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
