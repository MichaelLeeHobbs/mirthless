import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { useForm } from 'react-hook-form';
import type { ReactNode } from 'react';
import { ResponseSettingsSection } from '../source/ResponseSettingsSection.js';
import type { ChannelFormData } from '../../../pages/ChannelEditorPage.js';

function Section({ mode }: { readonly mode: string }): ReactNode {
  const { control, formState } = useForm<ChannelFormData>({ defaultValues: { responseMode: mode } as Partial<ChannelFormData> as ChannelFormData });
  return <ResponseSettingsSection control={control} errors={formState.errors} />;
}

describe('the response mode of a channel', () => {
  it('None warns that a sender which waits for an acknowledgement may send again', () => {
    render(<Section mode="NONE" />);
    expect(screen.getByRole('alert').textContent).toContain('may send the message again');
  });

  it.each(['AUTO_AFTER_DESTINATIONS', 'POSTPROCESSOR'])('%s does not', (mode) => {
    render(<Section mode={mode} />);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
