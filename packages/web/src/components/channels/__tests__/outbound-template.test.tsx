import { useState, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('../source/TransformerStepEditor.js', () => ({ TransformerStepEditor: () => null }));
const { SourceTransformerSection } = await import('../source/SourceTransformerSection.js');
const { DestinationTransformerSection } = await import('../destinations/DestinationTransformerSection.js');
const { createDefaultTransformer, transformerHasContent } = await import('../source/types.js');
type Values = ReturnType<typeof createDefaultTransformer>;

afterEach(cleanup);

describe.each([['source', SourceTransformerSection], ['destination', DestinationTransformerSection]])('the outbound template of a %s transformer', (_where, Section) => {
  function show(initial: Partial<Values> = {}): { readonly saved: () => Values } {
    let current: Values = { ...createDefaultTransformer(), ...initial };
    function Host(): ReactNode {
      const [value, setValue] = useState(current);
      return <Section transformer={value} onChange={(next) => { current = next; setValue(next); }} />;
    }
    render(<Host />);
    return { saved: () => current };
  }
  const field = (): HTMLTextAreaElement => screen.getByLabelText<HTMLTextAreaElement>('Outbound Template');

  it('is saved as typed, and as none once it is cleared', () => {
    const { saved } = show();
    fireEvent.change(field(), { target: { value: '{"id":""}' } });
    expect(saved().outboundTemplate).toBe('{"id":""}');
    fireEvent.change(field(), { target: { value: '' } });
    expect(saved().outboundTemplate).toBeNull();
    expect(transformerHasContent(saved())).toBe(false);
  });

  it('keeps the line ends an import brought', () => {
    const { saved } = show({ outboundTemplate: 'MSH|a\rPID|1' });
    fireEvent.change(field(), { target: { value: 'MSH|a\nPID|1||7' } });
    expect(saved().outboundTemplate).toBe('MSH|a\rPID|1||7');
  });

  it('is named in the closed section, unless it is blank', () => {
    show({ outboundTemplate: '<a/>' });
    expect(screen.getByText('No transformer steps, outbound template')).toBeTruthy();
    cleanup();
    show({ outboundTemplate: ' \n' });
    expect(screen.queryByText('No transformer steps, outbound template')).toBeNull();
  });

  it('has the separators of a Delimited one', () => {
    const { saved } = show({ outboundDataType: 'DELIMITED' });
    expect(screen.queryByLabelText('Column delimiter')).toBeNull();
    fireEvent.change(field(), { target: { value: '1|a' } });
    fireEvent.change(screen.getByLabelText('Column delimiter'), { target: { value: '|' } });
    expect(saved().outboundProperties).toMatchObject({ delimited: { columnDelimiter: '|' } });
    expect(saved().inboundProperties).toEqual({});
  });
});
