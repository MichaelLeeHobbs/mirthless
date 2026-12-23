import { useState, type ReactNode } from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { darkTheme } from '../../../styles/theme.js';
import { TransformerStepEditor } from '../source/TransformerStepEditor.js';
import type { TransformerStepFormValues } from '../source/types.js';

afterEach(() => { cleanup(); });

const STEP: TransformerStepFormValues = {
  enabled: true, name: 'Copy MRN', type: 'MAPPER', script: '', language: 'JAVASCRIPT',
  sourceField: 'PID.3.1', targetField: 'mrn', targetMap: 'CHANNEL', defaultValue: '', replacements: [],
};

/** Renders the editor with state of its own; `current` is what it was last changed to. */
function renderStep(initial: Partial<TransformerStepFormValues> = {}): { current: TransformerStepFormValues } {
  const latest = { current: { ...STEP, ...initial } };
  function Host(): ReactNode {
    const [step, setStep] = useState(latest.current);
    latest.current = step;
    return (
      <TransformerStepEditor
        step={step} index={0} total={1}
        onChange={(updates) => { setStep({ ...step, ...updates }); }}
        onRemove={vi.fn()} onMoveUp={vi.fn()} onMoveDown={vi.fn()}
      />
    );
  }
  render(<ThemeProvider theme={darkTheme}><Host /></ThemeProvider>);
  const closed = screen.queryByRole('button', { expanded: false });
  if (closed) fireEvent.click(closed);
  return latest;
}

const field = (name: string): HTMLElement => screen.getByRole('textbox', { name });
const press = (name: string): void => { fireEvent.click(screen.getByRole('button', { name })); };

describe('the editor of a Mapper step', () => {
  it('changes the field, the variable and the default value', () => {
    const latest = renderStep();
    fireEvent.change(field('Source field'), { target: { value: 'PID.5.1' } });
    fireEvent.change(field('Variable'), { target: { value: 'name' } });
    fireEvent.change(field('Default value'), { target: { value: 'none' } });
    expect(latest.current).toEqual({ ...STEP, sourceField: 'PID.5.1', targetField: 'name', defaultValue: 'none' });
  });

  it('changes the map', () => {
    const latest = renderStep();
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Save in' }));
    fireEvent.click(screen.getByRole('option', { name: 'Response map ($r)' }));
    expect(latest.current.targetMap).toBe('RESPONSE');
  });

  it('adds, changes and removes replacements', () => {
    const latest = renderStep({ replacements: [{ pattern: 'a', replacement: 'b' }] });
    press('Add replacement');
    fireEvent.change(field('Replacement 2: pattern'), { target: { value: '-' } });
    fireEvent.change(field('Replacement 2: new text'), { target: { value: '+' } });
    expect(latest.current.replacements).toEqual([{ pattern: 'a', replacement: 'b' }, { pattern: '-', replacement: '+' }]);
    press('Remove replacement 1');
    expect(latest.current.replacements).toEqual([{ pattern: '-', replacement: '+' }]);
  });

  it('says when a pattern is not a regular expression', () => {
    renderStep({ replacements: [{ pattern: '[', replacement: '' }] });
    expect(field('Replacement 1: pattern').getAttribute('aria-invalid')).toBe('true');
  });

  it('is one of the types a step can have', () => {
    renderStep();
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Type' }));
    expect(screen.getByRole('option', { name: 'Mapper' })).toBeDefined();
  });
});

describe('the editor of a Message Builder step', () => {
  it('changes both fields, the default value and the replacements, and has no map', () => {
    const latest = renderStep({ type: 'MESSAGE_BUILDER', targetField: 'PID.3.1' });
    fireEvent.change(field('Source field'), { target: { value: 'PID.5.1' } });
    fireEvent.change(field('Target field'), { target: { value: 'PID.5.2' } });
    fireEvent.change(field('Default value'), { target: { value: 'none' } });
    press('Add replacement');
    expect(latest.current).toEqual({
      ...STEP, type: 'MESSAGE_BUILDER', sourceField: 'PID.5.1', targetField: 'PID.5.2', defaultValue: 'none', replacements: [{ pattern: '', replacement: '' }],
    });
    expect(screen.queryByRole('combobox', { name: 'Save in' })).toBeNull();
  });

  it('is what a Mapper step becomes when its type is changed', () => {
    const latest = renderStep({ type: 'MAPPER' });
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Type' }));
    fireEvent.click(screen.getByRole('option', { name: 'Message Builder' }));
    expect(latest.current.type).toBe('MESSAGE_BUILDER');
    expect(field('Target field')).toHaveProperty('value', 'mrn');
  });
});
